import type { ScheduledMessageStatus } from '@chronosend/types';

export type ChannelConnectionStatus =
  | 'ACTIVE'
  | 'DISCONNECTED'
  | 'BANNED'
  | 'PENDING_PAIRING';

export interface ChannelConnectionCard {
  channelId: string;
  displayName: string;
  status: ChannelConnectionStatus;
  accountIdentifier: string;
  lastHealthAt: string;
  requiresQrPairing: boolean;
  pairingUri?: string;
}

export interface CalendarScheduleEntry {
  id: string;
  channelId: string;
  recipientLabel: string;
  scheduledAtUtc: string;
  localFormattedTime: string;
  timeZone: string;
  status: ScheduledMessageStatus | string;
  recurrenceRule?: string;
  autoFallback: boolean;
}

export type CsvBatchStatus =
  | 'IDLE'
  | 'UPLOADING'
  | 'STREAMING'
  | 'COMPLETED'
  | 'FAILED';

export interface CsvBatchProgressState {
  batchId: string;
  totalRows: number;
  acceptedRows: number;
  rejectedRows: number;
  sanitizedFormulaCount: number;
  status: CsvBatchStatus;
}

export type SubscriptionTier = 'FREE' | 'PRO' | 'BUSINESS';

export interface SubscriptionPlanView {
  tier: SubscriptionTier;
  used24h: number;
  limit24h: number;
  usedMonthly: number;
  limitMonthly: number;
  stripeCustomerPortalUrl?: string;
}

export interface TierPolicy {
  tier: SubscriptionTier;
  label: string;
  priceMonthlyUsd: number;
  limit24h: number;
  limitMonthly: number;
}

export const TIER_POLICIES: Readonly<Record<SubscriptionTier, TierPolicy>> = {
  FREE: {
    tier: 'FREE',
    label: 'Free',
    priceMonthlyUsd: 0,
    limit24h: 5,
    limitMonthly: 20
  },
  PRO: {
    tier: 'PRO',
    label: 'Pro',
    priceMonthlyUsd: 19,
    limit24h: 100,
    limitMonthly: 1500
  },
  BUSINESS: {
    tier: 'BUSINESS',
    label: 'Business',
    priceMonthlyUsd: 79,
    limit24h: 1000,
    limitMonthly: 25000
  }
};

export interface CalendarFilterOptions {
  channelId?: string;
  status?: string;
  searchQuery?: string;
  timeZone?: string;
}

export interface CalendarDateGroup {
  dateKey: string;
  dateLabel: string;
  timeZone: string;
  entries: CalendarScheduleEntry[];
}

export interface CsvPreviewRow {
  rowNumber: number;
  rawLine: string;
  recipient: string;
  channelId: string;
  scheduledAt: string;
  message: string;
  sanitized: boolean;
  valid: boolean;
  error?: string;
}

export interface CsvPreviewResult {
  totalRows: number;
  validRows: number;
  rejectedRows: number;
  sanitizedFormulaCount: number;
  hasFormulaWarning: boolean;
  warnings: string[];
  rows: CsvPreviewRow[];
}

export type DashboardRoute =
  | 'overview'
  | 'channels'
  | 'calendar'
  | 'bulk-csv'
  | 'billing';

export interface DashboardViewState {
  activeRoute: DashboardRoute;
  timeZone: string;
  channels: ChannelConnectionCard[];
  calendarEntries: CalendarScheduleEntry[];
  calendarFilters?: CalendarFilterOptions;
  csvBatch: CsvBatchProgressState;
  subscription: SubscriptionPlanView;
  signalPairingUri?: string;
  csvPreview?: CsvPreviewResult;
}

const FORMULA_PREFIX_RE = /^[=+\-@]/;
const E164_PHONE_RE = /^\+\d{7,15}$/;

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone || typeof timeZone !== 'string') return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function formatInTimeZone(isoUtc: string, timeZone: string): string {
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) {
    return isoUtc;
  }
  const safeTz = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: safeTz,
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZoneName: 'short'
  }).format(date);
}

function formatDateKeyInTimeZone(isoUtc: string, timeZone: string): string {
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) {
    return 'unknown-date';
  }
  const safeTz = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value ?? '0000';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

function formatDateHeadingInTimeZone(isoUtc: string, timeZone: string): string {
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) {
    return 'Unscheduled';
  }
  const safeTz = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: safeTz,
    weekday: 'short',
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  }).format(date);
}

export function filterAndGroupCalendarEntries(
  entries: readonly CalendarScheduleEntry[],
  options: CalendarFilterOptions = {}
): CalendarDateGroup[] {
  const channelFilter = options.channelId?.trim().toLowerCase() ?? '';
  const statusFilter = options.status?.trim().toUpperCase() ?? '';
  const queryFilter = options.searchQuery?.trim().toLowerCase() ?? '';
  const targetTimeZone =
    options.timeZone && isValidTimeZone(options.timeZone)
      ? options.timeZone
      : undefined;

  const filtered = entries.filter((entry) => {
    if (
      channelFilter &&
      channelFilter !== 'all' &&
      entry.channelId.toLowerCase() !== channelFilter
    ) {
      return false;
    }
    if (
      statusFilter &&
      statusFilter !== 'ALL' &&
      String(entry.status).toUpperCase() !== statusFilter
    ) {
      return false;
    }
    if (queryFilter) {
      const haystack = `${entry.recipientLabel} ${entry.channelId} ${entry.id} ${entry.recurrenceRule ?? ''}`.toLowerCase();
      if (!haystack.includes(queryFilter)) {
        return false;
      }
    }
    return true;
  });

  const sorted = [...filtered].sort((a, b) => {
    const tA = new Date(a.scheduledAtUtc).getTime();
    const tB = new Date(b.scheduledAtUtc).getTime();
    return (Number.isNaN(tA) ? 0 : tA) - (Number.isNaN(tB) ? 0 : tB);
  });

  const groups = new Map<string, CalendarDateGroup>();

  for (const entry of sorted) {
    const effectiveTz =
      targetTimeZone ?? (isValidTimeZone(entry.timeZone) ? entry.timeZone : 'UTC');
    const dateKey = formatDateKeyInTimeZone(entry.scheduledAtUtc, effectiveTz);
    const localFormattedTime = formatInTimeZone(entry.scheduledAtUtc, effectiveTz);

    const renderedEntry: CalendarScheduleEntry = {
      ...entry,
      timeZone: effectiveTz,
      localFormattedTime
    };

    const existing = groups.get(dateKey);
    if (existing) {
      existing.entries.push(renderedEntry);
    } else {
      groups.set(dateKey, {
        dateKey,
        dateLabel: formatDateHeadingInTimeZone(entry.scheduledAtUtc, effectiveTz),
        timeZone: effectiveTz,
        entries: [renderedEntry]
      });
    }
  }

  return Array.from(groups.values()).sort((a, b) =>
    a.dateKey.localeCompare(b.dateKey)
  );
}

function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function sanitizeFormulaCell(
  value: string,
  allowE164 = false
): { value: string; sanitized: boolean } {
  if (allowE164 && E164_PHONE_RE.test(value)) {
    return { value, sanitized: false };
  }
  if (FORMULA_PREFIX_RE.test(value)) {
    return { value: `'${value}`, sanitized: true };
  }
  return { value, sanitized: false };
}

export function previewBulkCsvRows(csvText: string): CsvPreviewResult {
  const lines = csvText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return {
      totalRows: 0,
      validRows: 0,
      rejectedRows: 0,
      sanitizedFormulaCount: 0,
      hasFormulaWarning: false,
      warnings: [],
      rows: []
    };
  }

  const firstCells = splitCsvLine(lines[0]).map((c) => c.toLowerCase());
  const hasHeader =
    firstCells.includes('recipient') ||
    firstCells.includes('channel') ||
    firstCells.includes('channel_id') ||
    firstCells.includes('scheduled_at') ||
    firstCells.includes('message');

  const dataLines = hasHeader ? lines.slice(1) : lines;
  const rows: CsvPreviewRow[] = [];
  const warnings: string[] = [];
  let validRows = 0;
  let rejectedRows = 0;
  let sanitizedFormulaCount = 0;

  for (let idx = 0; idx < dataLines.length; idx += 1) {
    const rawLine = dataLines[idx];
    const rowNumber = idx + 1;
    const cols = splitCsvLine(rawLine);

    if (cols.length < 4) {
      rejectedRows += 1;
      rows.push({
        rowNumber,
        rawLine,
        recipient: cols[0] ?? '',
        channelId: cols[1] ?? '',
        scheduledAt: cols[2] ?? '',
        message: cols[3] ?? '',
        sanitized: false,
        valid: false,
        error: 'Expected at least 4 columns: recipient, channel_id, scheduled_at, message'
      });
      continue;
    }

    const r = sanitizeFormulaCell(cols[0], true);
    const c = sanitizeFormulaCell(cols[1]);
    const s = sanitizeFormulaCell(cols[2]);
    const m = sanitizeFormulaCell(cols[3]);

    const rowSanitizedCount =
      (r.sanitized ? 1 : 0) +
      (c.sanitized ? 1 : 0) +
      (s.sanitized ? 1 : 0) +
      (m.sanitized ? 1 : 0);

    const sanitized = rowSanitizedCount > 0;
    if (sanitized) {
      sanitizedFormulaCount += rowSanitizedCount;
      warnings.push(
        `Row ${rowNumber}: Potential CSV formula injection detected and neutralized (${rowSanitizedCount} cell${rowSanitizedCount > 1 ? 's' : ''}).`
      );
    }

    const parsedDate = new Date(cols[2]);
    const isDateValid = !Number.isNaN(parsedDate.getTime());
    const hasMessage = cols[3].length > 0 && cols[3].length <= 500;
    const hasRecipient = cols[0].length > 0;
    const hasChannel = cols[1].length > 0;

    if (!hasRecipient || !hasChannel || !isDateValid || !hasMessage) {
      rejectedRows += 1;
      const reason = !hasRecipient
        ? 'Missing recipient identifier'
        : !hasChannel
          ? 'Missing channel_id'
          : !isDateValid
            ? 'Invalid ISO-8601 scheduled_at timestamp'
            : 'Message must be between 1 and 500 characters';
      rows.push({
        rowNumber,
        rawLine,
        recipient: r.value,
        channelId: c.value,
        scheduledAt: s.value,
        message: m.value,
        sanitized,
        valid: false,
        error: reason
      });
    } else {
      validRows += 1;
      rows.push({
        rowNumber,
        rawLine,
        recipient: r.value,
        channelId: c.value,
        scheduledAt: s.value,
        message: m.value,
        sanitized,
        valid: true
      });
    }
  }

  return {
    totalRows: dataLines.length,
    validRows,
    rejectedRows,
    sanitizedFormulaCount,
    hasFormulaWarning: sanitizedFormulaCount > 0,
    warnings,
    rows
  };
}

export function computeQuotaUtilization(used: number, limit: number): number {
  if (limit <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / limit) * 100)));
}

export function createDefaultDashboardState(
  activeRoute: DashboardRoute = 'overview'
): DashboardViewState {
  const defaultTz = 'UTC';
  return {
    activeRoute,
    timeZone: defaultTz,
    signalPairingUri: 'sgnl://linkdevice?uuid=chronosend-secondary-device&pub_key=pending',
    channels: [
      {
        channelId: 'whatsapp-cloud-api',
        displayName: 'WhatsApp Cloud API',
        status: 'ACTIVE',
        accountIdentifier: '+15550100001',
        lastHealthAt: '2026-06-01T08:00:00.000Z',
        requiresQrPairing: false
      },
      {
        channelId: 'viber',
        displayName: 'Viber Bot REST',
        status: 'ACTIVE',
        accountIdentifier: 'chronosend-viber-bot',
        lastHealthAt: '2026-06-01T08:00:00.000Z',
        requiresQrPairing: false
      },
      {
        channelId: 'discord',
        displayName: 'Discord Gateway v10',
        status: 'DISCONNECTED',
        accountIdentifier: 'guild-bot-pending',
        lastHealthAt: '2026-06-01T07:45:00.000Z',
        requiresQrPairing: false
      },
      {
        channelId: 'signal',
        displayName: 'Signal Linked Device',
        status: 'PENDING_PAIRING',
        accountIdentifier: 'signal-cli-secondary',
        lastHealthAt: '2026-06-01T07:50:00.000Z',
        requiresQrPairing: true,
        pairingUri: 'sgnl://linkdevice?uuid=chronosend-secondary-device&pub_key=pending'
      },
      {
        channelId: 'line',
        displayName: 'LINE Flex API',
        status: 'DISCONNECTED',
        accountIdentifier: 'line-channel-pending',
        lastHealthAt: '2026-06-01T07:40:00.000Z',
        requiresQrPairing: false
      },
      {
        channelId: 'imessage',
        displayName: 'iMessage BlueBubbles',
        status: 'DISCONNECTED',
        accountIdentifier: 'macos-relay-pending',
        lastHealthAt: '2026-06-01T07:35:00.000Z',
        requiresQrPairing: false
      }
    ],
    calendarEntries: [
      {
        id: 'sch-001',
        channelId: 'whatsapp-cloud-api',
        recipientLabel: 'Alice Example',
        scheduledAtUtc: '2026-06-02T14:00:00.000Z',
        localFormattedTime: formatInTimeZone('2026-06-02T14:00:00.000Z', defaultTz),
        timeZone: defaultTz,
        status: 'PENDING',
        recurrenceRule: 'FREQ=DAILY',
        autoFallback: true
      },
      {
        id: 'sch-002',
        channelId: 'discord',
        recipientLabel: '#ops-reminders',
        scheduledAtUtc: '2026-06-02T16:30:00.000Z',
        localFormattedTime: formatInTimeZone('2026-06-02T16:30:00.000Z', defaultTz),
        timeZone: defaultTz,
        status: 'NOTIFIED',
        autoFallback: false
      }
    ],
    csvBatch: {
      batchId: 'batch-idle',
      totalRows: 0,
      acceptedRows: 0,
      rejectedRows: 0,
      sanitizedFormulaCount: 0,
      status: 'IDLE'
    },
    subscription: {
      tier: 'FREE',
      used24h: 2,
      limit24h: TIER_POLICIES.FREE.limit24h,
      usedMonthly: 7,
      limitMonthly: TIER_POLICIES.FREE.limitMonthly,
      stripeCustomerPortalUrl: '/billing'
    }
  };
}
