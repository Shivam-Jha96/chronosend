import { isValidIanaTimeZone } from './timezone-utils.js';

export { isValidIanaTimeZone } from './timezone-utils.js';

export interface ParsedDateTimeResult {
  date: Date | null;
  matchedText?: string;
  isPast?: boolean;
  isAmbiguous?: boolean;
  ambiguityReason?: string;
}

const TZ_ABBREVIATION_MAP: Record<string, string> = {
  UTC: 'UTC',
  GMT: 'UTC',
  IST: 'Asia/Kolkata',
  GST: 'Asia/Dubai',
  EST: 'America/New_York',
  EDT: 'America/New_York',
  CST: 'America/Chicago',
  CDT: 'America/Chicago',
  MST: 'America/Denver',
  MDT: 'America/Denver',
  PST: 'America/Los_Angeles',
  PDT: 'America/Los_Angeles',
  BST: 'Europe/London',
};

const WEEKDAY_INDEX: Record<string, number> = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  tues: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
};

const PERIOD_DEFAULT_HOUR: Record<string, number> = {
  morning: 9,
  afternoon: 14,
  evening: 18,
  tonight: 21,
  night: 21,
};

const OFFSET_DTF_CACHE = new Map<string, Intl.DateTimeFormat>();
const LOCAL_PARTS_DTF_CACHE = new Map<string, Intl.DateTimeFormat>();

function getOffsetFormatter(timeZone: string): Intl.DateTimeFormat {
  let dtf = OFFSET_DTF_CACHE.get(timeZone);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    if (OFFSET_DTF_CACHE.size < 128) {
      OFFSET_DTF_CACHE.set(timeZone, dtf);
    }
  }
  return dtf;
}

function getLocalPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let dtf = LOCAL_PARTS_DTF_CACHE.get(timeZone);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
    });
    if (LOCAL_PARTS_DTF_CACHE.size < 128) {
      LOCAL_PARTS_DTF_CACHE.set(timeZone, dtf);
    }
  }
  return dtf;
}

function getTimeZoneOffsetMs(date: Date, timeZone: string): number {
  const parts = getOffsetFormatter(timeZone).formatToParts(date);
  const map: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = Number.parseInt(p.value, 10);
    }
  }
  const asUtc = Date.UTC(
    map.year ?? 1970,
    (map.month ?? 1) - 1,
    map.day ?? 1,
    map.hour ?? 0,
    map.minute ?? 0,
    map.second ?? 0,
  );
  return asUtc - date.getTime();
}

export function wallClockToUtcDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date | null {
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    return null;
  }
  const tz = isValidIanaTimeZone(timeZone) ? timeZone : 'UTC';
  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offset1 = getTimeZoneOffsetMs(new Date(guessUtc), tz);
  const adjusted1 = guessUtc - offset1;
  const offset2 = getTimeZoneOffsetMs(new Date(adjusted1), tz);
  return new Date(guessUtc - offset2);
}

function getLocalDateParts(
  date: Date,
  timeZone: string,
): { year: number; month: number; day: number; weekday: number } {
  const tz = isValidIanaTimeZone(timeZone) ? timeZone : 'UTC';
  const parts = getLocalPartsFormatter(tz).formatToParts(date);
  const year = Number.parseInt(
    parts.find((p) => p.type === 'year')?.value ?? '1970',
    10,
  );
  const month = Number.parseInt(
    parts.find((p) => p.type === 'month')?.value ?? '1',
    10,
  );
  const day = Number.parseInt(
    parts.find((p) => p.type === 'day')?.value ?? '1',
    10,
  );
  const wdRaw = (
    parts.find((p) => p.type === 'weekday')?.value ?? 'sun'
  ).toLowerCase();
  const weekday = WEEKDAY_INDEX[wdRaw] ?? 0;
  return { year, month, day, weekday };
}

function addLocalDays(
  base: { year: number; month: number; day: number },
  daysToAdd: number,
): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(base.year, base.month - 1, base.day + daysToAdd));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

function resolveClockParts(
  hourRaw: number,
  minuteRaw: number,
  meridiem?: string,
): { hour: number; minute: number; isAmbiguous: boolean } | null {
  if (minuteRaw < 0 || minuteRaw > 59) return null;
  if (meridiem) {
    const m = meridiem.toLowerCase();
    if (hourRaw < 1 || hourRaw > 12) return null;
    let h = hourRaw % 12;
    if (m === 'pm') h += 12;
    return { hour: h, minute: minuteRaw, isAmbiguous: false };
  }
  if (hourRaw < 0 || hourRaw > 23) return null;
  // 24-hour style like 16:30 or 08:15 is unambiguous; bare single hour like "at 7" is ambiguous
  return { hour: hourRaw, minute: minuteRaw, isAmbiguous: false };
}

function resolveZoneFromToken(
  tzToken: string | undefined,
  fallbackZone: string,
): string {
  if (tzToken) {
    const mapped = TZ_ABBREVIATION_MAP[tzToken.toUpperCase()];
    if (mapped) return mapped;
  }
  return isValidIanaTimeZone(fallbackZone) ? fallbackZone : 'UTC';
}

/**
 * Linear-time whitespace normalizer: trims ends and collapses any consecutive
 * whitespace run into a single ASCII space (' '). Allows downstream regexes to
 * use single literal spaces instead of `\s+`/`\s*`, guaranteeing O(N) matching.
 */
export function collapseWhitespace(input: string): string {
  let out = '';
  let inSpace = true;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    const isWs =
      code === 32 ||
      code === 9 ||
      code === 10 ||
      code === 13 ||
      code === 12 ||
      code === 11 ||
      code === 160;
    if (isWs) {
      if (!inSpace) {
        out += ' ';
        inSpace = true;
      }
    } else {
      out += input[i]!;
      inSpace = false;
    }
  }
  return out.endsWith(' ') ? out.slice(0, -1) : out;
}

/**
 * Deterministic English-only date & time expression parser (zero AI/LLM, linear-time regexes).
 * Extracts a single scheduled Date in the user's IANA timezone, flagging past dates and
 * ambiguous expressions (e.g. bare "at 7" or "next Tuesday evening") for user confirmation.
 */
export function parseEnglishDateTimeExpression(
  text: string,
  userTimeZone: string,
  now = new Date(),
): ParsedDateTimeResult {
  const tz = isValidIanaTimeZone(userTimeZone) ? userTimeZone : 'UTC';
  const normalized = collapseWhitespace(text);
  if (!normalized) return { date: null };

  // 0. Explicit past-day guard ("yesterday")
  const pastWord = /\byesterday\b/i.exec(normalized);
  if (pastWord) {
    return { date: null, matchedText: pastWord[0], isPast: true };
  }

  // 1. Relative English offset: "in 5 minutes", "in 2 hours", "in 30m", "in 1 day"
  const relMatch =
    /\bin (\d{1,4}) ?(minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i.exec(
      normalized,
    );
  if (relMatch) {
    const qty = Number.parseInt(relMatch[1]!, 10);
    const unit = relMatch[2]!.toLowerCase();
    if (qty > 0) {
      const multiplierMs = unit.startsWith('d')
        ? 86_400_000
        : unit.startsWith('h')
          ? 3_600_000
          : 60_000;
      return {
        date: new Date(now.getTime() + qty * multiplierMs),
        matchedText: relMatch[0],
        isAmbiguous: false,
      };
    }
  }

  // 2. Explicit ISO-8601 with Z or numeric offset
  const isoOffsetMatch =
    /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d{1,3})?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(
      normalized,
    );
  if (isoOffsetMatch) {
    const parsed = new Date(isoOffsetMatch[1]!);
    if (!Number.isNaN(parsed.getTime())) {
      if (parsed.getTime() <= now.getTime()) {
        return { date: null, matchedText: isoOffsetMatch[0], isPast: true };
      }
      return {
        date: parsed,
        matchedText: isoOffsetMatch[0],
        isAmbiguous: false,
      };
    }
  }

  // 3. Explicit YYYY-MM-DD with time: "on 2026-12-01 at 16:30", "2026-12-25 00:01 IST"
  const explicitDateMatch =
    /\b(?:on )?(\d{4})-(\d{2})-(\d{2})(?:[T ](?:at )?(\d{1,2})(?::(\d{2}))? ?(am|pm)?)?(?: (UTC|GMT|IST|GST|EST|EDT|CST|CDT|MST|MDT|PST|PDT|BST))?\b/i.exec(
      normalized,
    );
  if (explicitDateMatch) {
    const year = Number.parseInt(explicitDateMatch[1]!, 10);
    const month = Number.parseInt(explicitDateMatch[2]!, 10);
    const day = Number.parseInt(explicitDateMatch[3]!, 10);
    const hasHour = explicitDateMatch[4] !== undefined;
    const hourRaw = hasHour ? Number.parseInt(explicitDateMatch[4]!, 10) : 9;
    const minRaw = explicitDateMatch[5]
      ? Number.parseInt(explicitDateMatch[5], 10)
      : 0;
    const meridiem = explicitDateMatch[6];
    const resolvedTz = resolveZoneFromToken(explicitDateMatch[7], tz);
    const clock = resolveClockParts(hourRaw, minRaw, meridiem);
    if (clock) {
      const dt = wallClockToUtcDate(
        year,
        month,
        day,
        clock.hour,
        clock.minute,
        resolvedTz,
      );
      if (dt) {
        if (dt.getTime() <= now.getTime()) {
          return {
            date: null,
            matchedText: explicitDateMatch[0],
            isPast: true,
          };
        }
        return {
          date: dt,
          matchedText: explicitDateMatch[0],
          isAmbiguous: !hasHour,
          ambiguityReason: !hasHour
            ? 'No clock time specified; defaulted to 09:00'
            : undefined,
        };
      }
    }
  }

  // 4. Relative day ("today", "tomorrow", "day after tomorrow") + clock time (either order)
  const dayFirstMatch =
    /\b(day after tomorrow|tomorrow|today) (?:at )?(\d{1,2})(?::(\d{2}))? ?(am|pm)?(?: (UTC|GMT|IST|GST|EST|EDT|CST|CDT|MST|MDT|PST|PDT|BST))?\b/i.exec(
      normalized,
    );
  const timeFirstDayMatch = !dayFirstMatch
    ? /\b(?:at )?(\d{1,2})(?::(\d{2}))? ?(am|pm)?(?: (UTC|GMT|IST|GST|EST|EDT|CST|CDT|MST|MDT|PST|PDT|BST))? (day after tomorrow|tomorrow|today)\b/i.exec(
        normalized,
      )
    : null;

  if (dayFirstMatch || timeFirstDayMatch) {
    const dayWord = (
      dayFirstMatch ? dayFirstMatch[1]! : timeFirstDayMatch![5]!
    ).toLowerCase();
    const hourRaw = Number.parseInt(
      dayFirstMatch ? dayFirstMatch[2]! : timeFirstDayMatch![1]!,
      10,
    );
    const minStr = dayFirstMatch ? dayFirstMatch[3] : timeFirstDayMatch![2];
    const minRaw = minStr ? Number.parseInt(minStr, 10) : 0;
    const meridiem = dayFirstMatch ? dayFirstMatch[4] : timeFirstDayMatch![3];
    const tzTok = dayFirstMatch ? dayFirstMatch[5] : timeFirstDayMatch![4];
    const matchedText = (dayFirstMatch ?? timeFirstDayMatch)![0];

    const hasColon = Boolean(minStr);
    const isAmbiguous = !meridiem && !hasColon && hourRaw <= 12;
    const clock = resolveClockParts(hourRaw, minRaw, meridiem);
    if (clock) {
      const resolvedTz = resolveZoneFromToken(tzTok, tz);
      const localToday = getLocalDateParts(now, resolvedTz);
      const dayOffset =
        dayWord === 'today' ? 0 : dayWord === 'tomorrow' ? 1 : 2;
      const targetDay = addLocalDays(localToday, dayOffset);
      const dt = wallClockToUtcDate(
        targetDay.year,
        targetDay.month,
        targetDay.day,
        clock.hour,
        clock.minute,
        resolvedTz,
      );
      if (dt) {
        if (dt.getTime() <= now.getTime()) {
          return { date: null, matchedText, isPast: true };
        }
        return {
          date: dt,
          matchedText,
          isAmbiguous,
          ambiguityReason: isAmbiguous
            ? 'Missing AM/PM meridiem'
            : undefined,
        };
      }
    }
  }

  // 5. Weekday + clock time OR period: "on Friday at 08:15 GMT", "Sunday 10:00 AM GST", "next Tuesday evening"
  const weekdayMatch =
    /\b(?:(on|next) )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b(?: (?:at )?(\d{1,2})(?::(\d{2}))? ?(am|pm)?| (morning|afternoon|evening|night))?(?: (UTC|GMT|IST|GST|EST|EDT|CST|CDT|MST|MDT|PST|PDT|BST))?\b/i.exec(
      normalized,
    );
  if (weekdayMatch) {
    const qualifier = weekdayMatch[1]?.toLowerCase();
    const targetWd = WEEKDAY_INDEX[weekdayMatch[2]!.toLowerCase()]!;
    const hourStr = weekdayMatch[3];
    const minStr = weekdayMatch[4];
    const meridiem = weekdayMatch[5];
    const periodWord = weekdayMatch[6]?.toLowerCase();
    const tzTok = weekdayMatch[7];

    const resolvedTz = resolveZoneFromToken(tzTok, tz);
    const localToday = getLocalDateParts(now, resolvedTz);

    let deltaDays = (targetWd - localToday.weekday + 7) % 7;
    if (deltaDays === 0 || qualifier === 'next') {
      deltaDays = deltaDays === 0 ? 7 : deltaDays;
    }

    let hour = 9;
    let minute = 0;
    let isAmbiguous = false;
    let ambiguityReason: string | undefined;

    if (hourStr) {
      const hRaw = Number.parseInt(hourStr, 10);
      const mRaw = minStr ? Number.parseInt(minStr, 10) : 0;
      const clock = resolveClockParts(hRaw, mRaw, meridiem);
      if (!clock) return { date: null };
      hour = clock.hour;
      minute = clock.minute;
      if (!meridiem && !minStr && hRaw <= 12) {
        isAmbiguous = true;
        ambiguityReason = 'Missing AM/PM meridiem';
      }
    } else if (periodWord) {
      hour = PERIOD_DEFAULT_HOUR[periodWord] ?? 9;
      isAmbiguous = true;
      ambiguityReason = `Implied clock time from "${periodWord}"`;
    } else {
      isAmbiguous = true;
      ambiguityReason = 'No clock time specified; defaulted to 09:00';
    }

    const targetDay = addLocalDays(localToday, deltaDays);
    const dt = wallClockToUtcDate(
      targetDay.year,
      targetDay.month,
      targetDay.day,
      hour,
      minute,
      resolvedTz,
    );
    if (dt && dt.getTime() > now.getTime()) {
      return {
        date: dt,
        matchedText: weekdayMatch[0],
        isAmbiguous,
        ambiguityReason,
      };
    }
  }

  // 6. Relative day + period: "tomorrow morning", "today evening", "tonight"
  const dayPeriodMatch =
    /\b(?:(tomorrow|today) (morning|afternoon|evening|night)|(tonight))\b/i.exec(
      normalized,
    );
  if (dayPeriodMatch) {
    const dayWord = dayPeriodMatch[1]?.toLowerCase() ?? 'today';
    const periodWord = (
      dayPeriodMatch[2] ??
      dayPeriodMatch[3] ??
      'evening'
    ).toLowerCase();
    const localToday = getLocalDateParts(now, tz);
    const targetDay = addLocalDays(localToday, dayWord === 'tomorrow' ? 1 : 0);
    const hour = PERIOD_DEFAULT_HOUR[periodWord] ?? 18;
    const dt = wallClockToUtcDate(
      targetDay.year,
      targetDay.month,
      targetDay.day,
      hour,
      0,
      tz,
    );
    if (dt) {
      const resolved =
        dt.getTime() > now.getTime()
          ? dt
          : wallClockToUtcDate(
              addLocalDays(targetDay, 1).year,
              addLocalDays(targetDay, 1).month,
              addLocalDays(targetDay, 1).day,
              hour,
              0,
              tz,
            );
      return {
        date: resolved,
        matchedText: dayPeriodMatch[0],
        isAmbiguous: true,
        ambiguityReason: `Implied clock time from "${periodWord}"`,
      };
    }
  }

  // 7. Standalone "at <hour>[:<min>] [am|pm]" (e.g., "at 7", "at 15:00", "at 9:30 AM")
  const atTimeMatch =
    /\bat (\d{1,2})(?::(\d{2}))? ?(am|pm)?(?: (UTC|GMT|IST|GST|EST|EDT|CST|CDT|MST|MDT|PST|PDT|BST))?\b/i.exec(
      normalized,
    );
  if (atTimeMatch) {
    const hRaw = Number.parseInt(atTimeMatch[1]!, 10);
    const minStr = atTimeMatch[2];
    const mRaw = minStr ? Number.parseInt(minStr, 10) : 0;
    const meridiem = atTimeMatch[3];
    const tzTok = atTimeMatch[4];
    const clock = resolveClockParts(hRaw, mRaw, meridiem);
    if (clock) {
      const resolvedTz = resolveZoneFromToken(tzTok, tz);
      const localToday = getLocalDateParts(now, resolvedTz);
      const isAmbiguous = !meridiem && !minStr && hRaw <= 12;

      let candidate = wallClockToUtcDate(
        localToday.year,
        localToday.month,
        localToday.day,
        clock.hour,
        clock.minute,
        resolvedTz,
      );
      if (candidate && candidate.getTime() <= now.getTime()) {
        const nextDay = addLocalDays(localToday, 1);
        candidate = wallClockToUtcDate(
          nextDay.year,
          nextDay.month,
          nextDay.day,
          clock.hour,
          clock.minute,
          resolvedTz,
        );
      }
      return {
        date: candidate,
        matchedText: atTimeMatch[0],
        isAmbiguous,
        ambiguityReason: isAmbiguous ? 'Missing AM/PM meridiem' : undefined,
      };
    }
  }

  return { date: null };
}

/**
 * Convenience wrapper for slash commands (`/schedule`, `/edit <id> time ...`).
 * Returns strictly future Date or null.
 */
export function parseScheduleDateTime(
  raw: string,
  timeZone: string,
  now = new Date(),
): Date | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const res = parseEnglishDateTimeExpression(trimmed, timeZone, now);
  if (!res.date || res.isPast) return null;
  return res.date.getTime() > now.getTime() ? res.date : null;
}
