import { createHash, randomUUID } from 'node:crypto';
import type {
  ChannelAccountConfig,
  ChannelCapabilities,
  DeliveryReceipt,
  HealthStatus,
  IChannelAdapter,
  RecipientValidationResult,
  ScheduledMessageJob
} from '@chronosend/adapter-sdk';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
  id: string;
}

export interface JsonRpcResponse<T = unknown> {
  jsonrpc: '2.0';
  result?: T;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
  id: string | null;
}

export type SignalRpcTransport = (
  endpoint: string,
  request: JsonRpcRequest
) => Promise<JsonRpcResponse>;

export type FetchLike = (
  input: string | URL,
  init?: RequestInit
) => Promise<Response>;

export interface SignalAdapterOptions {
  fetchFn?: FetchLike;
  rpcTransport?: SignalRpcTransport;
  now?: () => Date;
}

export interface SignalQrPairingStartResult {
  sessionId: string;
  provisioningUri: string;
  qrPayload: string;
  status: 'PENDING_PAIRING';
}

export interface SignalQrPairingFinishResult {
  sessionId: string;
  accountId: string;
  status: 'ACTIVE';
  linkedAt: Date;
  number?: string;
}

interface SignalAccountState {
  config: ChannelAccountConfig;
  endpoint: string;
  account: string;
  authToken?: string;
  mockMode: boolean;
  allowPublicEndpoint: boolean;
  status: 'INITIALIZED' | 'PENDING_PAIRING' | 'ACTIVE';
}

interface PendingPairingSession {
  sessionId: string;
  accountId: string;
  deviceName: string;
  provisioningUri: string;
  createdAt: Date;
}

const E164_REGEX = /^\+[1-9]\d{6,14}$/;
const DEFAULT_SIGNAL_ENDPOINT = 'http://127.0.0.1:8080/api/v1/rpc';

function isMockCredential(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return value.startsWith('test_') || value.startsWith('mock_');
}

function isValidTailscaleIpv4(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length !== 4 || parts[0] !== '100') return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const num = Number(part);
    return num >= 0 && num <= 255;
  });
}

/**
 * Validates that the signal-cli JSON-RPC endpoint stays on localhost, an internal
 * Docker/service domain (*.internal), Tailscale (100.*), or a Unix domain socket.
 * Prevents SSRF to arbitrary public hosts (T-M7-04).
 */
export function validateSignalEndpoint(
  endpoint: string,
  allowPublicEndpoint = false
): { valid: boolean; reason?: string } {
  const trimmed = endpoint.trim();
  if (!trimmed) {
    return { valid: false, reason: 'Signal RPC endpoint must not be empty' };
  }

  // Allow Unix domain sockets
  if (trimmed.startsWith('unix:') || trimmed.startsWith('/')) {
    return { valid: true };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: `Invalid Signal RPC endpoint URL: ${trimmed}` };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      reason: `Unsupported Signal RPC protocol "${parsed.protocol}" (expected http:, https:, or unix:)`
    };
  }

  if (allowPublicEndpoint) {
    return { valid: true };
  }

  const host = parsed.hostname.toLowerCase();
  const isLocalhost =
    host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  const isInternalDomain = host.endsWith('.internal');
  const isTailscale = isValidTailscaleIpv4(host);

  if (isLocalhost || isInternalDomain || isTailscale) {
    return { valid: true };
  }

  return {
    valid: false,
    reason: `Blocked non-internal Signal RPC host "${host}" (T-M7-04 SSRF protection)`
  };
}

export class SignalAdapter implements IChannelAdapter {
  readonly channelId = 'signal';
  readonly displayName = 'Signal E2EE (signal-cli JSON-RPC)';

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

  private readonly accounts = new Map<string, SignalAccountState>();
  private readonly pendingPairings = new Map<string, PendingPairingSession>();
  private readonly fetchFn: FetchLike;
  private readonly rpcTransport?: SignalRpcTransport;
  private readonly now: () => Date;

  constructor(options: SignalAdapterOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.rpcTransport = options.rpcTransport;
    this.now = options.now ?? (() => new Date());
  }

  async initialize(accountConfig: ChannelAccountConfig): Promise<void> {
    const creds = accountConfig.credentials ?? {};
    const endpoint =
      typeof creds.rpcUrl === 'string' && creds.rpcUrl.trim().length > 0
        ? creds.rpcUrl.trim()
        : typeof creds.endpoint === 'string' && creds.endpoint.trim().length > 0
          ? creds.endpoint.trim()
          : DEFAULT_SIGNAL_ENDPOINT;

    const allowPublicEndpoint = creds.allowPublicEndpoint === true;
    const endpointCheck = validateSignalEndpoint(endpoint, allowPublicEndpoint);
    if (!endpointCheck.valid) {
      throw new Error(endpointCheck.reason ?? 'Invalid Signal RPC endpoint');
    }

    const account =
      typeof creds.account === 'string' && creds.account.trim().length > 0
        ? creds.account.trim()
        : accountConfig.accountIdentifier;

    const authToken =
      typeof creds.authToken === 'string'
        ? creds.authToken
        : typeof creds.token === 'string'
          ? creds.token
          : undefined;

    const mockMode =
      isMockCredential(account) ||
      isMockCredential(authToken) ||
      isMockCredential(creds.apiKey) ||
      isMockCredential(accountConfig.accountId);

    this.accounts.set(accountConfig.accountId, {
      config: accountConfig,
      endpoint,
      account,
      authToken,
      mockMode,
      allowPublicEndpoint,
      status: 'INITIALIZED'
    });
  }

  async shutdown(accountId: string): Promise<void> {
    this.accounts.delete(accountId);
    for (const [sessionId, session] of this.pendingPairings.entries()) {
      if (session.accountId === accountId) {
        this.pendingPairings.delete(sessionId);
      }
    }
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
        error: `Signal account "${accountId}" is not initialized`,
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
      const response = await this.invokeRpc(state, 'version', {});
      if (response.error) {
        return {
          channelId: this.channelId,
          accountId,
          healthy: false,
          latencyMs: Date.now() - start,
          error: response.error.message,
          timestamp: this.now()
        };
      }
      return {
        channelId: this.channelId,
        accountId,
        healthy: true,
        latencyMs: Date.now() - start,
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
    if (!E164_REGEX.test(trimmed)) {
      return {
        isValid: false,
        reason: `Invalid Signal E.164 recipient "${trimmed}" (expected +<country><subscriber>, 7-15 digits)`
      };
    }
    return {
      isValid: true,
      formattedId: trimmed
    };
  }

  /**
   * Starts secondary-device QR pairing via signal-cli JSON-RPC `startLink`.
   * In `test_`/`mock_` mode, returns a deterministic local `sgnl://linkdevice` URI.
   */
  async startSecondaryDeviceQrPairing(
    accountId: string,
    deviceName = 'Chronosend'
  ): Promise<SignalQrPairingStartResult> {
    const state = this.requireAccount(accountId);
    let provisioningUri: string;
    let sessionId: string;

    if (state.mockMode) {
      sessionId = `sig-pair-${createHash('sha256')
        .update(`${accountId}:${deviceName}`)
        .digest('hex')
        .slice(0, 12)}`;
      const uuid = createHash('sha256')
        .update(`uuid:${sessionId}`)
        .digest('hex')
        .slice(0, 22);
      const pubKey = createHash('sha256')
        .update(`pub:${sessionId}`)
        .digest('base64url');
      provisioningUri = `sgnl://linkdevice?uuid=${encodeURIComponent(uuid)}&pub_key=${encodeURIComponent(pubKey)}`;
    } else {
      const response = await this.invokeRpc<{ deviceLinkUri?: string; uri?: string }>(
        state,
        'startLink',
        { deviceName }
      );
      if (response.error) {
        throw new Error(`signal-cli startLink failed: ${response.error.message}`);
      }
      const uri = response.result?.deviceLinkUri ?? response.result?.uri;
      if (!uri || !uri.startsWith('sgnl://linkdevice?')) {
        throw new Error('signal-cli startLink did not return a valid sgnl://linkdevice provisioning URI');
      }
      provisioningUri = uri;
      sessionId = `sig-pair-${randomUUID()}`;
    }

    state.status = 'PENDING_PAIRING';
    this.pendingPairings.set(sessionId, {
      sessionId,
      accountId,
      deviceName,
      provisioningUri,
      createdAt: this.now()
    });

    return {
      sessionId,
      provisioningUri,
      qrPayload: provisioningUri,
      status: 'PENDING_PAIRING'
    };
  }

  /**
   * Completes secondary-device QR pairing via signal-cli JSON-RPC `finishLink`.
   */
  async finishSecondaryDeviceQrPairing(
    accountId: string,
    sessionId: string
  ): Promise<SignalQrPairingFinishResult> {
    const state = this.requireAccount(accountId);
    const pending = this.pendingPairings.get(sessionId);
    if (!pending || pending.accountId !== accountId) {
      throw new Error(`No pending Signal pairing session "${sessionId}" for account "${accountId}"`);
    }

    let linkedNumber: string | undefined;

    if (!state.mockMode) {
      const response = await this.invokeRpc<{ number?: string; account?: string }>(
        state,
        'finishLink',
        {
          deviceLinkUri: pending.provisioningUri,
          deviceName: pending.deviceName
        }
      );
      if (response.error) {
        throw new Error(`signal-cli finishLink failed: ${response.error.message}`);
      }
      linkedNumber = response.result?.number ?? response.result?.account;
      if (linkedNumber) {
        state.account = linkedNumber;
      }
    } else {
      linkedNumber = state.account;
    }

    this.pendingPairings.delete(sessionId);
    state.status = 'ACTIVE';

    return {
      sessionId,
      accountId,
      status: 'ACTIVE',
      linkedAt: this.now(),
      number: linkedNumber
    };
  }

  async sendMessage(job: ScheduledMessageJob): Promise<DeliveryReceipt> {
    const state = this.requireAccount(job.channelAccountId);
    const recipientValidation = await this.validateRecipient(
      job.channelAccountId,
      job.recipientId
    );
    if (!recipientValidation.isValid) {
      return {
        messageId: job.id,
        channelId: this.channelId,
        recipientId: job.recipientId,
        status: 'FAILED',
        deliveredAt: this.now(),
        error: recipientValidation.reason
      };
    }

    const messageText = job.payload.text ?? '';
    if (messageText.length > this.capabilities.maxPayloadLength) {
      return {
        messageId: job.id,
        channelId: this.channelId,
        recipientId: job.recipientId,
        status: 'FAILED',
        deliveredAt: this.now(),
        error: `Payload length ${messageText.length} exceeds Signal limit of ${this.capabilities.maxPayloadLength} characters`
      };
    }

    if (state.mockMode) {
      return {
        messageId: job.id,
        externalMessageId: `sig-mock-${job.idempotencyKey || job.id}`,
        channelId: this.channelId,
        recipientId: recipientValidation.formattedId!,
        status: 'SENT',
        deliveredAt: this.now()
      };
    }

    try {
      const response = await this.invokeRpc<{ timestamp?: number; results?: Array<{ type?: string }> }>(
        state,
        'send',
        {
          account: state.account,
          recipient: [recipientValidation.formattedId!],
          message: messageText
        },
        job.idempotencyKey || job.id
      );

      if (response.error) {
        return {
          messageId: job.id,
          channelId: this.channelId,
          recipientId: recipientValidation.formattedId!,
          status: 'FAILED',
          deliveredAt: this.now(),
          error: `signal-cli send error (${response.error.code}): ${response.error.message}`
        };
      }

      const timestamp = response.result?.timestamp;
      return {
        messageId: job.id,
        externalMessageId: timestamp ? `sig-${timestamp}` : `sig-${job.idempotencyKey || job.id}`,
        channelId: this.channelId,
        recipientId: recipientValidation.formattedId!,
        status: 'SENT',
        deliveredAt: this.now()
      };
    } catch (err) {
      return {
        messageId: job.id,
        channelId: this.channelId,
        recipientId: recipientValidation.formattedId!,
        status: 'FAILED',
        deliveredAt: this.now(),
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  private requireAccount(accountId: string): SignalAccountState {
    const state = this.accounts.get(accountId);
    if (!state) {
      throw new Error(`Signal account "${accountId}" is not initialized`);
    }
    return state;
  }

  private async invokeRpc<T = unknown>(
    state: SignalAccountState,
    method: string,
    params: Record<string, unknown>,
    id: string = randomUUID()
  ): Promise<JsonRpcResponse<T>> {
    const endpointCheck = validateSignalEndpoint(state.endpoint, state.allowPublicEndpoint);
    if (!endpointCheck.valid) {
      throw new Error(endpointCheck.reason ?? 'Invalid Signal RPC endpoint');
    }

    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      method,
      params,
      id
    };

    if (this.rpcTransport) {
      return (await this.rpcTransport(state.endpoint, request)) as JsonRpcResponse<T>;
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    };
    if (state.authToken) {
      headers['Authorization'] = `Bearer ${state.authToken}`;
    }

    const res = await this.fetchFn(state.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(request)
    });

    if (!res.ok) {
      throw new Error(`signal-cli HTTP ${res.status}: ${res.statusText}`);
    }

    return (await res.json()) as JsonRpcResponse<T>;
  }
}

export const signalAdapter = new SignalAdapter();
