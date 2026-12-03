import crypto from 'node:crypto';
import {
  DecryptCommand,
  EncryptCommand,
  GenerateDataKeyCommand,
  KMSClient,
  KMSClientConfig
} from '@aws-sdk/client-kms';
import { computeContentSha256 } from './blind-index.js';
import { zeroizeBuffer } from './zeroize.js';

/**
 * Single-Use 256-Bit DEK Cloud KMS Envelope Encryption & Versioned BYTEA Framing
 * (Model C v4.4 HYBRID — EPIC-13 / FR-SEC-01 / EP13-T1).
 *
 * Binary BYTEA Frame Layout (29-byte header + N-byte ciphertext):
 *   [1-byte key_version | 12-byte IV | 16-byte GCM authTag | N-byte ciphertext]
 */

export const BYTEA_KEY_VERSION_BYTES = 1;
export const BYTEA_IV_BYTES = 12;
export const BYTEA_AUTH_TAG_BYTES = 16;
export const BYTEA_HEADER_TOTAL_BYTES =
  BYTEA_KEY_VERSION_BYTES + BYTEA_IV_BYTES + BYTEA_AUTH_TAG_BYTES; // 29 bytes
export const AES_256_KEY_BYTES = 32;
export const CRYPTO_SHRED_SENTINEL = Buffer.from([0x00]);

export interface OpenedByteaEnvelope {
  keyVersion: number;
  plaintext: string;
}

export interface GeneratedDataKey {
  /** Raw 32-byte plaintext DEK. Caller MUST call zeroizeBuffer() in a finally block. */
  plaintextDek: Buffer;
  /** KMS-wrapped DEK ciphertext blob stored in PostgreSQL `dek_encrypted BYTEA`. */
  encryptedDek: Buffer;
  kmsKeyId: string;
}

export interface KmsProvider {
  generateDataKey(kmsKeyId: string): Promise<GeneratedDataKey>;
  decryptDataKey(encryptedDek: Buffer, kmsKeyId: string): Promise<Buffer>;
  encryptKeyMaterial?(plaintextKey: Buffer, kmsKeyId: string): Promise<Buffer>;
}

export interface SealedMessageEnvelope {
  messageContentEncrypted: Buffer;
  dekEncrypted: Buffer;
  kmsKeyId: string;
  keyVersion: number;
  contentSha256: string;
}

/**
 * Seals UTF-8 plaintext or raw bytes into the canonical v4.4 versioned BYTEA frame:
 * [1B key_version | 12B IV | 16B GCM authTag | N ciphertext].
 */
export function sealVersionedBytea(
  plaintext: string | Buffer,
  dek: Buffer,
  keyVersion = 1
): Buffer {
  if (!Buffer.isBuffer(dek) || dek.byteLength !== AES_256_KEY_BYTES) {
    throw new Error(`DEK must be a ${AES_256_KEY_BYTES}-byte Buffer (AES-256)`);
  }
  if (!Number.isInteger(keyVersion) || keyVersion < 1 || keyVersion > 255) {
    throw new Error('keyVersion must be an integer between 1 and 255');
  }

  const iv = crypto.randomBytes(BYTEA_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv);
  const inputBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, 'utf8');

  try {
    const ciphertext = Buffer.concat([cipher.update(inputBuf), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from([keyVersion]), iv, authTag, ciphertext]);
  } finally {
    if (!Buffer.isBuffer(plaintext)) {
      zeroizeBuffer(inputBuf);
    }
  }
}

/**
 * Extracts key version from a versioned BYTEA frame without decrypting it.
 */
export function readByteaKeyVersion(frame: Buffer): number {
  if (!Buffer.isBuffer(frame) || frame.byteLength < BYTEA_HEADER_TOTAL_BYTES) {
    throw new Error(
      `Invalid versioned BYTEA envelope: expected at least ${BYTEA_HEADER_TOTAL_BYTES} bytes`
    );
  }
  return frame.readUInt8(0);
}

/**
 * Opens and authenticates a v4.4 versioned BYTEA AES-256-GCM frame.
 * Rejects tampered IVs, auth tags, key versions, or ciphertexts.
 */
export function openVersionedBytea(frame: Buffer, dek: Buffer): OpenedByteaEnvelope {
  if (!Buffer.isBuffer(dek) || dek.byteLength !== AES_256_KEY_BYTES) {
    throw new Error(`DEK must be a ${AES_256_KEY_BYTES}-byte Buffer (AES-256)`);
  }
  if (!Buffer.isBuffer(frame) || frame.byteLength < BYTEA_HEADER_TOTAL_BYTES) {
    throw new Error(
      `Invalid versioned BYTEA envelope: expected at least ${BYTEA_HEADER_TOTAL_BYTES} bytes`
    );
  }

  const keyVersion = frame.readUInt8(0);
  const iv = frame.subarray(1, 1 + BYTEA_IV_BYTES);
  const authTag = frame.subarray(1 + BYTEA_IV_BYTES, BYTEA_HEADER_TOTAL_BYTES);
  const ciphertext = frame.subarray(BYTEA_HEADER_TOTAL_BYTES);

  const decipher = crypto.createDecipheriv('aes-256-gcm', dek, iv);
  decipher.setAuthTag(authTag);

  const plaintextBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  try {
    return {
      keyVersion,
      plaintext: plaintextBuf.toString('utf8')
    };
  } finally {
    zeroizeBuffer(plaintextBuf);
  }
}

/**
 * AWS KMS SDK Provider (`@aws-sdk/client-kms`) for Enterprise AWS / Production deployments.
 */
export class AwsKmsProvider implements KmsProvider {
  private readonly client: KMSClient;

  constructor(config: KMSClientConfig = {}) {
    this.client = new KMSClient(config);
  }

  public async generateDataKey(kmsKeyId: string): Promise<GeneratedDataKey> {
    const response = await this.client.send(
      new GenerateDataKeyCommand({
        KeyId: kmsKeyId,
        KeySpec: 'AES_256'
      })
    );

    if (!response.Plaintext || !response.CiphertextBlob) {
      throw new Error('AWS KMS GenerateDataKey returned empty Plaintext or CiphertextBlob');
    }

    return {
      plaintextDek: Buffer.from(response.Plaintext),
      encryptedDek: Buffer.from(response.CiphertextBlob),
      kmsKeyId: response.KeyId ?? kmsKeyId
    };
  }

  public async decryptDataKey(encryptedDek: Buffer, kmsKeyId: string): Promise<Buffer> {
    const response = await this.client.send(
      new DecryptCommand({
        KeyId: kmsKeyId,
        CiphertextBlob: encryptedDek
      })
    );

    if (!response.Plaintext) {
      throw new Error('AWS KMS Decrypt returned empty Plaintext');
    }
    return Buffer.from(response.Plaintext);
  }

  public async encryptKeyMaterial(plaintextKey: Buffer, kmsKeyId: string): Promise<Buffer> {
    const response = await this.client.send(
      new EncryptCommand({
        KeyId: kmsKeyId,
        Plaintext: plaintextKey
      })
    );

    if (!response.CiphertextBlob) {
      throw new Error('AWS KMS Encrypt returned empty CiphertextBlob');
    }
    return Buffer.from(response.CiphertextBlob);
  }
}

export interface HttpMockKmsOptions {
  baseUrl: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47 /* '/' */) {
    end--;
  }
  return url.slice(0, end);
}

/**
 * HTTP Cloud KMS Provider aligned with MockAPI_Server v4.4 Contract (Delta 6.7):
 * - POST /kms/generate-data-key  -> { key_id } => { plaintext, ciphertext_blob, key_id }
 * - POST /kms/decrypt            -> { key_id, ciphertext_blob } => { plaintext }
 * - POST /kms/encrypt            -> { key_id, plaintext } => { ciphertext_blob }
 */
export class HttpMockKmsProvider implements KmsProvider {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly fetchFn: typeof fetch;

  constructor(options: HttpMockKmsOptions) {
    this.baseUrl = stripTrailingSlashes(options.baseUrl);
    this.headers = {
      'content-type': 'application/json',
      ...(options.headers ?? {})
    };
    this.fetchFn = options.fetchImpl ?? fetch;
  }

  public async generateDataKey(kmsKeyId: string): Promise<GeneratedDataKey> {
    const res = await this.fetchFn(`${this.baseUrl}/kms/generate-data-key`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({ key_id: kmsKeyId, key_spec: 'AES_256' })
    });

    if (!res.ok) {
      throw new Error(`HTTP KMS generate-data-key failed with status ${res.status}`);
    }

    const body = (await res.json()) as {
      plaintext?: string;
      ciphertext_blob?: string;
      key_id?: string;
    };

    if (!body.plaintext || !body.ciphertext_blob) {
      throw new Error('HTTP KMS generate-data-key response missing canonical plaintext/ciphertext_blob');
    }

    return {
      plaintextDek: Buffer.from(body.plaintext, 'base64'),
      encryptedDek: Buffer.from(body.ciphertext_blob, 'base64'),
      kmsKeyId: body.key_id ?? kmsKeyId
    };
  }

  public async decryptDataKey(encryptedDek: Buffer, kmsKeyId: string): Promise<Buffer> {
    const res = await this.fetchFn(`${this.baseUrl}/kms/decrypt`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({
        key_id: kmsKeyId,
        ciphertext_blob: encryptedDek.toString('base64')
      })
    });

    if (!res.ok) {
      throw new Error(`HTTP KMS decrypt failed with status ${res.status}`);
    }

    const body = (await res.json()) as { plaintext?: string };
    if (!body.plaintext) {
      throw new Error('HTTP KMS decrypt response missing canonical plaintext');
    }

    return Buffer.from(body.plaintext, 'base64');
  }

  public async encryptKeyMaterial(plaintextKey: Buffer, kmsKeyId: string): Promise<Buffer> {
    const res = await this.fetchFn(`${this.baseUrl}/kms/encrypt`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({
        key_id: kmsKeyId,
        plaintext: plaintextKey.toString('base64')
      })
    });

    if (!res.ok) {
      throw new Error(`HTTP KMS encrypt failed with status ${res.status}`);
    }

    const body = (await res.json()) as { ciphertext_blob?: string };
    if (!body.ciphertext_blob) {
      throw new Error('HTTP KMS encrypt response missing canonical ciphertext_blob');
    }

    return Buffer.from(body.ciphertext_blob, 'base64');
  }
}

/**
 * Local in-memory KEK provider for offline development and unit tests.
 * Refuses to instantiate when NODE_ENV === 'production'.
 */
export class LocalDevKmsProvider implements KmsProvider {
  private readonly kek: Buffer;

  constructor(kekBuffer?: Buffer) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('LocalDevKmsProvider is strictly prohibited in production');
    }
    this.kek = kekBuffer
      ? Buffer.from(kekBuffer)
      : crypto.createHash('sha256').update('schedulerbot-local-dev-kek-v4.4').digest();
    if (this.kek.byteLength !== AES_256_KEY_BYTES) {
      throw new Error('Local KEK must be 32 bytes (256-bit)');
    }
  }

  public async generateDataKey(kmsKeyId: string): Promise<GeneratedDataKey> {
    const plaintextDek = crypto.randomBytes(AES_256_KEY_BYTES);
    const encryptedDek = await this.encryptKeyMaterial(plaintextDek, kmsKeyId);
    return { plaintextDek, encryptedDek, kmsKeyId };
  }

  public async decryptDataKey(encryptedDek: Buffer, _kmsKeyId: string): Promise<Buffer> {
    if (encryptedDek.byteLength < BYTEA_HEADER_TOTAL_BYTES) {
      throw new Error('Corrupted or crypto-shredded DEK ciphertext blob');
    }
    const iv = encryptedDek.subarray(1, 1 + BYTEA_IV_BYTES);
    const authTag = encryptedDek.subarray(1 + BYTEA_IV_BYTES, BYTEA_HEADER_TOTAL_BYTES);
    const ciphertext = encryptedDek.subarray(BYTEA_HEADER_TOTAL_BYTES);
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.kek, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  public async encryptKeyMaterial(plaintextKey: Buffer, _kmsKeyId: string): Promise<Buffer> {
    return sealVersionedBytea(plaintextKey, this.kek, 1);
  }
}

/**
 * Single-Use DEK Envelope Service for scheduled messages (Tier-1 24h crypto-shredded payloads).
 * Every call to `encryptMessage` requests a fresh, single-use 256-bit DEK from KMS
 * and immediately zeroizes the plaintext DEK in a `finally` block.
 */
export class KmsEnvelopeService {
  constructor(
    private readonly kms: KmsProvider,
    private readonly defaultKmsKeyId = 'alias/schedulerbot-dek'
  ) {}

  public async encryptMessage(
    plaintext: string,
    options: { kmsKeyId?: string; keyVersion?: number } = {}
  ): Promise<SealedMessageEnvelope> {
    const kmsKeyId = options.kmsKeyId ?? this.defaultKmsKeyId;
    const keyVersion = options.keyVersion ?? 1;
    const { plaintextDek, encryptedDek, kmsKeyId: resolvedKeyId } =
      await this.kms.generateDataKey(kmsKeyId);

    try {
      const messageContentEncrypted = sealVersionedBytea(plaintext, plaintextDek, keyVersion);
      return {
        messageContentEncrypted,
        dekEncrypted: encryptedDek,
        kmsKeyId: resolvedKeyId,
        keyVersion,
        contentSha256: computeContentSha256(plaintext)
      };
    } finally {
      zeroizeBuffer(plaintextDek);
    }
  }

  public async decryptMessage(
    messageContentEncrypted: Buffer,
    dekEncrypted: Buffer,
    kmsKeyId = this.defaultKmsKeyId
  ): Promise<OpenedByteaEnvelope> {
    if (
      dekEncrypted.equals(CRYPTO_SHRED_SENTINEL) ||
      messageContentEncrypted.equals(CRYPTO_SHRED_SENTINEL)
    ) {
      throw new Error('Cannot decrypt crypto-shredded message payload (Tier-1 retention enforced)');
    }

    const plaintextDek = await this.kms.decryptDataKey(dekEncrypted, kmsKeyId);
    try {
      return openVersionedBytea(messageContentEncrypted, plaintextDek);
    } finally {
      zeroizeBuffer(plaintextDek);
    }
  }
}

/**
 * `APP_DEK_MAP` Key Ring for `users` profile columns (`sender_phone_encrypted`, `sender_name_encrypted`).
 * Supports zero-downtime key rotation: encrypts using the active version while
 * transparently decrypting older versions encoded in byte 0 of the BYTEA frame.
 */
export class AppDekKeyRing {
  private readonly keys = new Map<number, Buffer>();
  private readonly activeVersion: number;

  constructor(keyMap: Record<number | string, Buffer | string>, activeVersion?: number) {
    const versions: number[] = [];
    for (const [verStr, rawKey] of Object.entries(keyMap)) {
      const version = Number(verStr);
      if (!Number.isInteger(version) || version < 1 || version > 255) {
        throw new Error(`Invalid APP_DEK_MAP version key: ${verStr}`);
      }
      const keyBuf = AppDekKeyRing.decodeKeyMaterial(rawKey);
      if (keyBuf.byteLength !== AES_256_KEY_BYTES) {
        throw new Error(`APP_DEK version ${version} must decode to ${AES_256_KEY_BYTES} bytes`);
      }
      this.keys.set(version, keyBuf);
      versions.push(version);
    }

    if (versions.length === 0) {
      throw new Error('AppDekKeyRing requires at least one 256-bit DEK entry');
    }

    this.activeVersion = activeVersion ?? Math.max(...versions);
    if (!this.keys.has(this.activeVersion)) {
      throw new Error(`Active APP_DEK version ${this.activeVersion} not found in APP_DEK_MAP`);
    }
  }

  public static fromEnvJson(appDekMapJson: string, activeVersion?: number): AppDekKeyRing {
    const parsed = JSON.parse(appDekMapJson) as Record<string, string>;
    return new AppDekKeyRing(parsed, activeVersion);
  }

  private static decodeKeyMaterial(raw: Buffer | string): Buffer {
    if (Buffer.isBuffer(raw)) return Buffer.from(raw);
    const trimmed = raw.trim();
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      return Buffer.from(trimmed, 'hex');
    }
    return Buffer.from(trimmed, 'base64');
  }

  public getActiveVersion(): number {
    return this.activeVersion;
  }

  public encryptProfileField(plaintext: string): Buffer {
    const dek = this.keys.get(this.activeVersion)!;
    return sealVersionedBytea(plaintext, dek, this.activeVersion);
  }

  public decryptProfileField(frame: Buffer): OpenedByteaEnvelope {
    const version = readByteaKeyVersion(frame);
    const dek = this.keys.get(version);
    if (!dek) {
      throw new Error(`APP_DEK version ${version} not found in APP_DEK_MAP`);
    }
    return openVersionedBytea(frame, dek);
  }

  /** Zeroizes all in-memory App DEK buffers (e.g., on graceful shutdown). */
  public destroy(): void {
    for (const buf of this.keys.values()) {
      zeroizeBuffer(buf);
    }
    this.keys.clear();
  }
}
