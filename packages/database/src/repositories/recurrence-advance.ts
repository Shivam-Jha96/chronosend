import { PoolClient } from 'pg';
import { ScheduledMessageStatus } from '@chronosend/types';
import { computeNextOrFastForward, extractWallClockAnchor } from '@chronosend/temporal';
import type { ScheduledMessageRow } from './schedules.repository.js';

const TEN_MINUTES_MS = 10 * 60 * 1000;
const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

export interface AdvanceOrFinalizeOptions {
  fromStatus: ScheduledMessageStatus | string;
  completionStatus: ScheduledMessageStatus | string;
  actor: string;
  reasonMeta: string;
  metaMessageId?: string | null;
  shredOnComplete?: boolean;
  /**
   * When true, skip emitting the STATE_TRANSITION completion event and emit MISFIRED
   * directly for the current occurrence (used for T+10m personal-only expiry and
   * transient max_retries exhaustion).
   */
  currentOccurrenceMisfired?: boolean;
  now?: Date;
}

export interface AdvanceOrFinalizeResult {
  row: ScheduledMessageRow;
  advanced: boolean;
  seriesCompleted: boolean;
  misfiredCount: number;
}

export function isRecurringRow(row: Pick<ScheduledMessageRow, 'recurrence_rule'>): boolean {
  return typeof row.recurrence_rule === 'string' && row.recurrence_rule.trim().length > 0;
}

/**
 * Shared atomic single-active-row recurrence helper (`FR-REC-01`, `ADR-003`).
 * Must be invoked inside an active PostgreSQL transaction holding a row lock (`FOR UPDATE`).
 */
export async function advanceOrFinalizeRecurringRowTx(
  client: PoolClient,
  row: ScheduledMessageRow,
  options: AdvanceOrFinalizeOptions
): Promise<AdvanceOrFinalizeResult> {
  const now = options.now ?? new Date();
  const scheduledAt =
    row.scheduled_at instanceof Date ? row.scheduled_at : new Date(row.scheduled_at);
  const timeZone = row.sender_timezone || 'UTC';
  const fallbackAnchor = extractWallClockAnchor(scheduledAt, timeZone);

  const anchorDayOfMonth = row.anchor_day_of_month ?? fallbackAnchor.anchorDayOfMonth;
  const wallClockHour = row.wall_clock_hour ?? fallbackAnchor.wallClockHour;
  const wallClockMinute = row.wall_clock_minute ?? fallbackAnchor.wallClockMinute;
  const currentOccurrenceIndex = row.occurrence_index ?? 0;

  const ff = computeNextOrFastForward({
    currentScheduledAt: scheduledAt,
    rule: row.recurrence_rule!,
    timeZone,
    anchorDayOfMonth,
    wallClockHour,
    wallClockMinute,
    currentOccurrenceIndex,
    maxOccurrences: row.max_occurrences ?? null,
    recurrenceUntilAt: row.recurrence_until_at
      ? new Date(row.recurrence_until_at)
      : null,
    now,
  });

  if (ff.seriesCompleted || !ff.nextScheduledAt) {
    const shred = options.shredOnComplete ?? false;
    const finalized = await client.query<ScheduledMessageRow>(
      `UPDATE scheduled_messages
       SET status = $2::scheduled_message_status,
           last_executed_at = NOW(),
           meta_message_id = COALESCE($3, meta_message_id),
           dispatched_at = CASE WHEN $2 = 'SENT_VIA_BOT' THEN NOW() ELSE dispatched_at END,
           personal_send_confirmed_at = CASE WHEN $2 = 'SENT_VIA_PERSONAL' THEN NOW() ELSE personal_send_confirmed_at END,
           dek_encrypted = CASE WHEN $4::boolean THEN E'\\x00'::bytea ELSE dek_encrypted END,
           message_content_encrypted = CASE WHEN $4::boolean THEN E'\\x00'::bytea ELSE message_content_encrypted END,
           wa_me_link = CASE WHEN $4::boolean THEN '' ELSE wa_me_link END,
           lease_owner = NULL,
           lease_timeout_at = NULL,
           next_retry_at = NULL,
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [row.id, options.completionStatus, options.metaMessageId ?? null, shred]
    );

    const finalRow = finalized.rows[0] ?? row;

    for (const skipped of ff.misfiredOccurrences) {
      await client.query(
        `INSERT INTO scheduled_message_events (
           message_id,
           from_status,
           to_status,
           version,
           actor,
           reason,
           event_type
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'MISFIRED')`,
        [
          finalRow.id,
          options.fromStatus,
          options.completionStatus,
          finalRow.version,
          options.actor,
          `Misfired occurrence skipped at ${skipped.toISOString()}`,
        ]
      );
    }

    const reasonParts = [
      `occ=${currentOccurrenceIndex}`,
      options.reasonMeta,
      options.metaMessageId ? `wamid=${options.metaMessageId}` : null,
      shred ? 'series completed and crypto-shredded' : 'series completed',
    ]
      .filter(Boolean)
      .join('; ');

    await client.query(
      `INSERT INTO scheduled_message_events (
         message_id,
         from_status,
         to_status,
         version,
         actor,
         reason,
         event_type
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'SERIES_COMPLETED')`,
      [
        finalRow.id,
        options.fromStatus,
        options.completionStatus,
        finalRow.version,
        options.actor,
        reasonParts,
      ]
    );

    return {
      row: finalRow,
      advanced: false,
      seriesCompleted: true,
      misfiredCount: ff.misfiredOccurrences.length,
    };
  }

  // Active series: emit occurrence completion / misfire event(s) then advance in-place
  const occEventType = options.currentOccurrenceMisfired ? 'MISFIRED' : 'STATE_TRANSITION';
  const occReason = [
    `occ=${currentOccurrenceIndex}`,
    options.reasonMeta,
    options.metaMessageId ? `wamid=${options.metaMessageId}` : null,
  ]
    .filter(Boolean)
    .join('; ');

  await client.query(
    `INSERT INTO scheduled_message_events (
       message_id,
       from_status,
       to_status,
       version,
       actor,
       reason,
       event_type
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      row.id,
      options.fromStatus,
      options.completionStatus,
      row.version,
      options.actor,
      occReason,
      occEventType,
    ]
  );

  for (const skipped of ff.misfiredOccurrences) {
    await client.query(
      `INSERT INTO scheduled_message_events (
         message_id,
         from_status,
         to_status,
         version,
         actor,
         reason,
         event_type
       )
       VALUES ($1, $2, $2, $3, $4, $5, 'MISFIRED')`,
      [
        row.id,
        options.completionStatus,
        row.version,
        options.actor,
        `Misfired occurrence skipped at ${skipped.toISOString()}`,
      ]
    );
  }

  const nextScheduledAt = ff.nextScheduledAt;
  const isFastTrack = nextScheduledAt.getTime() - now.getTime() < TEN_MINUTES_MS;
  const nextStatus = isFastTrack
    ? ScheduledMessageStatus.FAST_TRACK
    : ScheduledMessageStatus.PENDING;
  const nextNotifyAt = isFastTrack
    ? nextScheduledAt
    : new Date(nextScheduledAt.getTime() - TEN_MINUTES_MS);
  const nextExpiresAt = new Date(nextScheduledAt.getTime() + NINETY_DAYS_MS);
  const baseKey = row.base_idempotency_key ?? row.idempotency_key;
  const nextIdempotencyKey = `${baseKey}:occ:${ff.nextOccurrenceIndex}`;

  const advancedRes = await client.query<ScheduledMessageRow>(
    `UPDATE scheduled_messages
     SET status = $2::scheduled_message_status,
         scheduled_at = $3,
         notify_at = $4,
         occurrence_index = $5,
         last_executed_at = NOW(),
         base_idempotency_key = $6,
         idempotency_key = $7,
         meta_message_id = NULL,
         notified_at = NULL,
         escalated_at = NULL,
         dispatched_at = NULL,
         personal_send_confirmed_at = NULL,
         retry_count = 0,
         next_retry_at = NULL,
         lease_owner = NULL,
         lease_timeout_at = NULL,
         error_code = NULL,
         error_message = NULL,
         fbtrace_id = NULL,
         expires_at = $8,
         anchor_day_of_month = $9,
         wall_clock_hour = $10,
         wall_clock_minute = $11,
         version = version + 1,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [
      row.id,
      nextStatus,
      nextScheduledAt,
      nextNotifyAt,
      ff.nextOccurrenceIndex,
      baseKey,
      nextIdempotencyKey,
      nextExpiresAt,
      anchorDayOfMonth,
      wallClockHour,
      wallClockMinute,
    ]
  );

  const nextRow = advancedRes.rows[0] ?? row;

  await client.query(
    `INSERT INTO scheduled_message_events (
       message_id,
       from_status,
       to_status,
       version,
       actor,
       reason,
       event_type
     )
     VALUES ($1, $2, $3, $4, $5, $6, 'RECURRENCE_ADVANCED')`,
    [
      nextRow.id,
      options.completionStatus,
      nextStatus,
      nextRow.version,
      options.actor,
      `Advanced to occ=${ff.nextOccurrenceIndex} at ${nextScheduledAt.toISOString()} (misfired=${ff.misfiredOccurrences.length})`,
    ]
  );

  return {
    row: nextRow,
    advanced: true,
    seriesCompleted: false,
    misfiredCount:
      ff.misfiredOccurrences.length + (options.currentOccurrenceMisfired ? 1 : 0),
  };
}
