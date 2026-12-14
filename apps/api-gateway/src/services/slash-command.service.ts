import {
  canonicalizeE164,
  computeContentSha256,
  type AppDekKeyRing,
  type KmsEnvelopeService,
} from '@chronosend/crypto';
import {
  cancelScheduleForUser,
  findScheduleByIdForUser,
  listSchedulesForUser,
  setScheduleAutoFallbackForUser,
  updateScheduleMessageContent,
  updateScheduleTimeForUser,
  updateUserTimezone,
  upsertConversationState,
  type ScheduleListFilter,
  type UserRow,
} from '@chronosend/database';
import {
  buildWaMeLink,
  formatMaskedPhone,
  type WhatsAppCloudApiAdapter,
} from '@chronosend/adapter-whatsapp-cloud-api';
import { extractWallClockAnchor } from '@chronosend/temporal';
import {
  checkSenderQuotasAndSpam,
  validatePlainTextAndMedia,
} from './anti-abuse.service.js';
import {
  finalizeScheduleCreation,
  type DbPool,
} from './schedule-creation.service.js';
import type { FetchLike } from './nlu-client.service.js';

export interface SlashCommandDeps {
  pool: DbPool;
  adapter: WhatsAppCloudApiAdapter;
  appDek: AppDekKeyRing;
  kmsEnvelope: KmsEnvelopeService;
  nluEndpointUrl: string;
  wabaPhoneE164: string;
  blindIndexPepper?: string;
  fetchImpl?: FetchLike;
  onScheduleCreated?: (mode: string) => void;
  enablePhase2Recurrence?: boolean;
}

export type ParsedSlashCommand =
  | { command: 'list'; filter: ScheduleListFilter; page: number }
  | {
      command: 'schedule';
      repeatRule?: string;
      target: string;
      timeRaw: string;
      message: string;
    }
  | {
      command: 'edit';
      jobId: string;
      field: 'message' | 'time' | 'fallback';
      value: string;
    }
  | { command: 'cancel'; jobId: string }
  | { command: 'timezone'; timeZone: string }
  | { command: 'help' }
  | { command: 'invalid'; usage: string }
  | { command: 'unknown'; rawCommand: string };

const CANONICAL_REPEAT_SHORTHANDS = new Set([
  'daily',
  'weekly',
  'monthly',
  'weekdays',
  'yearly',
]);

const PAGE_SIZE = 5;

export function isValidIanaTimeZone(zone: string): boolean {
  const trimmed = zone.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (trimmed !== 'UTC' && !trimmed.includes('/')) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function isValidRepeatRule(rule: string): boolean {
  const trimmed = rule.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (CANONICAL_REPEAT_SHORTHANDS.has(trimmed.toLowerCase())) {
    return true;
  }
  const normalized = trimmed.toUpperCase().startsWith('RRULE:')
    ? trimmed.slice(6).toUpperCase()
    : trimmed.toUpperCase();
  return /^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;[A-Z0-9=,_+-]{1,40}){0,5}$/.test(
    normalized,
  );
}

function getTimeZoneOffsetMs(date: Date, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = dtf.formatToParts(date);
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

function wallClockToUtcDate(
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

/**
 * Parses slash-command timestamps in ISO-8601, wall-clock `YYYY-MM-DD HH:MM`,
 * `tomorrow HH:MM`, or relative `in <N><m|h|d>` formats. Returns null if invalid
 * or not strictly in the future.
 */
export function parseScheduleDateTime(
  raw: string,
  timeZone: string,
  now = new Date(),
): Date | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;

  // 1. Relative: `in 30m`, `in 2h`, `in 1d`
  const relMatch = /^in\s+(\d{1,4})(m|min|mins|h|hr|hrs|d|day|days)$/i.exec(
    trimmed,
  );
  if (relMatch) {
    const qty = Number.parseInt(relMatch[1]!, 10);
    const unit = relMatch[2]!.toLowerCase();
    if (qty <= 0) return null;
    const multiplierMs = unit.startsWith('d')
      ? 86_400_000
      : unit.startsWith('h')
        ? 3_600_000
        : 60_000;
    return new Date(now.getTime() + qty * multiplierMs);
  }

  // 2. `tomorrow HH:MM` in user's IANA timezone
  const tomorrowMatch = /^tomorrow\s+(\d{1,2}):(\d{2})$/i.exec(trimmed);
  if (tomorrowMatch) {
    const tz = isValidIanaTimeZone(timeZone) ? timeZone : 'UTC';
    const nextDay = new Date(now.getTime() + 86_400_000);
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(nextDay);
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
    const dt = wallClockToUtcDate(
      year,
      month,
      day,
      Number.parseInt(tomorrowMatch[1]!, 10),
      Number.parseInt(tomorrowMatch[2]!, 10),
      tz,
    );
    return dt && dt.getTime() > now.getTime() ? dt : null;
  }

  // 3. Explicit ISO-8601 with Z or numeric offset
  if (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})$/.test(
      trimmed,
    )
  ) {
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > now.getTime()) {
      return parsed;
    }
    return null;
  }

  // 4. Local wall-clock `YYYY-MM-DD HH:MM` or `YYYY-MM-DDTHH:MM`
  const localMatch = /^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})$/.exec(
    trimmed,
  );
  if (localMatch) {
    const dt = wallClockToUtcDate(
      Number.parseInt(localMatch[1]!, 10),
      Number.parseInt(localMatch[2]!, 10),
      Number.parseInt(localMatch[3]!, 10),
      Number.parseInt(localMatch[4]!, 10),
      Number.parseInt(localMatch[5]!, 10),
      timeZone,
    );
    return dt && dt.getTime() > now.getTime() ? dt : null;
  }

  return null;
}

export function parseSlashCommand(rawText: string): ParsedSlashCommand {
  const trimmed = rawText.trim();
  const spaceIdx = trimmed.indexOf(' ');
  const cmdToken = (
    spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
  ).toLowerCase();
  const rest = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

  if (cmdToken === '/help') {
    return { command: 'help' };
  }

  if (cmdToken === '/list') {
    const parts = rest ? rest.split(/\s+/) : [];
    let filter: ScheduleListFilter = 'pending';
    let page = 1;

    for (const part of parts) {
      const lower = part.toLowerCase();
      if (lower === 'pending' || lower === 'sent' || lower === 'all') {
        filter = lower;
      } else if (/^\d{1,4}$/.test(part)) {
        page = Math.max(1, Number.parseInt(part, 10));
      } else {
        return {
          command: 'invalid',
          usage: 'Usage: /list [pending|sent|all] [page]',
        };
      }
    }
    return { command: 'list', filter, page };
  }

  if (cmdToken === '/timezone') {
    if (!rest || rest.includes(' ')) {
      return {
        command: 'invalid',
        usage: 'Usage: /timezone <IANA_zone> (e.g. /timezone Asia/Kolkata)',
      };
    }
    return { command: 'timezone', timeZone: rest };
  }

  if (cmdToken === '/cancel') {
    if (!rest || rest.includes(' ')) {
      return {
        command: 'invalid',
        usage: 'Usage: /cancel <job_uid>',
      };
    }
    return { command: 'cancel', jobId: rest };
  }

  if (cmdToken === '/edit') {
    const firstSpace = rest.indexOf(' ');
    if (firstSpace === -1) {
      return {
        command: 'invalid',
        usage: 'Usage: /edit <job_uid> <message|time|fallback> <new_value>',
      };
    }
    const jobId = rest.slice(0, firstSpace).trim();
    const afterJob = rest.slice(firstSpace + 1).trim();
    const secondSpace = afterJob.indexOf(' ');
    if (secondSpace === -1) {
      return {
        command: 'invalid',
        usage: 'Usage: /edit <job_uid> <message|time|fallback> <new_value>',
      };
    }
    const fieldRaw = afterJob.slice(0, secondSpace).trim().toLowerCase();
    const value = afterJob.slice(secondSpace + 1).trim();
    if (
      !jobId ||
      !value ||
      (fieldRaw !== 'message' && fieldRaw !== 'time' && fieldRaw !== 'fallback')
    ) {
      return {
        command: 'invalid',
        usage: 'Usage: /edit <job_uid> <message|time|fallback> <new_value>',
      };
    }
    return {
      command: 'edit',
      jobId,
      field: fieldRaw,
      value,
    };
  }

  if (cmdToken === '/schedule') {
    const pipeIdx = rest.indexOf('|');
    if (pipeIdx === -1) {
      return {
        command: 'invalid',
        usage:
          'Usage: /schedule [--repeat <rule>] <target> <time> | <message>',
      };
    }
    let header = rest.slice(0, pipeIdx).trim();
    const message = rest.slice(pipeIdx + 1).trim();
    if (!header || !message) {
      return {
        command: 'invalid',
        usage:
          'Usage: /schedule [--repeat <rule>] <target> <time> | <message>',
      };
    }

    let repeatRule: string | undefined;
    if (header.toLowerCase().startsWith('--repeat ')) {
      const afterFlag = header.slice('--repeat '.length).trim();
      const ruleEnd = afterFlag.indexOf(' ');
      if (ruleEnd === -1) {
        return {
          command: 'invalid',
          usage:
            'Usage: /schedule [--repeat <rule>] <target> <time> | <message>',
        };
      }
      repeatRule = afterFlag.slice(0, ruleEnd).trim();
      header = afterFlag.slice(ruleEnd + 1).trim();
    }

    const targetEnd = header.indexOf(' ');
    if (targetEnd === -1) {
      return {
        command: 'invalid',
        usage:
          'Usage: /schedule [--repeat <rule>] <target> <time> | <message>',
      };
    }
    const target = header.slice(0, targetEnd).trim();
    const timeRaw = header.slice(targetEnd + 1).trim();
    if (!target || !timeRaw) {
      return {
        command: 'invalid',
        usage:
          'Usage: /schedule [--repeat <rule>] <target> <time> | <message>',
      };
    }

    return {
      command: 'schedule',
      repeatRule,
      target,
      timeRaw,
      message,
    };
  }

  return { command: 'unknown', rawCommand: cmdToken };
}

function formatForUserTz(date: Date | string, timeZone: string): string {
  const d = date instanceof Date ? date : new Date(date);
  const tz = isValidIanaTimeZone(timeZone) ? timeZone : 'UTC';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(d);
}

function safeDecryptProfile(
  appDek: AppDekKeyRing,
  enc: Buffer | string | null | undefined,
): string {
  if (!enc) return 'Recipient';
  const buf = Buffer.isBuffer(enc) ? enc : Buffer.from(enc, 'base64');
  return appDek.decryptProfileField(buf).plaintext;
}

export async function handlePhase2SlashCommand(
  deps: SlashCommandDeps,
  input: {
    user: UserRow;
    senderE164: string;
    phoneBlindIdx: string;
    rawText: string;
  },
): Promise<void> {
  const parsed = parseSlashCommand(input.rawText);

  if (parsed.command === 'help') {
    await deps.adapter.sendText(
      input.senderE164,
      [
        'Slash Commands (Phase 2):',
        '/list [pending|sent|all] [page]',
        '/schedule [--repeat daily|weekly|monthly] <+E164|Name> <time> | <msg>',
        '/edit <job_id> <message|time|fallback> <value>',
        '/cancel <job_id>',
        '/timezone <IANA_zone>',
      ].join('\n'),
    );
    return;
  }

  if (parsed.command === 'invalid') {
    await deps.adapter.sendText(input.senderE164, parsed.usage);
    return;
  }

  if (parsed.command === 'unknown') {
    await deps.adapter.sendText(
      input.senderE164,
      `Unknown command "${parsed.rawCommand}". Send /help to view supported commands.`,
    );
    return;
  }

  // FR-CLI-06: /timezone <IANA_zone>
  if (parsed.command === 'timezone') {
    if (!isValidIanaTimeZone(parsed.timeZone)) {
      await deps.adapter.sendText(
        input.senderE164,
        `Invalid IANA timezone "${parsed.timeZone}". Examples: Asia/Kolkata, America/New_York, Europe/London, UTC.`,
      );
      return;
    }

    await updateUserTimezone(deps.pool, input.phoneBlindIdx, parsed.timeZone);
    await deps.adapter.sendText(
      input.senderE164,
      `Your timezone has been updated to ${parsed.timeZone}.`,
    );
    return;
  }

  // FR-CLI-03: /list [pending|sent|all] [page]
  if (parsed.command === 'list') {
    const offset = (parsed.page - 1) * PAGE_SIZE;
    const { rows, total } = await listSchedulesForUser(
      deps.pool,
      input.user.id,
      {
        filter: parsed.filter,
        limit: PAGE_SIZE,
        offset,
      },
    );

    if (total === 0 || rows.length === 0) {
      await deps.adapter.sendText(
        input.senderE164,
        `No ${parsed.filter} schedules found (page ${parsed.page}).`,
      );
      return;
    }

    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const lines: string[] = [
      `Schedules (${parsed.filter}, page ${parsed.page}/${totalPages}, total ${total}):`,
    ];

    for (const row of rows) {
      const name = safeDecryptProfile(deps.appDek, row.recipient_name_encrypted);
      const phone = safeDecryptProfile(
        deps.appDek,
        row.recipient_phone_encrypted,
      );
      const when = formatForUserTz(row.scheduled_at, input.user.timezone);
      const shortId = row.id.slice(0, 8);
      const entry = `• ${shortId} | ${name} (${formatMaskedPhone(phone)}) | ${when} | ${row.status}`;
      if (lines.join('\n').length + entry.length + 1 <= 495) {
        lines.push(entry);
      }
    }

    await deps.adapter.sendText(input.senderE164, lines.join('\n'));
    return;
  }

  // FR-CLI-05: /cancel <job_uid>
  if (parsed.command === 'cancel') {
    const cancelled = await cancelScheduleForUser(
      deps.pool,
      parsed.jobId,
      input.user.id,
      'SLASH_CANCEL',
    );
    if (cancelled) {
      await deps.adapter.sendText(
        input.senderE164,
        `Schedule ${parsed.jobId} has been cancelled.`,
      );
    } else {
      await deps.adapter.sendText(
        input.senderE164,
        `Could not cancel schedule ${parsed.jobId}. Verify the ID and ensure it is still pending.`,
      );
    }
    return;
  }

  // FR-CLI-05: /edit <job_uid> <message|time|fallback> <new_val>
  if (parsed.command === 'edit') {
    if (parsed.field === 'message') {
      const check = validatePlainTextAndMedia('text', parsed.value);
      if (!check.allowed) {
        await deps.adapter.sendText(
          input.senderE164,
          check.errorMessage ?? 'Message must be plain text up to 500 characters.',
        );
        return;
      }

      const existing = await findScheduleByIdForUser(
        deps.pool,
        parsed.jobId,
        input.user.id,
      );
      if (!existing) {
        await deps.adapter.sendText(
          input.senderE164,
          `Schedule ${parsed.jobId} not found or not editable.`,
        );
        return;
      }

      const recipientE164 = safeDecryptProfile(
        deps.appDek,
        existing.recipient_phone_encrypted,
      );
      const sealed = await deps.kmsEnvelope.encryptMessage(parsed.value);
      const waMeLink = buildWaMeLink(recipientE164, parsed.value);
      const updated = await updateScheduleMessageContent(
        deps.pool,
        parsed.jobId,
        input.user.id,
        {
          messageContentEncrypted: sealed.messageContentEncrypted,
          dekEncrypted: sealed.dekEncrypted,
          kmsKeyId: sealed.kmsKeyId,
          contentSha256: computeContentSha256(parsed.value),
          waMeLink,
        },
      );
      await deps.adapter.sendText(
        input.senderE164,
        updated
          ? `Schedule ${parsed.jobId} message updated.`
          : `Schedule ${parsed.jobId} is already dispatching or completed and cannot be edited.`,
      );
      return;
    }

    if (parsed.field === 'time') {
      const nextDate = parseScheduleDateTime(parsed.value, input.user.timezone);
      if (!nextDate) {
        await deps.adapter.sendText(
          input.senderE164,
          'Invalid future time. Use ISO-8601, "YYYY-MM-DD HH:MM", "tomorrow HH:MM", or "in 30m".',
        );
        return;
      }

      const anchor = extractWallClockAnchor(nextDate, input.user.timezone);
      const updated = await updateScheduleTimeForUser(
        deps.pool,
        parsed.jobId,
        input.user.id,
        nextDate,
      );
      const isRecurring = Boolean(updated?.recurrence_rule);
      await deps.adapter.sendText(
        input.senderE164,
        updated
          ? `Schedule ${parsed.jobId} rescheduled to ${formatForUserTz(nextDate, input.user.timezone)} (${input.user.timezone}).${
              isRecurring
                ? ` Wall-clock anchor re-anchored to day ${anchor.anchorDayOfMonth}, ${String(anchor.wallClockHour).padStart(2, '0')}:${String(anchor.wallClockMinute).padStart(2, '0')}.`
                : ''
            }`
          : `Could not reschedule ${parsed.jobId}. Ensure it belongs to you and is not already dispatching.`,
      );
      return;
    }

    // field === 'fallback'
    const lowerVal = parsed.value.toLowerCase();
    if (
      lowerVal !== 'on' &&
      lowerVal !== 'off' &&
      lowerVal !== 'true' &&
      lowerVal !== 'false'
    ) {
      await deps.adapter.sendText(
        input.senderE164,
        'Usage: /edit <job_uid> fallback <on|off>',
      );
      return;
    }
    const enableFallback = lowerVal === 'on' || lowerVal === 'true';
    const updated = await setScheduleAutoFallbackForUser(
      deps.pool,
      parsed.jobId,
      input.user.id,
      enableFallback,
    );
    await deps.adapter.sendText(
      input.senderE164,
      updated
        ? `Auto-Fallback turned ${enableFallback ? 'ON' : 'OFF'} for schedule ${parsed.jobId}.`
        : enableFallback
          ? `Unable to enable Auto-Fallback for ${parsed.jobId}. Recipient must be opted in.`
          : `Schedule ${parsed.jobId} not found or already completed.`,
    );
    return;
  }

  // FR-CLI-04: /schedule [--repeat <rule>] <target> <time> | <message>
  if (parsed.command === 'schedule') {
    if (parsed.repeatRule && !isValidRepeatRule(parsed.repeatRule)) {
      await deps.adapter.sendText(
        input.senderE164,
        `Invalid repeat rule "${parsed.repeatRule}". Use daily, weekly, monthly, weekdays, yearly, or FREQ=...`,
      );
      return;
    }

    const mediaCheck = validatePlainTextAndMedia('text', parsed.message);
    if (!mediaCheck.allowed) {
      await deps.adapter.sendText(
        input.senderE164,
        mediaCheck.errorMessage ?? 'Message must be plain text up to 500 characters.',
      );
      return;
    }

    const scheduledAt = parseScheduleDateTime(
      parsed.timeRaw,
      input.user.timezone,
    );
    if (!scheduledAt) {
      await deps.adapter.sendText(
        input.senderE164,
        'Invalid future time. Use ISO-8601, "YYYY-MM-DD HH:MM", "tomorrow HH:MM", or "in 30m".',
      );
      return;
    }

    const contentSha256 = computeContentSha256(parsed.message);
    const quotaCheck = await checkSenderQuotasAndSpam(deps.pool, {
      userId: input.user.id,
      monthlyScheduledCount: input.user.monthly_scheduled_count ?? 0,
      contentSha256,
    });
    if (!quotaCheck.allowed) {
      await deps.adapter.sendText(
        input.senderE164,
        quotaCheck.errorMessage ?? 'Quota or spam limit reached.',
      );
      return;
    }

    const isDirectPhone = /^\+?[1-9]\d{6,14}$/.test(parsed.target);
    if (!isDirectPhone) {
      const draftPayload = JSON.stringify({
        rawText: input.rawText,
        recipientName: parsed.target,
        scheduledAtIso: scheduledAt.toISOString(),
        messageBody: parsed.message,
        repeatRule: parsed.repeatRule,
      });
      await upsertConversationState(deps.pool, {
        senderPhoneHash: input.phoneBlindIdx,
        stateStep: 'AWAITING_RECIPIENT_E164',
        draftPayloadEncrypted: deps.appDek.encryptProfileField(draftPayload),
        ttlMinutes: 15,
      });
      await deps.adapter.sendText(
        input.senderE164,
        `Please reply with the E.164 phone number or contact card for "${parsed.target}".`,
      );
      return;
    }

    const recipientE164 = canonicalizeE164(
      parsed.target.startsWith('+') ? parsed.target : `+${parsed.target}`,
    );
    const shouldPersistRepeat =
      Boolean(parsed.repeatRule) && Boolean(deps.enablePhase2Recurrence);
    const created = await finalizeScheduleCreation(deps, {
      sender: input.user,
      senderE164: input.senderE164,
      recipientE164,
      recipientName: formatMaskedPhone(recipientE164),
      scheduledAt,
      messageBody: parsed.message,
      ...(shouldPersistRepeat ? { repeatRule: parsed.repeatRule } : {}),
    });

    if (parsed.repeatRule) {
      if (deps.enablePhase2Recurrence) {
        await deps.adapter.sendText(
          input.senderE164,
          `Recurrence rule "${parsed.repeatRule}" recorded for schedule ${created.scheduleId} (timezone: ${input.user.timezone}).`,
        );
      } else {
        await deps.adapter.sendText(
          input.senderE164,
          `Recurrence rule "${parsed.repeatRule}" was not saved because recurring schedules are currently disabled pending M5 activation. One-time schedule ${created.scheduleId} created (timezone: ${input.user.timezone}).`,
        );
      }
    }
  }
}
