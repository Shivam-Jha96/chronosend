import crypto from 'node:crypto';
import {
  ChannelAccountConfig,
  ChannelCapabilities,
  DeliveryReceipt,
  HealthStatus,
  IChannelAdapter,
  RecipientValidationResult,
  ScheduledMessageJob,
  WebhookProcessResult
} from '@chronosend/adapter-sdk';

export const VIBER_API_BASE_URL = 'https://chatapi.viber.com/pa';
export const VIBER_MAX_TEXT_LENGTH = 7000;
const VIBER_USER_ID_REGEX = /^[A-Za-z0-9+/=_-]{10,64}$/;

export type ViberFetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface ViberAdapterOptions {
  fetchFn?: ViberFetchFn;
  apiBaseUrl?: string;
  authToken?: string;
}

export interface ViberCarouselItem {
  title: string;
  body?: string;
  actionUrl?: string;
  actionText?: string;
  bgColor?: string;
}

export interface ViberRichMediaPayload {
  receiver: string;
  min_api_version: number;
  sender: { name: string; avatar?: string };
  type: 'rich_media';
  alt_text: string;
  rich_media: {
    Type: 'rich_media';
    ButtonsGroupColumns: number;
    ButtonsGroupRows: number;
    BgColor: string;
    Buttons: Array<Record<string, unknown>>;
  };
}

interface ViberAccountState {
  authToken: string;
  senderName: string;
  senderAvatar?: string;
}

interface ViberApiResponse {
  status?: number;
  status_message?: string;
  message_token?: number | string;
}

interface ViberWebhookPayload {
  event?: string;
  timestamp?: number;
  message_token?: number | string;
  user_id?: string;
  user?: { id?: string; name?: string };
  sender?: { id?: string; name?: string };
  message?: { type?: string; text?: string };
  desc?: string;
}

function isOfflineToken(token: string): boolean {
  return token.startsWith('test_') || token.startsWith('mock_');
}

function readHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

/**
 * Computes the expected lowercase hex HMAC-SHA256 signature for Viber webhooks.
 */
export function computeViberSignature(rawBody: Buffer | string, authToken: string): string {
  return crypto.createHmac('sha256', authToken).update(rawBody).digest('hex');
}

/**
 * Builds a Viber REST `rich_media` keyboard carousel payload.
 */
export function buildViberCarouselPayload(
  receiver: string,
  senderName: string,
  items: ViberCarouselItem[],
  altText = 'Scheduled reminder',
  senderAvatar?: string
): ViberRichMediaPayload {
  const buttons: Array<Record<string, unknown>> = [];
  for (const item of items) {
    const label = item.body ? `<b>${item.title}</b><br>${item.body}` : `<b>${item.title}</b>`;
    buttons.push({
      Columns: 6,
      Rows: 4,
      BgColor: item.bgColor ?? '#FFFFFF',
      ActionType: 'none',
      ActionBody: item.title,
      Text: label,
      TextVAlign: 'middle',
      TextHAlign: 'left',
      TextSize: 'medium'
    });
    if (item.actionUrl) {
      buttons.push({
        Columns: 6,
        Rows: 2,
        BgColor: '#7360F2',
        ActionType: 'open-url',
        ActionBody: item.actionUrl,
        Text: `<font color="#FFFFFF"><b>${item.actionText ?? 'Open'}</b></font>`,
        TextVAlign: 'middle',
        TextHAlign: 'center',
        TextSize: 'regular'
      });
    }
  }

  return {
    receiver,
    min_api_version: 7,
    sender: senderAvatar ? { name: senderName, avatar: senderAvatar } : { name: senderName },
    type: 'rich_media',
    alt_text: altText,
    rich_media: {
      Type: 'rich_media',
      ButtonsGroupColumns: 6,
      ButtonsGroupRows: 6,
      BgColor: '#FFFFFF',
      Buttons: buttons
    }
  };
}

export class ViberAdapter implements IChannelAdapter {
  readonly channelId = 'viber';
  readonly displayName = 'Viber REST Bot API';

  readonly capabilities: ChannelCapabilities = {
    supportsRichText: true,
    supportsMarkdown: false,
    supportsMedia: ['IMAGE', 'DOCUMENT'],
    supportsButtons: true,
    supportsReactions: false,
    supportsDeliveryReceipts: true,
    requiresPersistentSession: false,
    maxPayloadLength: VIBER_MAX_TEXT_LENGTH,
    rateLimit: {
      maxPerMinute: 60,
      burst: 10,
      recommendedJitterMs: 0
    }
  };

  private readonly accounts = new Map<string, ViberAccountState>();
  private readonly fetchFn?: ViberFetchFn;
  private readonly apiBaseUrl: string;
  private defaultAuthToken?: string;

  constructor(options: ViberAdapterOptions = {}) {
    this.fetchFn = options.fetchFn;
    const rawBaseUrl = options.apiBaseUrl ?? VIBER_API_BASE_URL;
    let end = rawBaseUrl.length;
    while (end > 0 && rawBaseUrl.charCodeAt(end - 1) === 47) {
      end -= 1;
    }
    this.apiBaseUrl = rawBaseUrl.slice(0, end);
    this.defaultAuthToken = options.authToken;
  }

  async initialize(accountConfig: ChannelAccountConfig): Promise<void> {
    const rawToken =
      (accountConfig.credentials.authToken as string | undefined) ??
      (accountConfig.credentials.apiKey as string | undefined);
    if (!rawToken || typeof rawToken !== 'string' || rawToken.trim().length === 0) {
      throw new Error('ViberAdapter.initialize requires credentials.authToken or credentials.apiKey');
    }

    const authToken = rawToken.trim();
    const senderName =
      (accountConfig.credentials.senderName as string | undefined) ??
      (accountConfig.metadata?.senderName as string | undefined) ??
      'Chronosend';
    const senderAvatar =
      (accountConfig.credentials.senderAvatar as string | undefined) ??
      (accountConfig.metadata?.senderAvatar as string | undefined);

    this.accounts.set(accountConfig.accountId, {
      authToken,
      senderName,
      senderAvatar
    });
    this.defaultAuthToken = authToken;
  }

  async shutdown(accountId: string): Promise<void> {
    this.accounts.delete(accountId);
  }

  async checkHealth(accountId: string): Promise<HealthStatus> {
    const startedAt = Date.now();
    const state = this.accounts.get(accountId);
    if (!state) {
      return {
        channelId: this.channelId,
        accountId,
        healthy: false,
        latencyMs: Date.now() - startedAt,
        error: `Account "${accountId}" is not initialized`,
        timestamp: new Date()
      };
    }

    if (!this.fetchFn && isOfflineToken(state.authToken)) {
      return {
        channelId: this.channelId,
        accountId,
        healthy: true,
        latencyMs: 0,
        timestamp: new Date()
      };
    }

    try {
      const doFetch = this.fetchFn ?? fetch;
      const res = await doFetch(`${this.apiBaseUrl}/get_account_info`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Viber-Auth-Token': state.authToken
        },
        body: JSON.stringify({})
      });
      if (!res.ok) {
        return {
          channelId: this.channelId,
          accountId,
          healthy: false,
          latencyMs: Date.now() - startedAt,
          error: `HTTP ${res.status}`,
          timestamp: new Date()
        };
      }
      const data = (await res.json()) as ViberApiResponse;
      return {
        channelId: this.channelId,
        accountId,
        healthy: data.status === 0,
        latencyMs: Date.now() - startedAt,
        error: data.status === 0 ? undefined : data.status_message ?? `Viber status ${data.status}`,
        timestamp: new Date()
      };
    } catch (err) {
      return {
        channelId: this.channelId,
        accountId,
        healthy: false,
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
        timestamp: new Date()
      };
    }
  }

  async validateRecipient(_accountId: string, recipientId: string): Promise<RecipientValidationResult> {
    const trimmed = recipientId.trim();
    if (!trimmed) {
      return { isValid: false, reason: 'Recipient ID is empty' };
    }
    if (!VIBER_USER_ID_REGEX.test(trimmed)) {
      return {
        isValid: false,
        reason: 'Invalid Viber user ID format (expected 10-64 base64/alphanumeric characters)'
      };
    }
    return {
      isValid: true,
      formattedId: trimmed
    };
  }

  async sendMessage(job: ScheduledMessageJob): Promise<DeliveryReceipt> {
    if (job.payload.text.length > this.capabilities.maxPayloadLength) {
      return {
        messageId: job.id,
        channelId: this.channelId,
        recipientId: job.recipientId,
        status: 'FAILED',
        deliveredAt: new Date(),
        error: `Payload exceeds maxPayloadLength (${this.capabilities.maxPayloadLength})`
      };
    }

    const state = this.accounts.get(job.channelAccountId);
    if (!state) {
      return {
        messageId: job.id,
        channelId: this.channelId,
        recipientId: job.recipientId,
        status: 'FAILED',
        deliveredAt: new Date(),
        error: `Viber account "${job.channelAccountId}" is not initialized`
      };
    }

    const validation = await this.validateRecipient(job.channelAccountId, job.recipientId);
    if (!validation.isValid) {
      return {
        messageId: job.id,
        channelId: this.channelId,
        recipientId: job.recipientId,
        status: 'FAILED',
        deliveredAt: new Date(),
        error: validation.reason ?? 'Invalid Viber recipient'
      };
    }

    const carousel = job.payload.metadata?.carousel as ViberCarouselItem[] | undefined;
    const body = Array.isArray(carousel) && carousel.length > 0
      ? buildViberCarouselPayload(
          validation.formattedId!,
          state.senderName,
          carousel,
          job.payload.text || 'Scheduled reminder',
          state.senderAvatar
        )
      : {
          receiver: validation.formattedId!,
          type: 'text',
          text: job.payload.text,
          sender: state.senderAvatar
            ? { name: state.senderName, avatar: state.senderAvatar }
            : { name: state.senderName }
        };

    if (!this.fetchFn && isOfflineToken(state.authToken)) {
      return {
        messageId: job.id,
        externalMessageId: `viber-mock-${job.idempotencyKey}`,
        channelId: this.channelId,
        recipientId: validation.formattedId!,
        status: 'SENT',
        deliveredAt: new Date()
      };
    }

    try {
      const doFetch = this.fetchFn ?? fetch;
      const res = await doFetch(`${this.apiBaseUrl}/send_message`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Viber-Auth-Token': state.authToken
        },
        body: JSON.stringify(body)
      });

      if (!res.ok) {
        return {
          messageId: job.id,
          channelId: this.channelId,
          recipientId: validation.formattedId!,
          status: 'FAILED',
          deliveredAt: new Date(),
          error: `Viber API HTTP ${res.status}`
        };
      }

      const data = (await res.json()) as ViberApiResponse;
      if (data.status !== 0) {
        return {
          messageId: job.id,
          channelId: this.channelId,
          recipientId: validation.formattedId!,
          status: 'FAILED',
          deliveredAt: new Date(),
          error: data.status_message ?? `Viber API error status ${data.status}`
        };
      }

      return {
        messageId: job.id,
        externalMessageId: data.message_token !== undefined ? String(data.message_token) : `viber-${Date.now()}`,
        channelId: this.channelId,
        recipientId: validation.formattedId!,
        status: 'SENT',
        deliveredAt: new Date()
      };
    } catch (err) {
      return {
        messageId: job.id,
        channelId: this.channelId,
        recipientId: validation.formattedId!,
        status: 'FAILED',
        deliveredAt: new Date(),
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  async handleWebhook(
    payload: unknown,
    headers: Record<string, string | string[] | undefined>,
    rawBody?: Buffer | string
  ): Promise<WebhookProcessResult> {
    const authToken = this.defaultAuthToken;
    if (!authToken) {
      return { handled: false, actionTaken: 'MISSING_AUTH_TOKEN' };
    }

    const providedSig = readHeader(headers, 'x-viber-content-signature')?.trim().toLowerCase();
    if (!providedSig || !/^[0-9a-f]{64}$/.test(providedSig)) {
      return { handled: false, actionTaken: 'INVALID_SIGNATURE' };
    }

    const bodyForHmac: Buffer | string =
      rawBody !== undefined
        ? rawBody
        : typeof payload === 'string'
          ? payload
          : JSON.stringify(payload ?? {});

    const expectedSig = computeViberSignature(bodyForHmac, authToken).toLowerCase();
    const providedBuf = Buffer.from(providedSig, 'hex');
    const expectedBuf = Buffer.from(expectedSig, 'hex');
    if (
      providedBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return { handled: false, actionTaken: 'INVALID_SIGNATURE' };
    }

    const eventPayload = (
      typeof payload === 'string' ? JSON.parse(payload) : (payload ?? {})
    ) as ViberWebhookPayload;
    const event = eventPayload.event;

    switch (event) {
      case 'message':
        return {
          handled: true,
          actionTaken: `INBOUND_MESSAGE:${eventPayload.sender?.id ?? 'unknown'}`
        };
      case 'delivered':
      case 'seen':
        return {
          handled: true,
          actionTaken: event.toUpperCase(),
          receipt: {
            messageId: eventPayload.message_token !== undefined ? String(eventPayload.message_token) : 'unknown',
            externalMessageId:
              eventPayload.message_token !== undefined ? String(eventPayload.message_token) : undefined,
            channelId: this.channelId,
            recipientId: eventPayload.user_id ?? 'unknown',
            status: 'DELIVERED',
            deliveredAt: eventPayload.timestamp ? new Date(eventPayload.timestamp) : new Date()
          }
        };
      case 'failed':
        return {
          handled: true,
          actionTaken: 'DELIVERY_FAILED',
          receipt: {
            messageId: eventPayload.message_token !== undefined ? String(eventPayload.message_token) : 'unknown',
            channelId: this.channelId,
            recipientId: eventPayload.user_id ?? 'unknown',
            status: 'FAILED',
            deliveredAt: eventPayload.timestamp ? new Date(eventPayload.timestamp) : new Date(),
            error: eventPayload.desc ?? 'Viber delivery failed'
          }
        };
      case 'subscribed':
        return {
          handled: true,
          actionTaken: `SUBSCRIBED:${eventPayload.user?.id ?? 'unknown'}`
        };
      case 'unsubscribed':
        return {
          handled: true,
          actionTaken: `UNSUBSCRIBED:${eventPayload.user_id ?? 'unknown'}`
        };
      case 'webhook':
        return { handled: true, actionTaken: 'WEBHOOK_VERIFIED' };
      default:
        return { handled: false, actionTaken: `IGNORED_EVENT:${event ?? 'none'}` };
    }
  }
}

export const viberAdapter = new ViberAdapter();
