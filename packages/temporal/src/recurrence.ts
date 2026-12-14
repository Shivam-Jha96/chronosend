import { DateTime } from 'luxon';

export const MAX_FAST_FORWARD_STEPS = 10_000;
export const MAX_RECURRENCE_INTERVAL = 365;
export const MAX_RECURRENCE_COUNT = 1_000;

export type RecurrenceFrequency = 'HOURLY' | 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';

export type WeekdayCode = 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA' | 'SU';

const WEEKDAY_TO_LUXON: Record<WeekdayCode, number> = {
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
  SU: 7,
};

const VALID_FREQUENCIES = new Set<RecurrenceFrequency>([
  'HOURLY',
  'DAILY',
  'WEEKLY',
  'MONTHLY',
  'YEARLY',
]);

const VALID_WEEKDAYS = new Set<WeekdayCode>(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']);

export interface ParsedRecurrenceRule {
  canonical: string;
  freq: RecurrenceFrequency;
  interval: number;
  byDay?: WeekdayCode[];
  byMonthDay?: number;
  count?: number;
  until?: Date;
}

export interface WallClockAnchor {
  anchorDayOfMonth: number;
  wallClockHour: number;
  wallClockMinute: number;
  timeZone: string;
}

export interface ComputeNextOccurrenceOptions {
  anchorDayOfMonth?: number;
  wallClockHour?: number;
  wallClockMinute?: number;
}

export interface FastForwardInput {
  currentScheduledAt: Date;
  rule: string;
  timeZone: string;
  anchorDayOfMonth: number;
  wallClockHour: number;
  wallClockMinute: number;
  currentOccurrenceIndex: number;
  maxOccurrences?: number | null;
  recurrenceUntilAt?: Date | null;
  now?: Date;
}

export interface FastForwardResult {
  nextScheduledAt: Date | null;
  nextOccurrenceIndex: number;
  misfiredOccurrences: Date[];
  seriesCompleted: boolean;
}

/**
 * Safely normalizes an IANA timezone string, falling back to 'UTC' only if invalid.
 */
function resolveZone(timeZone: string): string {
  const candidate = (timeZone || 'UTC').trim();
  const dt = DateTime.now().setZone(candidate);
  return dt.isValid ? candidate : 'UTC';
}

/**
 * Parses a shorthand recurrence string or RFC-5545 RRULE subset in linear time (no ReDoS).
 */
export function parseRecurrenceRule(rawRule: string): ParsedRecurrenceRule {
  const trimmed = rawRule.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new Error(`Invalid recurrence rule length: "${rawRule}"`);
  }

  const upper = trimmed.toUpperCase();

  // Case-insensitive shorthands
  switch (upper) {
    case 'HOURLY':
      return { canonical: 'FREQ=HOURLY', freq: 'HOURLY', interval: 1 };
    case 'DAILY':
      return { canonical: 'FREQ=DAILY', freq: 'DAILY', interval: 1 };
    case 'WEEKLY':
      return { canonical: 'FREQ=WEEKLY', freq: 'WEEKLY', interval: 1 };
    case 'WEEKDAYS':
      return {
        canonical: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
        freq: 'WEEKLY',
        interval: 1,
        byDay: ['MO', 'TU', 'WE', 'TH', 'FR'],
      };
    case 'MONTHLY':
      return { canonical: 'FREQ=MONTHLY', freq: 'MONTHLY', interval: 1 };
    case 'YEARLY':
      return { canonical: 'FREQ=YEARLY', freq: 'YEARLY', interval: 1 };
    default:
      break;
  }

  const stripped = upper.startsWith('RRULE:') ? upper.slice(6) : upper;
  const parts = stripped.split(';').filter((p) => p.length > 0);
  if (parts.length === 0) {
    throw new Error(`Empty recurrence rule: "${rawRule}"`);
  }

  let freq: RecurrenceFrequency | undefined;
  let interval = 1;
  let byDay: WeekdayCode[] | undefined;
  let byMonthDay: number | undefined;
  let count: number | undefined;
  let until: Date | undefined;

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0 || eqIdx === part.length - 1) {
      throw new Error(`Malformed RRULE component "${part}" in "${rawRule}"`);
    }
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();

    switch (key) {
      case 'FREQ': {
        if (!VALID_FREQUENCIES.has(val as RecurrenceFrequency)) {
          throw new Error(`Unsupported FREQ value "${val}"`);
        }
        freq = val as RecurrenceFrequency;
        break;
      }
      case 'INTERVAL': {
        if (!/^\d+$/.test(val)) {
          throw new Error(`Invalid INTERVAL value "${val}"`);
        }
        interval = Number(val);
        if (!Number.isInteger(interval) || interval < 1 || interval > MAX_RECURRENCE_INTERVAL) {
          throw new Error(`INTERVAL must be between 1 and ${MAX_RECURRENCE_INTERVAL}, got ${val}`);
        }
        break;
      }
      case 'BYDAY': {
        const codes = val.split(',').map((c) => c.trim());
        if (codes.length === 0 || codes.some((c) => !VALID_WEEKDAYS.has(c as WeekdayCode))) {
          throw new Error(`Invalid BYDAY value "${val}"`);
        }
        // Deduplicate and preserve canonical weekday order
        const seen = new Set<WeekdayCode>(codes as WeekdayCode[]);
        byDay = (['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as WeekdayCode[]).filter((d) =>
          seen.has(d)
        );
        break;
      }
      case 'BYMONTHDAY': {
        if (!/^\d+$/.test(val)) {
          throw new Error(`Invalid BYMONTHDAY value "${val}"`);
        }
        byMonthDay = Number(val);
        if (!Number.isInteger(byMonthDay) || byMonthDay < 1 || byMonthDay > 31) {
          throw new Error(`BYMONTHDAY must be between 1 and 31, got ${val}`);
        }
        break;
      }
      case 'COUNT': {
        if (!/^\d+$/.test(val)) {
          throw new Error(`Invalid COUNT value "${val}"`);
        }
        count = Number(val);
        if (!Number.isInteger(count) || count < 1 || count > MAX_RECURRENCE_COUNT) {
          throw new Error(`COUNT must be between 1 and ${MAX_RECURRENCE_COUNT}, got ${val}`);
        }
        break;
      }
      case 'UNTIL': {
        let parsedDt = DateTime.fromISO(val, { zone: 'utc' });
        if (!parsedDt.isValid) {
          parsedDt = DateTime.fromFormat(val, "yyyyMMdd'T'HHmmss'Z'", { zone: 'utc' });
        }
        if (!parsedDt.isValid) {
          throw new Error(`Invalid UNTIL value "${val}"`);
        }
        until = parsedDt.toJSDate();
        break;
      }
      default:
        throw new Error(`Unsupported RRULE key "${key}"`);
    }
  }

  if (!freq) {
    throw new Error(`Missing required FREQ in recurrence rule "${rawRule}"`);
  }

  const canonicalParts: string[] = [`FREQ=${freq}`];
  if (interval !== 1) canonicalParts.push(`INTERVAL=${interval}`);
  if (byDay && byDay.length > 0) canonicalParts.push(`BYDAY=${byDay.join(',')}`);
  if (byMonthDay !== undefined) canonicalParts.push(`BYMONTHDAY=${byMonthDay}`);
  if (count !== undefined) canonicalParts.push(`COUNT=${count}`);
  if (until !== undefined) canonicalParts.push(`UNTIL=${until.toISOString()}`);

  return {
    canonical: canonicalParts.join(';'),
    freq,
    interval,
    byDay,
    byMonthDay,
    count,
    until,
  };
}

export function isValidRecurrenceRule(rawRule: string): boolean {
  try {
    parseRecurrenceRule(rawRule);
    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts local wall-clock anchor components from a UTC Date in an IANA timezone.
 */
export function extractWallClockAnchor(scheduledAt: Date, timeZone = 'UTC'): WallClockAnchor {
  const zone = resolveZone(timeZone);
  const local = DateTime.fromJSDate(scheduledAt, { zone });
  return {
    anchorDayOfMonth: local.day,
    wallClockHour: local.hour,
    wallClockMinute: local.minute,
    timeZone: zone,
  };
}

/**
 * Constructs a local DateTime in `zone` at the requested wall-clock time.
 *
 * DST Spring-Forward Gap (`FR-REC-02`):
 * If the requested local wall-clock time falls inside a non-existent gap (e.g., 02:30 on US
 * spring-forward day), Luxon shifts forward by the gap duration. We normalize to the exact
 * start of the post-transition hour (e.g. 03:00 EDT, 02:00 BST, 03:00 CEST), while keeping
 * the row's stored nominal `wallClockHour`/`wallClockMinute` unchanged for the next day.
 *
 * DST Fall-Back Fold (`FR-REC-02`):
 * Luxon deterministically selects the earlier (first) offset occurrence without double-firing.
 */
function buildAnchoredLocalDateTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  zone: string
): DateTime {
  const candidate = DateTime.fromObject(
    { year, month, day, hour, minute, second: 0, millisecond: 0 },
    { zone }
  );

  // Detect spring-forward non-existent local wall-clock gap:
  // If Luxon adjusted hour/minute forward on the same calendar date, snap to the exact start
  // of the post-transition hour (e.g. 02:30 -> 03:00, 01:30 -> 02:00).
  if (
    candidate.year === year &&
    candidate.month === month &&
    candidate.day === day &&
    (candidate.hour !== hour || candidate.minute !== minute)
  ) {
    return candidate.set({ minute: 0, second: 0, millisecond: 0 });
  }

  // Detect fall-back ambiguous local wall-clock fold:
  // Deterministically select the earlier (first / pre-transition DST) occurrence without double-firing.
  const possible = candidate.getPossibleOffsets();
  if (possible.length > 1) {
    possible.sort((a, b) => a.toMillis() - b.toMillis());
    return possible[0];
  }

  return candidate;
}

/**
 * Calendar-anchored month-end / leap-day recurrence step (`FR-REC-03`).
 * Clamps target day to `Math.min(anchorDay, targetMonth.daysInMonth)` so Jan 31 -> Feb 28 -> Mar 31.
 */
export function computeNextMonthlyAnchor(
  fromLocal: string,
  anchorDay: number,
  rule: 'MONTHLY' | 'YEARLY',
  interval = 1,
  timeZone = 'UTC'
): string {
  const zone = resolveZone(timeZone);
  const dt = DateTime.fromISO(fromLocal, { zone });
  if (!dt.isValid) {
    throw new Error(`Invalid local ISO timestamp "${fromLocal}"`);
  }

  const targetMonthBase =
    rule === 'MONTHLY'
      ? DateTime.fromObject({ year: dt.year, month: dt.month, day: 1 }, { zone }).plus({
          months: interval,
        })
      : DateTime.fromObject({ year: dt.year + interval, month: dt.month, day: 1 }, { zone });

  const clampedDay = Math.min(anchorDay, targetMonthBase.daysInMonth ?? 28);
  const nextDt = buildAnchoredLocalDateTime(
    targetMonthBase.year,
    targetMonthBase.month,
    clampedDay,
    dt.hour,
    dt.minute,
    zone
  );
  return nextDt.toFormat("yyyy-MM-dd'T'HH:mm");
}

/**
 * Computes the next scheduled UTC instant preserving local wall-clock time across DST and month-end boundaries.
 */
export function computeNextOccurrence(
  lastScheduled: Date,
  cronOrRule: string,
  timeZone = 'UTC',
  options?: ComputeNextOccurrenceOptions
): Date {
  const parsed = parseRecurrenceRule(cronOrRule);
  const zone = resolveZone(timeZone);
  const currentLocal = DateTime.fromJSDate(lastScheduled, { zone });

  if (parsed.freq === 'HOURLY') {
    // Pure UTC elapsed-hour advance to guarantee deterministic hourly cadence across DST folds
    return new Date(lastScheduled.getTime() + parsed.interval * 3_600_000);
  }

  const anchorHour = options?.wallClockHour ?? currentLocal.hour;
  const anchorMinute = options?.wallClockMinute ?? currentLocal.minute;
  const anchorDay = options?.anchorDayOfMonth ?? parsed.byMonthDay ?? currentLocal.day;

  if (parsed.freq === 'DAILY') {
    const targetDate = currentLocal.plus({ days: parsed.interval });
    return buildAnchoredLocalDateTime(
      targetDate.year,
      targetDate.month,
      targetDate.day,
      anchorHour,
      anchorMinute,
      zone
    ).toJSDate();
  }

  if (parsed.freq === 'WEEKLY') {
    if (parsed.byDay && parsed.byDay.length > 0) {
      const allowedWeekdays = new Set(parsed.byDay.map((d) => WEEKDAY_TO_LUXON[d]));
      // Look forward day-by-day within the current week first
      for (let offset = 1; offset <= 7; offset += 1) {
        const probe = currentLocal.plus({ days: offset });
        if (offset < 7 && allowedWeekdays.has(probe.weekday)) {
          // Only jump to the next allowed day within the same ISO week
          if (probe.weekNumber === currentLocal.weekNumber && probe.weekYear === currentLocal.weekYear) {
            return buildAnchoredLocalDateTime(
              probe.year,
              probe.month,
              probe.day,
              anchorHour,
              anchorMinute,
              zone
            ).toJSDate();
          }
        }
      }
      // Advance to the start of the week + interval weeks, then pick the first allowed weekday
      const weekStart = currentLocal.startOf('week').plus({ weeks: parsed.interval });
      for (let offset = 0; offset < 7; offset += 1) {
        const probe = weekStart.plus({ days: offset });
        if (allowedWeekdays.has(probe.weekday)) {
          return buildAnchoredLocalDateTime(
            probe.year,
            probe.month,
            probe.day,
            anchorHour,
            anchorMinute,
            zone
          ).toJSDate();
        }
      }
    }

    const targetDate = currentLocal.plus({ weeks: parsed.interval });
    return buildAnchoredLocalDateTime(
      targetDate.year,
      targetDate.month,
      targetDate.day,
      anchorHour,
      anchorMinute,
      zone
    ).toJSDate();
  }

  if (parsed.freq === 'MONTHLY') {
    const effectiveAnchorDay = parsed.byMonthDay ?? anchorDay;
    const targetMonthBase = DateTime.fromObject(
      { year: currentLocal.year, month: currentLocal.month, day: 1 },
      { zone }
    ).plus({ months: parsed.interval });
    const clampedDay = Math.min(effectiveAnchorDay, targetMonthBase.daysInMonth ?? 28);
    return buildAnchoredLocalDateTime(
      targetMonthBase.year,
      targetMonthBase.month,
      clampedDay,
      anchorHour,
      anchorMinute,
      zone
    ).toJSDate();
  }

  // YEARLY
  const effectiveAnchorDay = parsed.byMonthDay ?? anchorDay;
  const targetMonthBase = DateTime.fromObject(
    { year: currentLocal.year + parsed.interval, month: currentLocal.month, day: 1 },
    { zone }
  );
  const clampedDay = Math.min(effectiveAnchorDay, targetMonthBase.daysInMonth ?? 28);
  return buildAnchoredLocalDateTime(
    targetMonthBase.year,
    targetMonthBase.month,
    clampedDay,
    anchorHour,
    anchorMinute,
    zone
  ).toJSDate();
}

/**
 * Computes the next future occurrence strictly > `now`, collecting every skipped slot in
 * `misfiredOccurrences` and respecting `COUNT` / `UNTIL` termination (`FR-REC-04`, `T-M5-01`).
 */
export function computeNextOrFastForward(input: FastForwardInput): FastForwardResult {
  const parsed = parseRecurrenceRule(input.rule);
  const now = input.now ?? new Date();
  const nowMs = now.getTime();

  const maxOccurrences = input.maxOccurrences ?? parsed.count ?? null;
  const untilAt = input.recurrenceUntilAt ?? parsed.until ?? null;
  const untilMs = untilAt ? untilAt.getTime() : null;

  const misfiredOccurrences: Date[] = [];
  let cursor = input.currentScheduledAt;
  let occIndex = input.currentOccurrenceIndex;

  for (let step = 0; step < MAX_FAST_FORWARD_STEPS; step += 1) {
    // Check COUNT exhaustion: occurrence_index is 0-based count of completed runs so far.
    // Wait: completing occurrence `occIndex` means `occIndex + 1` runs have occurred.
    // If maxOccurrences is defined and next index >= maxOccurrences, series is complete.
    const nextIndex = occIndex + 1;
    if (maxOccurrences !== null && nextIndex >= maxOccurrences) {
      return {
        nextScheduledAt: null,
        nextOccurrenceIndex: occIndex,
        misfiredOccurrences,
        seriesCompleted: true,
      };
    }

    const candidate = computeNextOccurrence(cursor, parsed.canonical, input.timeZone, {
      anchorDayOfMonth: input.anchorDayOfMonth,
      wallClockHour: input.wallClockHour,
      wallClockMinute: input.wallClockMinute,
    });

    if (untilMs !== null && candidate.getTime() > untilMs) {
      return {
        nextScheduledAt: null,
        nextOccurrenceIndex: occIndex,
        misfiredOccurrences,
        seriesCompleted: true,
      };
    }

    if (candidate.getTime() > nowMs) {
      return {
        nextScheduledAt: candidate,
        nextOccurrenceIndex: nextIndex,
        misfiredOccurrences,
        seriesCompleted: false,
      };
    }

    misfiredOccurrences.push(candidate);
    cursor = candidate;
    occIndex = nextIndex;
  }

  throw new Error(
    `Recurrence fast-forward exceeded MAX_FAST_FORWARD_STEPS (${MAX_FAST_FORWARD_STEPS}) for rule "${input.rule}"`
  );
}

/**
 * Convenience helper for reboot fast-forward tests and diagnostics (`FR-REC-04`).
 */
export function fastForwardOverdue(
  lastScheduledUtc: string,
  nowUtc: string,
  rule: string,
  timeZone = 'UTC'
): { misfiredCount: number; nextUtc: string | null; misfiredOccurrences: Date[]; seriesCompleted: boolean } {
  const startDate = new Date(lastScheduledUtc);
  const nowDate = new Date(nowUtc);
  const anchor = extractWallClockAnchor(startDate, timeZone);

  const result = computeNextOrFastForward({
    currentScheduledAt: startDate,
    rule,
    timeZone,
    anchorDayOfMonth: anchor.anchorDayOfMonth,
    wallClockHour: anchor.wallClockHour,
    wallClockMinute: anchor.wallClockMinute,
    currentOccurrenceIndex: 0,
    now: nowDate,
  });

  return {
    misfiredCount: result.misfiredOccurrences.length,
    nextUtc: result.nextScheduledAt
      ? result.nextScheduledAt.toISOString().replace('.000Z', 'Z')
      : null,
    misfiredOccurrences: result.misfiredOccurrences,
    seriesCompleted: result.seriesCompleted,
  };
}

export class TemporalEngine {
  /**
   * Computes the next run time taking into account IANA timezone and DST transitions (`FR-REC-02`, `FR-REC-03`).
   */
  public static computeNextOccurrence(
    lastScheduled: Date,
    cronOrRule: string,
    timeZone = 'UTC',
    options?: ComputeNextOccurrenceOptions
  ): Date {
    return computeNextOccurrence(lastScheduled, cronOrRule, timeZone, options);
  }

  public static computeNextOrFastForward(input: FastForwardInput): FastForwardResult {
    return computeNextOrFastForward(input);
  }

  public static extractWallClockAnchor(scheduledAt: Date, timeZone = 'UTC'): WallClockAnchor {
    return extractWallClockAnchor(scheduledAt, timeZone);
  }

  public static parseRecurrenceRule(rawRule: string): ParsedRecurrenceRule {
    return parseRecurrenceRule(rawRule);
  }

  public static isValidRecurrenceRule(rawRule: string): boolean {
    return isValidRecurrenceRule(rawRule);
  }

  public static isDueWithinWindow(scheduledFor: Date, windowSeconds = 60): boolean {
    const now = Date.now();
    const diff = scheduledFor.getTime() - now;
    return diff <= windowSeconds * 1000 && diff >= -windowSeconds * 1000;
  }
}
