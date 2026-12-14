import { execFile } from 'node:child_process';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  ChannelAccountConfig,
  ChannelCapabilities,
  DeliveryReceipt,
  HealthStatus,
  IChannelAdapter,
  RecipientValidationResult,
  ScheduledMessageJob,
  WebhookProcessResult
} from '@chronosend/adapter-sdk';

export type IMessageTransportMode = 'bluebubbles' | 'applescript';

export type IMessageFetchLike = (
  input: string | URL,
  init?: RequestInit
) => Promise<Response>;

export type IMessageExecFileLike = (
  file: string,
  args: readonly string[]
) => Promise<{ stdout: string; stderr: string }>;

export interface IMessageAdapterOptions {
  fetchFn?: IMessageFetchLike;
  execFileFn?: IMessageExecFileLike;
  now?: () => Date;
}

/**
 * Constant AppleScript program that reads recipient and message body strictly
 * from `argv` (`item 1 of argv`, `item 2 of argv`). ZERO string interpolation
 * into AppleScript code makes quote/command injection mathematically impossible.
 */
export const SAFE_IMESSAGE_APPLESCRIPT = [
  'on run argv',
  '  set targetBuddy to item 1 of argv',
  '  set targetMessage to item 2 of argv',
  '  tell application "Messages"',
  '    set targetService to 1st service whose service type = iMessage',
  '    set targetRecipient to buddy targetBuddy of targetService',
  '    send targetMessage to targetRecipient',
  '  end tell',
  'end run'
].join('\n');

interface IMessageAccountState {
  config: ChannelAccountConfig;
  transportMode: IMessageTransportMode;
  bridgeUrl?: string;
  password?: string;
  webhookSecret?: string;
  mockMode: boolean;
}

const E164_REGEX = /^\+[1-9]\d{6,14}$/;
const APPLE_ID_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function isMockCredential(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return value.startsWith('test_') || value.startsWith('mock_');
}

function getHeaderCaseInsensitive(
  headers: Record<string, string>,
  target: string
): string | undefined {
  const lower = target.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function defaultExecFile(
  file: string,
  args: readonly string[]
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        reject(error);
        return;
      }
      resolve({
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? '')
      });
    });
  });
}

export class IMessageAdapter implements IChannelAdapter {
  readonly channelId = 'imessage';
  readonly displayName = 'iMessage Bridge (BlueBubbles / macOS)';

  readonly capabilities: ChannelCapabilities = {
    supportsRichText: false,
    supportsMarkdown: false,
    supportsMedia: [],
    supportsButtons: false,
    supportsReactions: true,
    supportsDeliveryReceipts: true,
    requiresPersistentSession: true,
    maxPayloadLength: 2000,
    rateLimit: {
      maxPerMinute: 60,
      burst: 10,
      recommendedJitterMs: 0
    }
  };

  private readonly accounts = new Map<string, IMessageAccountState>();
  private readonly fetchFn: IMessageFetchLike;
  private readonly execFileFn: IMessageExecFileLike;
  private readonly now: () => Date;

  constructor(options: IMessageAdapterOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.execFileFn = options.execFileFn ?? defaultExecFile;
    this.now = options.now ?? (() => new Date());
  }

  async initialize(accountConfig: ChannelAccountConfig): Promise<void> {
    const creds = accountConfig.credentials ?? {};
    const transportMode: IMessageTransportMode =
      creds.transportMode === 'applescript' ? 'applescript' : 'bluebubbles';

    let bridgeUrl: string | undefined;
    if (typeof creds.bridgeUrl === 'string' && creds.bridgeUrl.trim().length > 0) {
      const trimmed = creds.bridgeUrl.trim();
      let end = trimmed.length;
      while (end > 0 && trimmed.charCodeAt(end - 1) === 47) {
        end -= 1;
      }
      bridgeUrl = trimmed.slice(0, end);
    }

    const password =
      typeof creds.password === 'string'
        ? creds.password
        : typeof creds.token === 'string'
          ? creds.token
          : undefined;

    const webhookSecret =
      typeof creds.webhookSecret === 'string' ? creds.webhookSecret : password;

    const mockMode =
      isMockCredential(password) ||
      isMockCredential(webhookSecret) ||
      isMockCredential(creds.apiKey) ||
      isMockCredential(accountConfig.accountId);

    if (transportMode === 'bluebubbles' && !mockMode && !bridgeUrl) {
      throw new Error('iMessage BlueBubbles mode requires credentials.bridgeUrl');
    }

    this.accounts.set(accountConfig.accountId, {
      config: accountConfig,
      transportMode,
      bridgeUrl,
      password,
      webhookSecret,
      mockMode
    });
  }

  async shutdown(accountId: string): Promise<void> {
    this.accounts.delete(accountId);
  }

  async checkHealth(accountId: string): Promise<HealthStatus> {
    const start = Date.now();
    const state = this.accounts.get(accountId);
    if (!state) {
      return {
        channelId: this.channelId,
        accountId,
        healthy: false,
        latencyMs: Date.now() - start,
        error: `iMessage account "${accountId}" is not initialized`,
        timestamp: this.now()
      };
    }

    if (state.mockMode || state.transportMode === 'applescript') {
      return {
        channelId: this.channelId,
        accountId,
        healthy: true,
        latencyMs: Date.now() - start,
        timestamp: this.now()
      };
    }

    try {
      const url = `${state.bridgeUrl}/api/v1/ping?password=${encodeURIComponent(state.password ?? '')}`;
      const res = await this.fetchFn(url, { method: 'GET' });
      return {
        channelId: this.channelId,
        accountId,
        healthy: res.ok,
        latencyMs: Date.now() - start,
        error: res.ok ? undefined : `BlueBubbles ping HTTP ${res.status}: ${res.statusText}`,
        timestamp: this.now()
      };
    } catch (err) {
      return {
        channelId: this.channelId,
        accountId,
        healthy: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
        timestamp: this.now()
      };
    }
  }

  async validateRecipient(
    _accountId: string,
    recipientId: string
  ): Promise<RecipientValidationResult> {
    const trimmed = recipientId.trim();
    if (E164_REGEX.test(trimmed) || APPLE_ID_EMAIL_REGEX.test(trimmed)) {
      return {
        isValid: true,
        formattedId: APPLE_ID_EMAIL_REGEX.test(trimmed) ? trimmed.toLowerCase() : trimmed
      };
    }
    return {
      isValid: false,
      reason: `Invalid iMessage recipient "${trimmed}" (expected E.164 phone number or Apple ID email)`
    };
  }

  async sendMessage(job: ScheduledMessageJob): Promise<DeliveryReceipt> {
    const state = this.accounts.get(job.channelAccountId);
    if (!state) {
      throw new Error(`iMessage account "${job.channelAccountId}" is not initialized`);
    }

    const validation = await this.validateRecipient(job.channelAccountId, job.recipientId);
    if (!validation.isValid) {
      return {
        messageId: job.id,
        channelId: this.channelId,
        recipientId: job.recipientId,
        status: 'FAILED',
        deliveredAt: this.now(),
        error: validation.reason
      };
    }

    const plaintext = job.payload.text ?? '';
    if (plaintext.length > this.capabilities.maxPayloadLength) {
      return {
        messageId: job.id,
        channelId: this.channelId,
        recipientId: job.recipientId,
        status: 'FAILED',
        deliveredAt: this.now(),
        error: `Payload length ${plaintext.length} exceeds iMessage limit of ${this.capabilities.maxPayloadLength} characters`
      };
    }

    const recipient = validation.formattedId!;
    const tempGuid = job.idempotencyKey || randomUUID();

    if (state.mockMode) {
      return {
        messageId: job.id,
        externalMessageId: `imsg-mock-${tempGuid}`,
        channelId: this.channelId,
        recipientId: recipient,
        status: 'SENT',
        deliveredAt: this.now()
      };
    }

    if (state.transportMode === 'applescript') {
      try {
        await this.execFileFn('osascript', [
          '-e',
          SAFE_IMESSAGE_APPLESCRIPT,
          recipient,
          plaintext
        ]);
        return {
          messageId: job.id,
          externalMessageId: `imsg-osa-${tempGuid}`,
          channelId: this.channelId,
          recipientId: recipient,
          status: 'SENT',
          deliveredAt: this.now()
        };
      } catch (err) {
        return {
          messageId: job.id,
          channelId: this.channelId,
          recipientId: recipient,
          status: 'FAILED',
          deliveredAt: this.now(),
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }

    // BlueBubbles REST mode
    try {
      const url = `${state.bridgeUrl}/api/v1/message/text?password=${encodeURIComponent(state.password ?? '')}`;
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          chatGuid: `iMessage;-;${recipient}`,
          message: plaintext,
          tempGuid
        })
      });

      if (!res.ok) {
        return {
          messageId: job.id,
          channelId: this.channelId,
          recipientId: recipient,
          status: 'FAILED',
          deliveredAt: this.now(),
          error: `BlueBubbles HTTP ${res.status}: ${res.statusText}`
        };
      }

      const json = (await res.json().catch(() => ({}))) as {
        data?: { guid?: string };
      };
      return {
        messageId: job.id,
        externalMessageId: json.data?.guid ?? `imsg-bb-${tempGuid}`,
        channelId: this.channelId,
        recipientId: recipient,
        status: 'SENT',
        deliveredAt: this.now()
      };
    } catch (err) {
      return {
        messageId: job.id,
        channelId: this.channelId,
        recipientId: recipient,
        status: 'FAILED',
        deliveredAt: this.now(),
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  /**
   * Verifies BlueBubbles webhook authenticity via `x-bluebubbles-password` /
   * `x-webhook-password` direct constant-time match OR `x-bluebubbles-signature`
   * HMAC-SHA256 hex digest using `timingSafeEqual`.
   */
  async handleWebhook(
    payload: unknown,
    headers: Record<string, string>,
    rawBody?: Buffer | string
  ): Promise<WebhookProcessResult> {
    const state = this.resolveWebhookAccount(headers);
    const secret = state?.webhookSecret;
    if (!secret) {
      return {
        handled: false,
        actionTaken: 'INVALID_SIGNATURE'
      };
    }

    const passwordHeader =
      getHeaderCaseInsensitive(headers, 'x-bluebubbles-password') ??
      getHeaderCaseInsensitive(headers, 'x-webhook-password');

    const signatureHeader = getHeaderCaseInsensitive(headers, 'x-bluebubbles-signature');

    let verified = false;
    if (passwordHeader && safeEqualString(passwordHeader, secret)) {
      verified = true;
    } else if (signatureHeader) {
      const bodyForHmac =
        rawBody !== undefined
          ? rawBody
          : typeof payload === 'string'
            ? payload
            : JSON.stringify(payload ?? {});
      const expectedHex = createHmac('sha256', secret).update(bodyForHmac).digest('hex');
      verified = safeEqualString(signatureHeader.trim().toLowerCase(), expectedHex);
    }

    if (!verified) {
      return {
        handled: false,
        actionTaken: 'INVALID_SIGNATURE'
      };
    }

    const body =
      typeof payload === 'string'
        ? (JSON.parse(payload) as { type?: string })
        : ((payload ?? {}) as { type?: string });

    return {
      handled: true,
      actionTaken: `BLUEBUBBLES_EVENT:${body.type ?? 'unknown'}`
    };
  }

  private resolveWebhookAccount(headers: Record<string, string>): IMessageAccountState | undefined {
    const accountId = getHeaderCaseInsensitive(headers, 'x-chronosend-account-id');
    if (accountId && this.accounts.has(accountId)) {
      return this.accounts.get(accountId);
    }
    for (const state of this.accounts.values()) {
      if (state.webhookSecret) {
        return state;
      }
    }
    return undefined;
  }
}

export const iMessageAdapter = new IMessageAdapter();
