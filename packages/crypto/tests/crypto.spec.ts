import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  AppDekKeyRing,
  BYTEA_HEADER_TOTAL_BYTES,
  CRYPTO_SHRED_SENTINEL,
  HttpMockKmsProvider,
  KmsEnvelopeService,
  LocalDevKmsProvider,
  canonicalizeE164,
  computeContentSha256,
  computePhoneBlindIndex,
  openVersionedBytea,
  sealVersionedBytea,
  withZeroizedBuffer,
  zeroizeBuffer
} from '../src/index.js';

const vectorsPath = path.resolve(
  process.cwd().endsWith('crypto') ? '../..' : '.',
  'tests/datasets/security_privacy_and_optout_vectors.json'
);
const vectors = JSON.parse(fs.readFileSync(vectorsPath, 'utf8'));

describe('@scheduler/crypto — EP13-T1 KMS Envelope, Versioned BYTEA, 64-Hex HMAC & Zeroization', () => {
  it('requests a unique single-use 256-bit DEK per message and round-trips UTF-8 plaintexts', async () => {
    const provider = new LocalDevKmsProvider();
    const spy = vi.spyOn(provider, 'generateDataKey');
    const svc = new KmsEnvelopeService(provider, 'alias/schedulerbot-dek');

    const seenDeks = new Set<string>();
    for (const sample of vectors.bytea_envelope_spec.sample_plaintexts) {
      const sealed = await svc.encryptMessage(sample);
      expect(sealed.messageContentEncrypted.byteLength).toBeGreaterThanOrEqual(
        BYTEA_HEADER_TOTAL_BYTES
      );
      expect(sealed.kmsKeyId).toBe('alias/schedulerbot-dek');
      expect(sealed.contentSha256).toBe(computeContentSha256(sample));

      const dekHex = sealed.dekEncrypted.toString('hex');
      expect(seenDeks.has(dekHex)).toBe(false);
      seenDeks.add(dekHex);

      const opened = await svc.decryptMessage(
        sealed.messageContentEncrypted,
        sealed.dekEncrypted,
        sealed.kmsKeyId
      );
      expect(opened.keyVersion).toBe(1);
      expect(opened.plaintext).toBe(sample);
    }

    expect(spy).toHaveBeenCalledTimes(vectors.bytea_envelope_spec.sample_plaintexts.length);
  });

  it('rejects tampered ciphertext, auth tag, and crypto-shredded E\\x00::bytea rows', async () => {
    const dek = crypto.randomBytes(32);
    const frame = sealVersionedBytea('Secret appointment at 9 AM', dek, 1);

    const tamperedCiphertext = Buffer.from(frame);
    tamperedCiphertext[tamperedCiphertext.length - 1] ^= 0xff;
    expect(() => openVersionedBytea(tamperedCiphertext, dek)).toThrow();

    const tamperedTag = Buffer.from(frame);
    tamperedTag[15] ^= 0x01;
    expect(() => openVersionedBytea(tamperedTag, dek)).toThrow();

    zeroizeBuffer(dek);
    expect(dek.every((b) => b === 0)).toBe(true);

    const svc = new KmsEnvelopeService(new LocalDevKmsProvider());
    await expect(
      svc.decryptMessage(CRYPTO_SHRED_SENTINEL, CRYPTO_SHRED_SENTINEL)
    ).rejects.toThrow(/crypto-shredded/i);
  });

  it('supports zero-downtime APP_DEK_MAP key rotation rollover', () => {
    const keyV1 = crypto.randomBytes(32);
    const keyV2 = crypto.randomBytes(32);

    const ringV1 = new AppDekKeyRing({ 1: keyV1 }, 1);
    const cipherV1 = ringV1.encryptProfileField('Alice Cooper');

    const ringV2 = AppDekKeyRing.fromEnvJson(
      JSON.stringify({
        '1': keyV1.toString('base64'),
        '2': keyV2.toString('hex')
      }),
      2
    );

    expect(ringV2.getActiveVersion()).toBe(2);
    expect(ringV2.decryptProfileField(cipherV1)).toEqual({
      keyVersion: 1,
      plaintext: 'Alice Cooper'
    });

    const cipherV2 = ringV2.encryptProfileField('Bob Smith');
    expect(ringV2.decryptProfileField(cipherV2)).toEqual({
      keyVersion: 2,
      plaintext: 'Bob Smith'
    });

    ringV1.destroy();
    ringV2.destroy();
  });

  it('computes deterministic full 64-hex HMAC-SHA256 blind indexes and enforces strict E.164', () => {
    const { pepper, cases } = vectors.blind_index_vectors;
    for (const c of cases) {
      const digest = computePhoneBlindIndex(c.e164, pepper);
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      expect(digest).toHaveLength(64);
      expect(computePhoneBlindIndex(`  ${c.e164} `, pepper)).toBe(digest);
    }

    expect(canonicalizeE164(' +91 (987) 654-3210 ')).toBe('+919876543210');
    expect(() => canonicalizeE164('9876543210')).toThrow(/Invalid E\.164/i);
    expect(() => canonicalizeE164('+0123456789')).toThrow(/Invalid E\.164/i);
    expect(() => computePhoneBlindIndex('+919876543210', 'short-pepper')).toThrow(/PHONE_PEPPER/);
  });

  it('zeroizes sensitive buffers even when callbacks throw', async () => {
    const sensitive = Buffer.from('super-secret-dek-material-32bytes');
    await expect(
      withZeroizedBuffer(sensitive, async () => {
        throw new Error('simulated crash');
      })
    ).rejects.toThrow('simulated crash');
    expect(sensitive.every((b) => b === 0)).toBe(true);
  });

  it('speaks canonical MockAPI v4.4 KMS contract (Delta 6.7: plaintext, ciphertext_blob, key_id)', async () => {
    const fakePlaintextDek = crypto.randomBytes(32);
    const fakeWrappedDek = Buffer.from('kms-wrapped-blob-v1');

    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const endpoint = String(url);
      const reqBody = JSON.parse(String(init?.body ?? '{}'));
      expect(reqBody.key_id).toBe('alias/schedulerbot-dek');

      if (endpoint.endsWith('/kms/generate-data-key')) {
        return new Response(
          JSON.stringify({
            key_id: 'alias/schedulerbot-dek',
            plaintext: fakePlaintextDek.toString('base64'),
            ciphertext_blob: fakeWrappedDek.toString('base64')
          }),
          { status: 200 }
        );
      }

      if (endpoint.endsWith('/kms/decrypt')) {
        expect(reqBody.ciphertext_blob).toBe(fakeWrappedDek.toString('base64'));
        return new Response(
          JSON.stringify({ plaintext: fakePlaintextDek.toString('base64') }),
          { status: 200 }
        );
      }

      return new Response('Not Found', { status: 404 });
    });

    const provider = new HttpMockKmsProvider({
      baseUrl: 'http://localhost:8080',
      fetchImpl: mockFetch as unknown as typeof fetch
    });
    const svc = new KmsEnvelopeService(provider, 'alias/schedulerbot-dek');

    const sealed = await svc.encryptMessage('Hello MockAPI KMS');
    const opened = await svc.decryptMessage(sealed.messageContentEncrypted, sealed.dekEncrypted);
    expect(opened.plaintext).toBe('Hello MockAPI KMS');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
