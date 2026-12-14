import type {
  CalendarScheduleEntry,
  ChannelConnectionCard,
  CsvBatchProgressState
} from './models.js';

export type FetchLike = (
  input: string | URL,
  init?: RequestInit
) => Promise<Response>;

export interface PortalClientOptions {
  baseUrl?: string;
  fetchImpl?: FetchLike;
  defaultHeaders?: Record<string, string>;
}

export interface SignalPairingResponse {
  channelId: 'signal';
  status: 'PENDING_PAIRING' | 'ACTIVE';
  pairingUri: string;
  expiresAt?: string;
}

export interface CreateScheduleRequest {
  channelId: string;
  recipientId: string;
  text: string;
  scheduledAtUtc: string;
  timeZone: string;
  recurrenceRule?: string;
  autoFallback?: boolean;
}

export interface ListSchedulesQuery {
  channelId?: string;
  status?: string;
  searchQuery?: string;
  timeZone?: string;
}

export interface EventsStreamDescriptor {
  url: string;
  withCredentials: boolean;
  events: readonly string[];
}

export class PortalApiError extends Error {
  readonly status: number;
  readonly path: string;

  constructor(message: string, status: number, path: string) {
    super(message);
    this.name = 'PortalApiError';
    this.status = status;
    this.path = path;
  }
}

export class ChronosendPortalClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly defaultHeaders: Record<string, string>;

  constructor(options: PortalClientOptions = {}) {
    const rawBaseUrl = options.baseUrl ?? '';
    let end = rawBaseUrl.length;
    while (end > 0 && rawBaseUrl.charCodeAt(end - 1) === 47) {
      end -= 1;
    }
    this.baseUrl = rawBaseUrl.slice(0, end);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.defaultHeaders = { ...(options.defaultHeaders ?? {}) };
  }

  private buildUrl(path: string): string {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    return `${this.baseUrl}${normalizedPath}`;
  }

  private async requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const url = this.buildUrl(path);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...this.defaultHeaders,
      ...(init.headers as Record<string, string> | undefined)
    };

    const response = await this.fetchImpl(url, {
      credentials: 'same-origin',
      ...init,
      headers
    });

    if (!response.ok) {
      let detail = response.statusText || 'Request failed';
      try {
        const body = (await response.json()) as { error?: string; message?: string };
        detail = body.error ?? body.message ?? detail;
      } catch {
        // Keep statusText fallback when body is not JSON.
      }
      throw new PortalApiError(detail, response.status, path);
    }

    return (await response.json()) as T;
  }

  async listChannels(): Promise<ChannelConnectionCard[]> {
    return this.requestJson<ChannelConnectionCard[]>('/api/v1/channels', {
      method: 'GET'
    });
  }

  async requestSignalPairing(
    accountIdentifier?: string
  ): Promise<SignalPairingResponse> {
    return this.requestJson<SignalPairingResponse>('/api/v1/channels/signal/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        accountIdentifier ? { accountIdentifier } : {}
      )
    });
  }

  async listSchedules(
    query: ListSchedulesQuery = {}
  ): Promise<CalendarScheduleEntry[]> {
    const params = new URLSearchParams();
    if (query.channelId) params.set('channelId', query.channelId);
    if (query.status) params.set('status', query.status);
    if (query.searchQuery) params.set('searchQuery', query.searchQuery);
    if (query.timeZone) params.set('timeZone', query.timeZone);
    const qs = params.toString();
    const path = qs ? `/api/v1/schedules?${qs}` : '/api/v1/schedules';
    return this.requestJson<CalendarScheduleEntry[]>(path, {
      method: 'GET'
    });
  }

  async createSchedule(
    input: CreateScheduleRequest
  ): Promise<CalendarScheduleEntry> {
    return this.requestJson<CalendarScheduleEntry>('/api/v1/schedules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input)
    });
  }

  async uploadBulkCsv(
    csvText: string,
    fileName = 'schedules.csv'
  ): Promise<CsvBatchProgressState> {
    return this.requestJson<CsvBatchProgressState>('/api/v1/schedules/bulk-csv', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName, csvText })
    });
  }

  getEventsStreamDescriptor(): EventsStreamDescriptor {
    return {
      url: this.buildUrl('/api/v1/events/stream'),
      withCredentials: true,
      events: ['csv_progress', 'schedule_status', 'channel_health']
    };
  }
}
