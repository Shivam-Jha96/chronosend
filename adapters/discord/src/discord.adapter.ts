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

export const DISCORD_API_BASE_URL = 'https://discord.com/api/v10';
export const DISCORD_GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
export const DISCORD_MAX_MESSAGE_LENGTH = 2000;

/** Raw Ed25519 public key SPKI DER prefix (RFC 8410). */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const SNOWFLAKE_REGEX = /^\d{17,20}$/;
const TARGET_REGEX = /^(?:(channel|thread|dm):)?(\d{17,20})$/;

export type DiscordFetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface DiscordTarget {
  kind: 'channel' | 'thread' | 'dm';
  id: string;
}

export interface DiscordAdapterOptions {
  fetchFn?: DiscordFetchFn;
  apiBaseUrl?: string;
  publicKeyHex?: string;
}

export interface DiscordSlashCommandOption {
  type: number;
  name: string;
  description: string;
  required?: boolean;
  choices?: Array<{ name: string; value: string }>;
}

export interface DiscordSlashCommandDefinition {
  name: string;
  description: string;
  type: 1;
  options: DiscordSlashCommandOption[];
}

export interface DiscordActionRowComponent {
  type: 1;
  components: Array<{
    type: 3;
    custom_id: string;
    placeholder: string;
    min_values: number;
    max_values: number;
    options: Array<{ label: string; value: string; description?: string }>;
  }>;
}

export interface DiscordGatewaySocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener?(type: string, listener: (event: { data?: unknown }) => void): void;
  onmessage?: ((event: { data?: unknown }) => void) | null;
  onopen?: (() => void) | null;
  onclose?: (() => void) | null;
}

export type DiscordSocketFactory = (url: string) => DiscordGatewaySocket;

interface DiscordAccountState {
  botToken: string;
  publicKeyHex?: string;
  applicationId?: string;
}

interface DiscordInteractionPayload {
  type?: number;
  id?: string;
  data?: {
    name?: string;
    custom_id?: string;
    values?: string[];
  };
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

export function parseDiscordTarget(recipientId: string): DiscordTarget | null {
  const trimmed = recipientId.trim();
  const match = TARGET_REGEX.exec(trimmed);
  if (!match) return null;
  const kind = (match[1] as 'channel' | 'thread' | 'dm' | undefined) ?? 'channel';
  return { kind, id: match[2]! };
}

/**
 * Verifies a Discord HTTP interaction Ed25519 signature over `timestamp + rawBody`.
 */
export function verifyDiscordEd25519Signature(
  rawBody: Buffer | string,
  signatureHex: string,
  timestamp: string,
  publicKeyHex: string
): boolean {
  if (!/^[0-9a-fA-F]{128}$/.test(signatureHex) || !/^[0-9a-fA-F]{64}$/.test(publicKeyHex)) {
    return false;
  }
  try {
    const publicKeyDer = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, 'hex')]);
    const publicKey = crypto.createPublicKey({ key: publicKeyDer, format: 'der', type: 'spki' });
    const rawBodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
    const signedPayload = Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBodyBuf]);
    const sigBuf = Buffer.from(signatureHex, 'hex');
    return crypto.verify(null, signedPayload, publicKey, sigBuf);
  } catch {
    return false;
  }
}

/**
 * Native Discord `/schedule` application slash command definition.
 */
export function buildDiscordScheduleSlashCommand(): DiscordSlashCommandDefinition {
  return {
    name: 'schedule',
    description: 'Schedule a reminder message to a channel, thread, or DM',
    type: 1,
    options: [
      {
        type: 3, // STRING
        name: 'target',
        description: 'Recipient target (channel:<id>, thread:<id>, dm:<userId>, or snowflake)',
        required: true
      },
      {
        type: 3, // STRING
        name: 'time',
        description: 'When to send (ISO-8601 or relative like +30m, tomorrow 09:00)',
        required: true
      },
      {
        type: 3, // STRING
        name: 'message',
        description: 'Reminder message text (max 2000 characters)',
        required: true
      },
      {
        type: 3, // STRING
        name: 'repeat',
        description: 'Optional recurrence rule',
        required: false,
        choices: [
          { name: 'Daily', value: 'daily' },
          { name: 'Weekdays', value: 'weekdays' },
          { name: 'Weekly', value: 'weekly' },
          { name: 'Monthly', value: 'monthly' }
        ]
      }
    ]
  };
}

/**
 * Interactive ActionRow containing a StringSelectMenu time picker component.
 */
export function buildDiscordTimePickerComponents(
  customId = 'chronosend_time_picker'
): DiscordActionRowComponent[] {
  return [
    {
      type: 1, // ACTION_ROW
      components: [
        {
          type: 3, // STRING_SELECT
          custom_id: customId,
          placeholder: 'Select reminder delivery time...',
          min_values: 1,
          max_values: 1,
          options: [
            { label: 'In 15 minutes', value: '+15m', description: 'Quick short-term reminder' },
            { label: 'In 1 hour', value: '+1h', description: 'Send one hour from now' },
            { label: 'In 3 hours', value: '+3h', description: 'Send three hours from now' },
            { label: 'Tomorrow 09:00', value: 'tomorrow_09:00', description: 'Next morning start' },
            { label: 'Next Monday 09:00', value: 'next_monday_09:00', description: 'Start of next week' }
          ]
        }
      ]
    }
  ];
}

const GATEWAY_HEARTBEAT_POLL_MS = 1_000;

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return url.slice(0, end);
}

/**
 * Minimal Gateway v10 WebSocket session helper supporting `HELLO` (op: 10),
 * `HEARTBEAT` (op: 1), and `IDENTIFY` (op: 2).
 */
export class DiscordGatewaySession {
  private socket?: DiscordGatewaySocket;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private heartbeatIntervalMs = 41_250;
  private lastHeartbeatAt = 0;
  private lastSequence: number | null = null;
  private readonly socketFactory: DiscordSocketFactory;

  constructor(
    private readonly botToken: string,
    private readonly intents = 513,
    socketFactory?: DiscordSocketFactory
  ) {
    this.socketFactory =
      socketFactory ??
      ((url: string) => {
        const WsCtor = (globalThis as { WebSocket?: new (u: string) => DiscordGatewaySocket }).WebSocket;
        if (!WsCtor) {
          throw new Error('WebSocket implementation unavailable; provide a socketFactory');
        }
        return new WsCtor(url);
      });
  }

  connect(gatewayUrl = DISCORD_GATEWAY_URL): DiscordGatewaySocket {
    const socket = this.socketFactory(gatewayUrl);
    this.socket = socket;

    const handleMessage = (event: { data?: unknown }) => {
      try {
        const raw = typeof event.data === 'string' ? event.data : String(event.data ?? '');
        const packet = JSON.parse(raw) as {
          op?: number;
          s?: number | null;
          d?: { heartbeat_interval?: number };
        };
        if (typeof packet.s === 'number') {
          this.lastSequence = packet.s;
        }
        if (packet.op === 10 && packet.d?.heartbeat_interval) {
          this.startHeartbeat(packet.d.heartbeat_interval);
          this.sendIdentify();
        }
      } catch {
        // Ignore malformed gateway frames
      }
    };

    if (typeof socket.addEventListener === 'function') {
      socket.addEventListener('message', handleMessage);
    } else {
      socket.onmessage = handleMessage;
    }

    return socket;
  }

  sendIdentify(): void {
    this.socket?.send(
      JSON.stringify({
        op: 2,
        d: {
          token: this.botToken,
          intents: this.intents,
          properties: {
            os: process.platform,
            browser: 'chronosend',
            device: 'chronosend'
          }
        }
      })
    );
  }

  sendHeartbeat(): void {
    this.socket?.send(JSON.stringify({ op: 1, d: this.lastSequence }));
  }

  private startHeartbeat(intervalMs: number): void {
    const safeInterval = Number.isFinite(intervalMs)
      ? Math.min(Math.max(Math.trunc(intervalMs), 5_000), 120_000)
      : 41_250;
    this.heartbeatIntervalMs = safeInterval;
    this.lastHeartbeatAt = Date.now();

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      if (now - this.lastHeartbeatAt >= this.heartbeatIntervalMs) {
        this.lastHeartbeatAt = now;
        this.sendHeartbeat();
      }
    }, GATEWAY_HEARTBEAT_POLL_MS);
    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }
  }

  close(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.socket?.close(1000, 'shutdown');
    this.socket = undefined;
  }
}

export class DiscordAdapter implements IChannelAdapter {
  readonly channelId = 'discord';
  readonly displayName = 'Discord Bot & Gateway v10';

  readonly capabilities: ChannelCapabilities = {
    supportsRichText: false,
    supportsMarkdown: true,
    supportsMedia: ['IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT'],
    supportsButtons: true,
    supportsReactions: true,
    supportsDeliveryReceipts: true,
    requiresPersistentSession: true,
    maxPayloadLength: DISCORD_MAX_MESSAGE_LENGTH,
    rateLimit: {
      maxPerMinute: 300,
      burst: 10,
      recommendedJitterMs: 0
    }
  };

  private readonly accounts = new Map<string, DiscordAccountState>();
  private readonly fetchFn?: DiscordFetchFn;
  private readonly apiBaseUrl: string;
  private publicKeyHex?: string;

  constructor(options: DiscordAdapterOptions = {}) {
    this.fetchFn = options.fetchFn;
    this.apiBaseUrl = stripTrailingSlashes(options.apiBaseUrl ?? DISCORD_API_BASE_URL);
    this.publicKeyHex = options.publicKeyHex;
  }

  async initialize(accountConfig: ChannelAccountConfig): Promise<void> {
    const rawToken =
      (accountConfig.credentials.botToken as string | undefined) ??
      (accountConfig.credentials.token as string | undefined) ??
      (accountConfig.credentials.apiKey as string | undefined);
    if (!rawToken || typeof rawToken !== 'string' || rawToken.trim().length === 0) {
      throw new Error('DiscordAdapter.initialize requires credentials.botToken (or token/apiKey)');
    }

    const publicKeyHex =
      (accountConfig.credentials.publicKeyHex as string | undefined) ??
      (accountConfig.credentials.publicKey as string | undefined) ??
      this.publicKeyHex;

    this.accounts.set(accountConfig.accountId, {
      botToken: rawToken.trim(),
      publicKeyHex,
      applicationId: accountConfig.credentials.applicationId as string | undefined
    });
    if (publicKeyHex) {
      this.publicKeyHex = publicKeyHex;
    }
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

    if (!this.fetchFn && isOfflineToken(state.botToken)) {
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
      const res = await doFetch(`${this.apiBaseUrl}/users/@me`, {
        method: 'GET',
        headers: {
          Authorization: `Bot ${state.botToken}`
        }
      });
      return {
        channelId: this.channelId,
        accountId,
        healthy: res.ok,
        latencyMs: Date.now() - startedAt,
        error: res.ok ? undefined : `Discord API HTTP ${res.status}`,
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
    const parsed = parseDiscordTarget(recipientId);
    if (!parsed || !SNOWFLAKE_REGEX.test(parsed.id)) {
      return {
        isValid: false,
        reason: 'Invalid Discord target (expected snowflake or channel:/thread:/dm:<snowflake>)'
      };
    }
    return {
      isValid: true,
      formattedId: `${parsed.kind}:${parsed.id}`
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
        error: `Discord account "${job.channelAccountId}" is not initialized`
      };
    }

    const target = parseDiscordTarget(job.recipientId);
    if (!target) {
      return {
        messageId: job.id,
        channelId: this.channelId,
        recipientId: job.recipientId,
        status: 'FAILED',
        deliveredAt: new Date(),
        error: 'Invalid Discord target snowflake'
      };
    }

    if (!this.fetchFn && isOfflineToken(state.botToken)) {
      return {
        messageId: job.id,
        externalMessageId: `discord-mock-${job.idempotencyKey}`,
        channelId: this.channelId,
        recipientId: job.recipientId,
        status: 'SENT',
        deliveredAt: new Date()
      };
    }

    const doFetch = this.fetchFn ?? fetch;
    try {
      let channelId = target.id;
      if (target.kind === 'dm') {
        const dmRes = await doFetch(`${this.apiBaseUrl}/users/@me/channels`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bot ${state.botToken}`
          },
          body: JSON.stringify({ recipient_id: target.id })
        });
        if (!dmRes.ok) {
          return {
            messageId: job.id,
            channelId: this.channelId,
            recipientId: job.recipientId,
            status: 'FAILED',
            deliveredAt: new Date(),
            error: `Failed to resolve DM channel: HTTP ${dmRes.status}`
          };
        }
        const dmData = (await dmRes.json()) as { id?: string };
        if (!dmData.id) {
          return {
            messageId: job.id,
            channelId: this.channelId,
            recipientId: job.recipientId,
            status: 'FAILED',
            deliveredAt: new Date(),
            error: 'DM channel response missing id'
          };
        }
        channelId = dmData.id;
      }

      const messageBody: Record<string, unknown> = { content: job.payload.text };
      if (job.payload.metadata?.includeTimePicker === true) {
        messageBody.components = buildDiscordTimePickerComponents();
      } else if (Array.isArray(job.payload.metadata?.components)) {
        messageBody.components = job.payload.metadata.components;
      }

      const sendRes = await doFetch(`${this.apiBaseUrl}/channels/${channelId}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bot ${state.botToken}`
        },
        body: JSON.stringify(messageBody)
      });

      if (!sendRes.ok) {
        return {
          messageId: job.id,
          channelId: this.channelId,
          recipientId: job.recipientId,
          status: 'FAILED',
          deliveredAt: new Date(),
          error: `Discord API HTTP ${sendRes.status}`
        };
      }

      const sendData = (await sendRes.json()) as { id?: string };
      return {
        messageId: job.id,
        externalMessageId: sendData.id ?? `discord-${Date.now()}`,
        channelId: this.channelId,
        recipientId: job.recipientId,
        status: 'SENT',
        deliveredAt: new Date()
      };
    } catch (err) {
      return {
        messageId: job.id,
        channelId: this.channelId,
        recipientId: job.recipientId,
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
    if (!this.publicKeyHex) {
      return { handled: false, actionTaken: 'MISSING_PUBLIC_KEY' };
    }

    const signature = readHeader(headers, 'x-signature-ed25519')?.trim();
    const timestamp = readHeader(headers, 'x-signature-timestamp')?.trim();
    if (!signature || !timestamp) {
      return { handled: false, actionTaken: 'INVALID_SIGNATURE' };
    }

    const bodyForVerify: Buffer | string =
      rawBody !== undefined
        ? rawBody
        : typeof payload === 'string'
          ? payload
          : JSON.stringify(payload ?? {});

    if (!verifyDiscordEd25519Signature(bodyForVerify, signature, timestamp, this.publicKeyHex)) {
      return { handled: false, actionTaken: 'INVALID_SIGNATURE' };
    }

    const interaction = (
      typeof payload === 'string' ? JSON.parse(payload) : (payload ?? {})
    ) as DiscordInteractionPayload;

    switch (interaction.type) {
      case 1:
        return { handled: true, actionTaken: 'PING_PONG' };
      case 2:
        return {
          handled: true,
          actionTaken: `SLASH_COMMAND:/${interaction.data?.name ?? 'unknown'}`
        };
      case 3:
        return {
          handled: true,
          actionTaken: `COMPONENT_INTERACTION:${interaction.data?.custom_id ?? 'unknown'}`
        };
      default:
        return { handled: false, actionTaken: `IGNORED_INTERACTION:${interaction.type ?? 'none'}` };
    }
  }
}

export const discordAdapter = new DiscordAdapter();
