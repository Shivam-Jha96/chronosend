import {
  IChannelAdapter,
  ChannelCapabilities,
  ChannelAccountConfig,
  HealthStatus,
  RecipientValidationResult,
  DeliveryReceipt,
  ScheduledMessageJob,
  MAX_PLAINTEXT_MESSAGE_LENGTH
} from '@chronosend/adapter-sdk';
import type {
  InteractiveListSection,
  InteractiveReplyButton,
  MetaTemplatePayload
} from './templates.js';

export type FetchLike = typeof fetch;

export interface MetaRequestMetricEvent {
  operation: 'sendTemplate' | 'sendInteractiveButtons' | 'sendInteractiveList' | 'sendText' | 'getPhoneNumberQualityRating';
  durationSeconds: number;
  ok: boolean;
  errorCode?: string;
}

export interface WhatsAppCloudApiConfig {
  baseUrl?: string;
  apiVersion?: string;
  phoneNumberId?: string;
  systemUserToken?: string;
  fetchImpl?: FetchLike;
  onRequestMetric?: (event: MetaRequestMetricEvent) => void;
}

export interface MetaMessageResponse {
  messaging_product?: string;
  contacts?: Array<{ input: string; wa_id: string }>;
  messages?: Array<{ id: string }>;
}

export interface MetaQualityRatingResponse {
  id?: string;
  quality_rating?: string;
}

export class MetaApiError extends Error {
  readonly status: number;
  readonly code: number;
  readonly fbtraceId?: string;
  readonly retryAfterSeconds?: number;

  constructor(params: {
    status: number;
    code: number;
    message: string;
    fbtraceId?: string;
    retryAfterSeconds?: number;
  }) {
    super(params.message);
    this.name = 'MetaApiError';
    this.status = params.status;
    this.code = params.code;
    this.fbtraceId = params.fbtraceId;
    this.retryAfterSeconds = params.retryAfterSeconds;
  }
}

export function parseRetryAfterHeader(headerValue: string | null | undefined): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    return Number.isFinite(secs) && secs >= 0 ? secs : undefined;
  }

  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    const deltaSecs = Math.ceil((parsedDateMs - Date.now()) / 1000);
    return Math.max(0, deltaSecs);
  }

  return undefined;
}

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47 /* '/' */) {
    end--;
  }
  return url.slice(0, end);
}

export class WhatsAppCloudApiAdapter implements IChannelAdapter {
  readonly channelId = 'whatsapp-cloud-api';
  readonly displayName = 'WhatsApp (Meta Cloud API v22.0 / WABA)';

  readonly capabilities: ChannelCapabilities = {
    supportsRichText: false,
    supportsMarkdown: false,
    supportsMedia: [],
    supportsButtons: true,
    supportsReactions: false,
    supportsDeliveryReceipts: true,
    requiresPersistentSession: false,
    maxPayloadLength: MAX_PLAINTEXT_MESSAGE_LENGTH,
    rateLimit: {
      maxPerMinute: 4800, // 80 mps Meta Cloud API v22.0 ceiling
      burst: 80,
      recommendedJitterMs: 0
    }
  };

  private baseUrl: string;
  private apiVersion: string;
  private phoneNumberId: string;
  private systemUserToken: string;
  private fetchImpl: FetchLike;
  private onRequestMetric?: (event: MetaRequestMetricEvent) => void;

  constructor(config: WhatsAppCloudApiConfig = {}) {
    this.baseUrl = stripTrailingSlashes(
      config.baseUrl ?? process.env.META_GRAPH_API_BASE_URL ?? 'https://graph.facebook.com'
    );
    this.apiVersion = config.apiVersion ?? process.env.META_GRAPH_API_VERSION ?? 'v22.0';
    this.phoneNumberId = config.phoneNumberId ?? process.env.WABA_PHONE_NUMBER_ID ?? '';
    this.systemUserToken = config.systemUserToken ?? process.env.META_SYSTEM_USER_TOKEN ?? '';
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    this.onRequestMetric = config.onRequestMetric;
  }

  async initialize(accountConfig: ChannelAccountConfig): Promise<void> {
    const creds = accountConfig.credentials as Record<string, string | undefined>;
    if (creds.phoneNumberId) this.phoneNumberId = creds.phoneNumberId;
    if (creds.systemUserToken) this.systemUserToken = creds.systemUserToken;
    if (creds.baseUrl) this.baseUrl = stripTrailingSlashes(creds.baseUrl);
    if (creds.apiVersion) this.apiVersion = creds.apiVersion;
  }

  async shutdown(_accountId: string): Promise<void> {
    // Stateless REST API - no-op
  }

  async checkHealth(accountId: string): Promise<HealthStatus> {
    return {
      channelId: this.channelId,
      accountId,
      healthy: true,
      latencyMs: 0,
      timestamp: new Date()
    };
  }

  async validateRecipient(_accountId: string, recipientId: string): Promise<RecipientValidationResult> {
    const trimmed = recipientId.trim();
    const isValidE164 = /^\+[1-9]\d{6,14}$/.test(trimmed);
    return {
      isValid: isValidE164,
      formattedId: isValidE164 ? trimmed : undefined,
      reason: isValidE164 ? undefined : 'Recipient must be a valid E.164 phone number (e.g. +919123456789)'
    };
  }

  async sendMessage(job: ScheduledMessageJob): Promise<DeliveryReceipt> {
    const text = job.payload.text ?? '';
    if (text.length === 0 || text.length > MAX_PLAINTEXT_MESSAGE_LENGTH) {
      throw new Error(
        `Plain-text message length must be between 1 and ${MAX_PLAINTEXT_MESSAGE_LENGTH} characters (got ${text.length})`
      );
    }

    const { wamid } = await this.sendText(job.recipientId, text, job.idempotencyKey);

    return {
      messageId: job.id,
      externalMessageId: wamid,
      channelId: this.channelId,
      recipientId: job.recipientId,
      status: 'SENT',
      deliveredAt: new Date()
    };
  }

  async sendTemplate(
    toE164: string,
    templatePayload: MetaTemplatePayload,
    idempotencyKey: string
  ): Promise<{ wamid: string }> {
    return this.postMessage(
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toE164,
        type: 'template',
        template: templatePayload,
        biz_opaque_callback_data: idempotencyKey
      },
      'sendTemplate'
    );
  }

  async sendInteractiveButtons(
    toE164: string,
    bodyText: string,
    buttons: InteractiveReplyButton[],
    idempotencyKey?: string
  ): Promise<{ wamid: string }> {
    const payload: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: toE164,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: bodyText },
        action: { buttons }
      }
    };
    if (idempotencyKey) {
      payload.biz_opaque_callback_data = idempotencyKey;
    }
    return this.postMessage(payload, 'sendInteractiveButtons');
  }

  async sendInteractiveList(
    toE164: string,
    bodyText: string,
    buttonLabel: string,
    sections: InteractiveListSection[],
    idempotencyKey?: string
  ): Promise<{ wamid: string }> {
    const payload: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: toE164,
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: bodyText },
        action: {
          button: buttonLabel.slice(0, 20),
          sections
        }
      }
    };
    if (idempotencyKey) {
      payload.biz_opaque_callback_data = idempotencyKey;
    }
    return this.postMessage(payload, 'sendInteractiveList');
  }

  async sendText(toE164: string, text: string, idempotencyKey?: string): Promise<{ wamid: string }> {
    if (text.length === 0 || text.length > MAX_PLAINTEXT_MESSAGE_LENGTH) {
      throw new Error(
        `Plain-text message length must be between 1 and ${MAX_PLAINTEXT_MESSAGE_LENGTH} characters (got ${text.length})`
      );
    }

    const payload: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: toE164,
      type: 'text',
      text: {
        preview_url: false,
        body: text
      }
    };
    if (idempotencyKey) {
      payload.biz_opaque_callback_data = idempotencyKey;
    }
    return this.postMessage(payload, 'sendText');
  }

  async getPhoneNumberQualityRating(): Promise<string> {
    const startNs = process.hrtime.bigint();
    const url = `${this.baseUrl}/${this.apiVersion}/${this.phoneNumberId}?fields=quality_rating`;
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.systemUserToken}`
        }
      });

      if (!response.ok) {
        await this.throwMetaApiError(response);
      }

      const data = (await response.json()) as MetaQualityRatingResponse;
      this.onRequestMetric?.({
        operation: 'getPhoneNumberQualityRating',
        durationSeconds: Number(process.hrtime.bigint() - startNs) / 1e9,
        ok: true
      });
      return data.quality_rating ?? 'UNKNOWN';
    } catch (err) {
      this.onRequestMetric?.({
        operation: 'getPhoneNumberQualityRating',
        durationSeconds: Number(process.hrtime.bigint() - startNs) / 1e9,
        ok: false,
        errorCode: err instanceof MetaApiError ? String(err.code) : undefined
      });
      throw err;
    }
  }

  private async postMessage(
    body: Record<string, unknown>,
    operation: MetaRequestMetricEvent['operation'] = 'sendText'
  ): Promise<{ wamid: string }> {
    const startNs = process.hrtime.bigint();
    const url = `${this.baseUrl}/${this.apiVersion}/${this.phoneNumberId}/messages`;
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.systemUserToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      });

      if (!response.ok) {
        await this.throwMetaApiError(response);
      }

      const data = (await response.json()) as MetaMessageResponse;
      const wamid = data.messages?.[0]?.id;
      if (!wamid) {
        throw new Error('Meta Cloud API response did not include messages[0].id (wamid)');
      }
      this.onRequestMetric?.({
        operation,
        durationSeconds: Number(process.hrtime.bigint() - startNs) / 1e9,
        ok: true
      });
      return { wamid };
    } catch (err) {
      this.onRequestMetric?.({
        operation,
        durationSeconds: Number(process.hrtime.bigint() - startNs) / 1e9,
        ok: false,
        errorCode: err instanceof MetaApiError ? String(err.code) : undefined
      });
      throw err;
    }
  }

  private async throwMetaApiError(response: Response): Promise<never> {
    let errorBody: { error?: { code?: number; message?: string; fbtrace_id?: string } } | undefined;
    try {
      errorBody = (await response.json()) as typeof errorBody;
    } catch {
      // Ignore non-JSON error bodies
    }

    const code = errorBody?.error?.code ?? response.status;
    const message = errorBody?.error?.message ?? `Meta Cloud API request failed with status ${response.status}`;
    const fbtraceId = errorBody?.error?.fbtrace_id;
    const retryAfterSeconds = parseRetryAfterHeader(response.headers?.get?.('retry-after'));

    throw new MetaApiError({
      status: response.status,
      code,
      message,
      fbtraceId,
      retryAfterSeconds
    });
  }
}

export const whatsAppCloudApiAdapter = new WhatsAppCloudApiAdapter();
