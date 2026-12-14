import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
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

export type LineFetchLike = (
  input: string | URL,
  init?: RequestInit
) => Promise<Response>;

export interface LineAdapterOptions {
  fetchFn?: LineFetchLike;
  apiBaseUrl?: string;
  now?: () => Date;
}

export interface LineFlexReminderMessage {
  type: 'flex';
  altText: string;
  contents: {
    type: 'bubble';
    header: Record<string, unknown>;
    body: Record<string, unknown>;
    footer?: Record<string, unknown>;
  };
}

export interface LineWebhookEvent {
  type: 'message' | 'follow' | 'unfollow' | 'postback' | string;
  timestamp?: number;
  source?: {
    type?: string;
    userId?: string;
    groupId?: string;
    roomId?: string;
  };
  message?: {
    id?: string;
    type?: string;
    text?: string;
  };
  postback?: {
    data?: string;
  };
}

interface LineAccountState {
  config: ChannelAccountConfig;
  channelAccessToken: string;
  channelSecret?: string;
  mockMode: boolean;
}

const LINE_ID_REGEX = /^[UCR][0-9a-f]{32}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_LINE_API_BASE_URL = 'https://api.line.me';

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

function toRetryKeyUuid(idempotencyKey?: string): string {
  if (idempotencyKey && UUID_REGEX.test(idempotencyKey)) {
    return idempotencyKey.toLowerCase();
  }
  if (!idempotencyKey) {
    return randomUUID();
  }
  const hex = createHash('sha256').update(idempotencyKey).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32)
  ].join('-');
}

/**
 * Builds a valid LINE Flex Message bubble card for scheduled reminders.
 */
export function buildLineFlexReminderCard(
  title: string,
  body: string,
  scheduledTimeLabel: string,
  actionUrl?: string
): LineFlexReminderMessage {
  const safeTitle = title.trim() || 'Scheduled Reminder';
  const safeBody = body.trim();
  const safeTime = scheduledTimeLabel.trim();

  const bubble: LineFlexReminderMessage['contents'] = {
    type: 'bubble',
    header: {
      type: 'box',
      layout: 'vertical',
      contents: [
        {
          type: 'text',
          text: safeTitle,
          weight: 'bold',
          size: 'lg',
          wrap: true
        },
        {
          type: 'text',
          text: safeTime,
          size: 'xs',
          color: '#6B7280',
          margin: 'sm'
        }
      ]
    },
    body: {
      type: 'box',
      layout: 'vertical',
      contents: [
        {
          type: 'text',
          text: safeBody,
          size: 'sm',
          wrap: true
        }
      ]
    }
  };

  if (actionUrl && /^https?:\/\//i.test(actionUrl.trim())) {
    bubble.footer = {
      type: 'box',
      layout: 'vertical',
      contents: [
        {
          type: 'button',
          style: 'primary',
          height: 'sm',
          action: {
            type: 'uri',
            label: 'Open Reminder',
            uri: actionUrl.trim()
          }
        }
      ]
    };
  }

  return {
    type: 'flex',
    altText: `${safeTitle}: ${safeBody}`.slice(0, 400),
    contents: bubble
  };
}

/**
 * Verifies LINE's `x-line-signature` header using Base64 HMAC-SHA256 and timingSafeEqual.
 */
export function verifyLineSignature(
  channelSecret: string,
  rawBody: string | Buffer,
  signatureHeader: string
): boolean {
  if (!channelSecret || !signatureHeader) {
    return false;
  }
  const expectedBase64 = createHmac('sha256', channelSecret)
    .update(rawBody)
    .digest('base64');

  const expectedBuf = Buffer.from(expectedBase64, 'utf8');
  const receivedBuf = Buffer.from(signatureHeader.trim(), 'utf8');
  if (expectedBuf.length !== receivedBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, receivedBuf);
}

export class LineAdapter implements IChannelAdapter {
  readonly channelId = 'line';
  readonly displayName = 'LINE Messaging API v2';

  readonly capabilities: ChannelCapabilities = {
    supportsRichText: true,
    supportsMarkdown: false,
    supportsMedia: [],
    supportsButtons: true,
    supportsReactions: false,
    supportsDeliveryReceipts: false,
    requiresPersistentSession: false,
    maxPayloadLength: 5000,
    rateLimit: {
      maxPerMinute: 1200,
      burst: 50,
      recommendedJitterMs: 0
    }
  };

  private readonly accounts = new Map<string, LineAccountState>();
  private readonly fetchFn: LineFetchLike;
  private readonly apiBaseUrl: string;
  private readonly now: () => Date;

  constructor(options: LineAdapterOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    const rawBaseUrl = options.apiBaseUrl ?? DEFAULT_LINE_API_BASE_URL;
    let end = rawBaseUrl.length;
    while (end > 0 && rawBaseUrl.charCodeAt(end - 1) === 47) {
      end -= 1;
    }
    this.apiBaseUrl = rawBaseUrl.slice(0, end);
    this.now = options.now ?? (() => new Date());
  }

  async initialize(accountConfig: ChannelAccountConfig): Promise<void> {
    const creds = accountConfig.credentials ?? {};
    const channelAccessToken =
      typeof creds.channelAccessToken === 'string'
        ? creds.channelAccessToken.trim()
        : typeof creds.accessToken === 'string'
          ? creds.accessToken.trim()
          : '';

    if (!channelAccessToken) {
      throw new Error('LINE adapter requires credentials.channelAccessToken');
    }

    const channelSecret =
      typeof creds.channelSecret === 'string' ? creds.channelSecret : undefined;

    const mockMode =
      isMockCredential(channelAccessToken) ||
      isMockCredential(channelSecret) ||
      isMockCredential(accountConfig.accountId);

    this.accounts.set(accountConfig.accountId, {
      config: accountConfig,
      channelAccessToken,
      channelSecret,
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
        error: `LINE account "${accountId}" is not initialized`,
        timestamp: this.now()
      };
    }

    if (state.mockMode) {
      return {
        channelId: this.channelId,
        accountId,
        healthy: true,
        latencyMs: Date.now() - start,
        timestamp: this.now()
      };
    }

    try {
      const res = await this.fetchFn(`${this.apiBaseUrl}/v2/bot/info`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${state.channelAccessToken}`
        }
      });
      return {
        channelId: this.channelId,
        accountId,
        healthy: res.ok,
        latencyMs: Date.now() - start,
        error: res.ok ? undefined : `LINE API HTTP ${res.status}: ${res.statusText}`,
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
    if (!LINE_ID_REGEX.test(trimmed)) {
      return {
        isValid: false,
        reason: `Invalid LINE recipient ID "${trimmed}" (expected 33-char U/C/R prefix + 32 lowercase hex chars)`
      };
    }
    return {
      isValid: true,
      formattedId: trimmed
    };
  }

  async sendMessage(job: ScheduledMessageJob): Promise<DeliveryReceipt> {
    const state = this.accounts.get(job.channelAccountId);
    if (!state) {
      throw new Error(`LINE account "${job.channelAccountId}" is not initialized`);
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

    const text = job.payload.text ?? '';
    if (text.length > this.capabilities.maxPayloadLength) {
      return {
        messageId: job.id,
        channelId: this.channelId,
        recipientId: job.recipientId,
        status: 'FAILED',
        deliveredAt: this.now(),
        error: `Payload length ${text.length} exceeds LINE limit of ${this.capabilities.maxPayloadLength} characters`
      };
    }

    const messageObject = this.buildOutboundMessage(job);
    const retryKey = toRetryKeyUuid(job.idempotencyKey);

    if (state.mockMode) {
      return {
        messageId: job.id,
        externalMessageId: `line-mock-${retryKey}`,
        channelId: this.channelId,
        recipientId: validation.formattedId!,
        status: 'SENT',
        deliveredAt: this.now()
      };
    }

    try {
      const res = await this.fetchFn(`${this.apiBaseUrl}/v2/bot/message/push`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${state.channelAccessToken}`,
          'X-Line-Retry-Key': retryKey
        },
        body: JSON.stringify({
          to: validation.formattedId!,
          messages: [messageObject]
        })
      });

      if (!res.ok) {
        return {
          messageId: job.id,
          channelId: this.channelId,
          recipientId: validation.formattedId!,
          status: 'FAILED',
          deliveredAt: this.now(),
          error: `LINE push HTTP ${res.status}: ${res.statusText}`
        };
      }

      const body = (await res.json().catch(() => ({}))) as {
        sentMessages?: Array<{ id?: string }>;
      };
      const externalId = body.sentMessages?.[0]?.id ?? res.headers.get('x-line-request-id') ?? `line-${retryKey}`;

      return {
        messageId: job.id,
        externalMessageId: externalId,
        channelId: this.channelId,
        recipientId: validation.formattedId!,
        status: 'SENT',
        deliveredAt: this.now()
      };
    } catch (err) {
      return {
        messageId: job.id,
        channelId: this.channelId,
        recipientId: validation.formattedId!,
        status: 'FAILED',
        deliveredAt: this.now(),
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  /**
   * Verifies `x-line-signature` (Base64 HMAC-SHA256) with timingSafeEqual and
   * normalizes inbound LINE events (`message`, `follow`, `unfollow`, `postback`).
   */
  async handleWebhook(
    payload: unknown,
    headers: Record<string, string>,
    rawBody?: Buffer | string
  ): Promise<WebhookProcessResult> {
    const signature = getHeaderCaseInsensitive(headers, 'x-line-signature');
    const secret = this.resolveWebhookSecret(headers);

    const bodyForHmac =
      rawBody !== undefined
        ? rawBody
        : typeof payload === 'string'
          ? payload
          : JSON.stringify(payload ?? {});

    if (!secret || !signature || !verifyLineSignature(secret, bodyForHmac, signature)) {
      return {
        handled: false,
        actionTaken: 'INVALID_SIGNATURE'
      };
    }

    const parsed =
      typeof payload === 'string'
        ? (JSON.parse(payload) as { events?: LineWebhookEvent[] })
        : ((payload ?? {}) as { events?: LineWebhookEvent[] });

    const events = Array.isArray(parsed.events) ? parsed.events : [];
    if (events.length === 0) {
      return {
        handled: true,
        actionTaken: 'NO_EVENTS'
      };
    }

    const first = events[0];
    const eventType = first?.type ?? 'unknown';
    switch (eventType) {
      case 'message':
        return {
          handled: true,
          actionTaken: `INBOUND_MESSAGE:${events.length}`
        };
      case 'follow':
        return {
          handled: true,
          actionTaken: `FOLLOW:${events.length}`
        };
      case 'unfollow':
        return {
          handled: true,
          actionTaken: `UNFOLLOW:${events.length}`
        };
      case 'postback':
        return {
          handled: true,
          actionTaken: `POSTBACK:${first.postback?.data ?? ''}`
        };
      default:
        return {
          handled: true,
          actionTaken: `EVENT:${eventType}`
        };
    }
  }

  private buildOutboundMessage(
    job: ScheduledMessageJob
  ): { type: 'text'; text: string } | LineFlexReminderMessage {
    const flexMeta = job.payload.metadata?.flexCard as Record<string, unknown> | undefined;
    if (flexMeta && typeof flexMeta === 'object') {
      if (flexMeta.type === 'flex' && flexMeta.contents && typeof flexMeta.contents === 'object') {
        return flexMeta as unknown as LineFlexReminderMessage;
      }
      const title =
        typeof flexMeta.title === 'string' ? flexMeta.title : 'Scheduled Reminder';
      const body =
        typeof flexMeta.body === 'string' ? flexMeta.body : job.payload.text;
      const scheduledTimeLabel =
        typeof flexMeta.scheduledTimeLabel === 'string'
          ? flexMeta.scheduledTimeLabel
          : job.scheduledFor.toISOString();
      const actionUrl =
        typeof flexMeta.actionUrl === 'string' ? flexMeta.actionUrl : undefined;
      return buildLineFlexReminderCard(title, body, scheduledTimeLabel, actionUrl);
    }

    return {
      type: 'text',
      text: job.payload.text
    };
  }

  private resolveWebhookSecret(headers: Record<string, string>): string | undefined {
    const accountId = getHeaderCaseInsensitive(headers, 'x-chronosend-account-id');
    if (accountId && this.accounts.has(accountId)) {
      return this.accounts.get(accountId)?.channelSecret;
    }
    for (const state of this.accounts.values()) {
      if (state.channelSecret) {
        return state.channelSecret;
      }
    }
    return undefined;
  }
}

export const lineAdapter = new LineAdapter();
