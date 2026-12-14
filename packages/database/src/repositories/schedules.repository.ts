import { Pool, PoolClient } from 'pg';
import { DispatchMode, ScheduledMessageStatus } from '@chronosend/types';
import { extractWallClockAnchor, parseRecurrenceRule } from '@chronosend/temporal';
import { advanceOrFinalizeRecurringRowTx, isRecurringRow } from './recurrence-advance.js';

type Queryable = Pool | PoolClient;

export interface ScheduledMessageRow {
  id: string;
  user_id: string;
  sender_phone_hash: string;
  sender_phone_encrypted: Buffer;
  recipient_phone_hash: string;
  recipient_phone_encrypted: Buffer;
  recipient_name_encrypted: Buffer;
  message_content_encrypted: Buffer;
  dek_encrypted: Buffer;
  kms_key_id: string;
  salt_id: string;
  content_sha256: string;
  wa_me_link: string;
  scheduled_at: Date;
  notify_at: Date;
  notified_at: Date | null;
  escalated_at: Date | null;
  dispatched_at: Date | null;
  personal_send_confirmed_at: Date | null;
  sender_timezone: string;
  expires_at: Date;
  dispatch_mode: DispatchMode;
  auto_fallback: boolean;
  fallback_reason: string | null;
  status: ScheduledMessageStatus;
  version: number;
  lease_timeout_at: Date | null;
  lease_owner: string | null;
  next_retry_at: Date | null;
  retry_count: number;
  max_retries: number;
  idempotency_key: string;
  meta_message_id: string | null;
  fbtrace_id: string | null;
  error_code: string | null;
  error_message: string | null;
  consent_status: 'UNKNOWN' | 'OPTED_IN' | 'OPTED_OUT';
  consent_proof_at: Date | null;
  template_name: string;
  template_language: string;
  // Milestone M5 wall-clock recurrence fields (migration 003)
  recurrence_rule?: string | null;
  anchor_day_of_month?: number | null;
  wall_clock_hour?: number | null;
  wall_clock_minute?: number | null;
  occurrence_index?: number;
  max_occurrences?: number | null;
  recurrence_until_at?: Date | null;
  last_executed_at?: Date | null;
  base_idempotency_key?: string | null;
  // Milestone M6 omnichannel routing fields (migration 004)
  channel_id?: string;
  platform_session_id?: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CreateScheduledMessageInput {
  userId: string;
  senderPhoneHash: string;
  senderPhoneEncrypted: Buffer;
  recipientPhoneHash: string;
  recipientPhoneEncrypted: Buffer;
  recipientNameEncrypted: Buffer;
  messageContentEncrypted: Buffer;
  dekEncrypted: Buffer;
  kmsKeyId: string;
  saltId?: string;
  contentSha256: string;
  waMeLink: string;
  scheduledAt: Date;
  senderTimezone: string;
  dispatchMode?: DispatchMode;
  autoFallback?: boolean;
  idempotencyKey: string;
  consentStatus?: 'UNKNOWN' | 'OPTED_IN' | 'OPTED_OUT';
  maxRetries?: number;
  // Milestone M5 recurrence inputs
  recurrenceRule?: string | null;
  anchorDayOfMonth?: number | null;
  wallClockHour?: number | null;
  wallClockMinute?: number | null;
  maxOccurrences?: number | null;
  recurrenceUntilAt?: Date | null;
  // Milestone M6 omnichannel routing inputs
  channelId?: string;
  platformSessionId?: string | null;
}

export interface UpdateScheduleMessageContentInput {
  messageContentEncrypted: Buffer;
  dekEncrypted: Buffer;
  kmsKeyId: string;
  contentSha256: string;
  waMeLink: string;
}

const TEN_MINUTES_MS = 10 * 60 * 1000;
const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

export async function createScheduledMessage(
  pool: Pool,
  input: CreateScheduledMessageInput
): Promise<ScheduledMessageRow> {
  const nowMs = Date.now();
  const scheduledMs = input.scheduledAt.getTime();
  const isFastTrack = scheduledMs - nowMs < TEN_MINUTES_MS;
  const initialStatus = isFastTrack
    ? ScheduledMessageStatus.FAST_TRACK
    : ScheduledMessageStatus.PENDING;
  const notifyAt = isFastTrack
    ? input.scheduledAt
    : new Date(Math.min(scheduledMs - TEN_MINUTES_MS, scheduledMs));

  const hasRecurrence =
    typeof input.recurrenceRule === 'string' && input.recurrenceRule.trim().length > 0;
  let canonicalRule: string | null = null;
  let anchorDayOfMonth: number | null = input.anchorDayOfMonth ?? null;
  let wallClockHour: number | null = input.wallClockHour ?? null;
  let wallClockMinute: number | null = input.wallClockMinute ?? null;
  let maxOccurrences: number | null = input.maxOccurrences ?? null;
  let recurrenceUntilAt: Date | null = input.recurrenceUntilAt ?? null;
  let baseIdempotencyKey: string | null = null;
  let expiresAt = new Date(scheduledMs + NINETY_DAYS_MS);

  if (hasRecurrence) {
    const parsed = parseRecurrenceRule(input.recurrenceRule!);
    canonicalRule = parsed.canonical;
    const derivedAnchor = extractWallClockAnchor(input.scheduledAt, input.senderTimezone);
    anchorDayOfMonth = anchorDayOfMonth ?? parsed.byMonthDay ?? derivedAnchor.anchorDayOfMonth;
    wallClockHour = wallClockHour ?? derivedAnchor.wallClockHour;
    wallClockMinute = wallClockMinute ?? derivedAnchor.wallClockMinute;
    maxOccurrences = maxOccurrences ?? parsed.count ?? null;
    recurrenceUntilAt = recurrenceUntilAt ?? parsed.until ?? null;
    baseIdempotencyKey = input.idempotencyKey;
    expiresAt = new Date(scheduledMs + NINETY_DAYS_MS);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const inserted = await client.query<ScheduledMessageRow>(
      `INSERT INTO scheduled_messages (
         user_id,
         sender_phone_hash,
         sender_phone_encrypted,
         recipient_phone_hash,
         recipient_phone_encrypted,
         recipient_name_encrypted,
         message_content_encrypted,
         dek_encrypted,
         kms_key_id,
         salt_id,
         content_sha256,
         wa_me_link,
         scheduled_at,
         notify_at,
         sender_timezone,
         dispatch_mode,
         auto_fallback,
         status,
         idempotency_key,
         consent_status,
         max_retries,
         recurrence_rule,
         anchor_day_of_month,
         wall_clock_hour,
         wall_clock_minute,
         max_occurrences,
         recurrence_until_at,
         base_idempotency_key,
         expires_at,
         channel_id,
         platform_session_id
       )
       VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
         $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21,
         $22, $23, $24, $25, $26, $27, $28, $29, $30, $31
       )
       RETURNING *`,
      [
        input.userId,
        input.senderPhoneHash,
        input.senderPhoneEncrypted,
        input.recipientPhoneHash,
        input.recipientPhoneEncrypted,
        input.recipientNameEncrypted,
        input.messageContentEncrypted,
        input.dekEncrypted,
        input.kmsKeyId,
        input.saltId ?? 'v1',
        input.contentSha256,
        input.waMeLink,
        input.scheduledAt,
        notifyAt,
        input.senderTimezone,
        input.dispatchMode ?? 'HYBRID',
        input.autoFallback ?? false,
        initialStatus,
        input.idempotencyKey,
        input.consentStatus ?? 'UNKNOWN',
        input.maxRetries ?? 3,
        canonicalRule,
        anchorDayOfMonth,
        wallClockHour,
        wallClockMinute,
        maxOccurrences,
        recurrenceUntilAt,
        baseIdempotencyKey,
        expiresAt,
        input.channelId ?? 'whatsapp-cloud-api',
        input.platformSessionId ?? null,
      ]
    );

    const row = inserted.rows[0];
    await client.query(
      `INSERT INTO scheduled_message_events (
         message_id,
         from_status,
         to_status,
         version,
         actor,
         reason
       )
       VALUES ($1, NULL, $2, $3, 'ALICE', 'Schedule created')`,
      [row.id, row.status, row.version]
    );

    await client.query('COMMIT');
    return row;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function disableAutoFallback(
  pool: Queryable,
  messageId: string,
  userId: string
): Promise<ScheduledMessageRow | null> {
  const result = await pool.query<ScheduledMessageRow>(
    `UPDATE scheduled_messages
     SET auto_fallback = FALSE,
         version = version + 1,
         updated_at = NOW()
     WHERE id = $1
       AND user_id = $2
     RETURNING *`,
    [messageId, userId]
  );
  return result.rows[0] ?? null;
}

export async function cancelSchedule(
  pool: Pool,
  messageId: string,
  actor: string,
  reason: string
): Promise<ScheduledMessageRow | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const updated = await client.query<
      ScheduledMessageRow & { from_status: string }
    >(
      `WITH target AS (
         SELECT id, status AS from_status
         FROM scheduled_messages
         WHERE id = $1
           AND status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK', 'AWAITING_CONFIRMATION')
         FOR UPDATE
       ),
       upd AS (
         UPDATE scheduled_messages sm
         SET status = 'CANCELLED',
             version = sm.version + 1,
             updated_at = NOW()
         FROM target t
         WHERE sm.id = t.id
         RETURNING sm.*, t.from_status
       )
       SELECT * FROM upd`,
      [messageId]
    );

    const row = updated.rows[0];
    if (!row) {
      await client.query('COMMIT');
      return null;
    }

    await client.query(
      `INSERT INTO scheduled_message_events (
         message_id,
         from_status,
         to_status,
         version,
         actor,
         reason
       )
       VALUES ($1, $2, 'CANCELLED', $3, $4, $5)`,
      [row.id, row.from_status, row.version, actor, reason]
    );

    await client.query('COMMIT');
    return row;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function confirmPersonalSend(
  pool: Pool,
  messageId: string,
  userId: string
): Promise<ScheduledMessageRow | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const updated = await client.query<
      ScheduledMessageRow & { from_status: string }
    >(
      `WITH target AS (
         SELECT id, status AS from_status
         FROM scheduled_messages
         WHERE id = $1
           AND user_id = $2
           AND status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK', 'AWAITING_CONFIRMATION', 'DISPATCHING')
           AND status != 'SENT_VIA_BOT'
           AND recurrence_rule IS NULL
         FOR UPDATE
       ),
       upd AS (
         UPDATE scheduled_messages sm
         SET personal_send_confirmed_at = NOW(),
             status = 'SENT_VIA_PERSONAL',
             version = sm.version + 1,
             updated_at = NOW()
         FROM target t
         WHERE sm.id = t.id
         RETURNING sm.*, t.from_status
       )
       SELECT * FROM upd`,
      [messageId, userId]
    );

    const row = updated.rows[0];
    if (row) {
      await client.query(
        `INSERT INTO scheduled_message_events (
           message_id,
           from_status,
           to_status,
           version,
           actor,
           reason
         )
         VALUES ($1, $2, 'SENT_VIA_PERSONAL', $3, 'ALICE', 'Personal send confirmed')`,
        [row.id, row.from_status, row.version]
      );

      await client.query('COMMIT');
      return row;
    }

    // Check if this is an active recurring schedule (FR-REC-01 single-active-row advance)
    const recurringCheck = await client.query<ScheduledMessageRow>(
      `SELECT *
       FROM scheduled_messages
       WHERE id = $1
         AND user_id = $2
         AND status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK', 'AWAITING_CONFIRMATION', 'DISPATCHING')
         AND status != 'SENT_VIA_BOT'
         AND recurrence_rule IS NOT NULL
       FOR UPDATE`,
      [messageId, userId]
    );

    const recurringRow = recurringCheck.rows[0];
    if (!recurringRow || !isRecurringRow(recurringRow)) {
      await client.query('COMMIT');
      return null;
    }

    const result = await advanceOrFinalizeRecurringRowTx(client, recurringRow, {
      fromStatus: recurringRow.status,
      completionStatus: ScheduledMessageStatus.SENT_VIA_PERSONAL,
      actor: 'ALICE',
      reasonMeta: 'Personal send confirmed',
      shredOnComplete: false,
    });

    await client.query('COMMIT');
    return result.row;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function findScheduleByIdForUser(
  pool: Queryable,
  messageId: string,
  userId: string
): Promise<ScheduledMessageRow | null> {
  const result = await pool.query<ScheduledMessageRow>(
    `SELECT *
     FROM scheduled_messages
     WHERE id = $1
       AND user_id = $2`,
    [messageId, userId]
  );
  return result.rows[0] ?? null;
}

export async function confirmLatestPersonalSend(
  pool: Pool,
  userId: string
): Promise<ScheduledMessageRow | null> {
  const latest = await pool.query<{ id: string }>(
    `SELECT id
     FROM scheduled_messages
     WHERE user_id = $1
       AND status IN ('AWAITING_CONFIRMATION', 'DISPATCHING', 'NOTIFIED', 'FAST_TRACK', 'PENDING')
       AND personal_send_confirmed_at IS NULL
     ORDER BY updated_at DESC
     LIMIT 1`,
    [userId]
  );
  const targetId = latest.rows[0]?.id;
  if (!targetId) {
    return null;
  }
  return confirmPersonalSend(pool, targetId, userId);
}

export async function triggerImmediateBotRelay(
  pool: Pool,
  messageId: string,
  userId: string
): Promise<ScheduledMessageRow | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const updated = await client.query<
      ScheduledMessageRow & { from_status: string }
    >(
      `WITH target AS (
         SELECT sm.id, sm.status AS from_status
         FROM scheduled_messages sm
         WHERE sm.id = $1
           AND sm.user_id = $2
           AND sm.status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK', 'AWAITING_CONFIRMATION')
           AND sm.personal_send_confirmed_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM recipient_global_opt_outs g
             WHERE g.recipient_phone_hash = sm.recipient_phone_hash
           )
           AND EXISTS (
             SELECT 1 FROM recipient_consents rc
             WHERE rc.sender_phone_hash = sm.sender_phone_hash
               AND rc.recipient_phone_hash = sm.recipient_phone_hash
               AND rc.status = 'OPTED_IN'
               AND rc.opt_in_expires_at > NOW()
           )
         FOR UPDATE
       ),
       upd AS (
         UPDATE scheduled_messages sm
         SET status = 'AWAITING_CONFIRMATION',
             auto_fallback = TRUE,
             fallback_reason = 'USER_DELEGATED',
             scheduled_at = LEAST(sm.scheduled_at, NOW() - INTERVAL '10 minutes'),
             next_retry_at = NULL,
             version = sm.version + 1,
             updated_at = NOW()
         FROM target t
         WHERE sm.id = t.id
         RETURNING sm.*, t.from_status
       )
       SELECT * FROM upd`,
      [messageId, userId]
    );

    const row = updated.rows[0];
    if (!row) {
      await client.query('COMMIT');
      return null;
    }

    await client.query(
      `INSERT INTO scheduled_message_events (
         message_id,
         from_status,
         to_status,
         version,
         actor,
         reason
       )
       VALUES ($1, $2, 'AWAITING_CONFIRMATION', $3, 'ALICE', 'User delegated immediate Bot Relay')`,
      [row.id, row.from_status, row.version]
    );

    await client.query('COMMIT');
    return row;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function updateScheduleMessageContent(
  pool: Queryable,
  messageId: string,
  userId: string,
  input: UpdateScheduleMessageContentInput
): Promise<ScheduledMessageRow | null> {
  const result = await pool.query<ScheduledMessageRow>(
    `UPDATE scheduled_messages
     SET message_content_encrypted = $3,
         dek_encrypted = $4,
         kms_key_id = $5,
         content_sha256 = $6,
         wa_me_link = $7,
         version = version + 1,
         updated_at = NOW()
     WHERE id = $1
       AND user_id = $2
       AND status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK')
     RETURNING *`,
    [
      messageId,
      userId,
      input.messageContentEncrypted,
      input.dekEncrypted,
      input.kmsKeyId,
      input.contentSha256,
      input.waMeLink,
    ]
  );
  return result.rows[0] ?? null;
}

export async function countActive24hSchedules(
  pool: Queryable,
  userId: string
): Promise<number> {
  const result = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM scheduled_messages
     WHERE user_id = $1
       AND created_at >= NOW() - INTERVAL '24 hours'
       AND status != 'CANCELLED'`,
    [userId]
  );
  return Number(result.rows[0]?.count ?? 0);
}

export async function countDistinctRecipientsForContentHash1h(
  pool: Queryable,
  userId: string,
  contentSha256: string
): Promise<number> {
  const result = await pool.query<{ count: string }>(
    `SELECT COUNT(DISTINCT recipient_phone_hash)::text AS count
     FROM scheduled_messages
     WHERE user_id = $1
       AND content_sha256 = $2
       AND created_at >= NOW() - INTERVAL '1 hour'`,
    [userId, contentSha256]
  );
  return Number(result.rows[0]?.count ?? 0);
}

export type ScheduleListFilter = 'pending' | 'sent' | 'all';

export interface ListSchedulesForUserOptions {
  filter?: ScheduleListFilter;
  limit?: number;
  offset?: number;
}

export interface ListSchedulesForUserResult {
  rows: ScheduledMessageRow[];
  total: number;
}

export async function listSchedulesForUser(
  pool: Queryable,
  userId: string,
  options: ListSchedulesForUserOptions = {}
): Promise<ListSchedulesForUserResult> {
  const filter = options.filter ?? 'pending';
  const limit = Math.max(1, Math.min(20, options.limit ?? 5));
  const offset = Math.max(0, options.offset ?? 0);

  let statusClause = '';
  let orderClause = 'ORDER BY scheduled_at DESC';
  if (filter === 'pending') {
    statusClause = `AND status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK', 'AWAITING_CONFIRMATION', 'DISPATCHING')`;
    orderClause = 'ORDER BY scheduled_at ASC';
  } else if (filter === 'sent') {
    statusClause = `AND status IN ('SENT_VIA_PERSONAL', 'SENT_VIA_BOT')`;
    orderClause = 'ORDER BY scheduled_at DESC';
  }

  const countResult = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM scheduled_messages
     WHERE user_id = $1 ${statusClause}`,
    [userId]
  );
  const total = Number(countResult.rows[0]?.count ?? 0);

  const rowsResult = await pool.query<ScheduledMessageRow>(
    `SELECT *
     FROM scheduled_messages
     WHERE user_id = $1 ${statusClause}
     ${orderClause}
     LIMIT $2 OFFSET $3`,
    [userId, limit, offset]
  );

  return { rows: rowsResult.rows, total };
}

export async function cancelScheduleForUser(
  pool: Pool,
  messageId: string,
  userId: string,
  reason = 'SLASH_CANCEL'
): Promise<ScheduledMessageRow | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const updated = await client.query<
      ScheduledMessageRow & { from_status: string }
    >(
      `WITH target AS (
         SELECT id, status AS from_status
         FROM scheduled_messages
         WHERE id = $1
           AND user_id = $2
           AND status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK', 'AWAITING_CONFIRMATION')
         FOR UPDATE
       ),
       upd AS (
         UPDATE scheduled_messages sm
         SET status = 'CANCELLED',
             version = sm.version + 1,
             updated_at = NOW()
         FROM target t
         WHERE sm.id = t.id
         RETURNING sm.*, t.from_status
       )
       SELECT * FROM upd`,
      [messageId, userId]
    );

    const row = updated.rows[0];
    if (!row) {
      await client.query('COMMIT');
      return null;
    }

    await client.query(
      `INSERT INTO scheduled_message_events (
         message_id,
         from_status,
         to_status,
         version,
         actor,
         reason
       )
       VALUES ($1, $2, 'CANCELLED', $3, 'ALICE', $4)`,
      [row.id, row.from_status, row.version, reason]
    );

    await client.query('COMMIT');
    return row;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function updateScheduleTimeForUser(
  pool: Pool,
  messageId: string,
  userId: string,
  scheduledAt: Date
): Promise<ScheduledMessageRow | null> {
  const nowMs = Date.now();
  const scheduledMs = scheduledAt.getTime();
  const isFastTrack = scheduledMs - nowMs < TEN_MINUTES_MS;
  const nextStatus = isFastTrack
    ? ScheduledMessageStatus.FAST_TRACK
    : ScheduledMessageStatus.PENDING;
  const notifyAt = isFastTrack
    ? scheduledAt
    : new Date(Math.min(scheduledMs - TEN_MINUTES_MS, scheduledMs));
  const expiresAt = new Date(scheduledMs + TEN_MINUTES_MS);
  const recurringExpiresAt = new Date(scheduledMs + NINETY_DAYS_MS);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const locked = await client.query<ScheduledMessageRow>(
      `SELECT *
       FROM scheduled_messages
       WHERE id = $1
         AND user_id = $2
         AND status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK')
       FOR UPDATE`,
      [messageId, userId]
    );

    const existing = locked.rows[0];
    if (!existing) {
      await client.query('COMMIT');
      return null;
    }

    const fromStatus = existing.status;
    let updated: { rows: ScheduledMessageRow[] };

    if (isRecurringRow(existing)) {
      const anchor = extractWallClockAnchor(scheduledAt, existing.sender_timezone || 'UTC');
      updated = await client.query<ScheduledMessageRow>(
        `UPDATE scheduled_messages
         SET scheduled_at = $3,
             notify_at = $4,
             expires_at = GREATEST(expires_at, $5::timestamptz),
             status = $6,
             anchor_day_of_month = $7,
             wall_clock_hour = $8,
             wall_clock_minute = $9,
             version = version + 1,
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2
         RETURNING *`,
        [
          messageId,
          userId,
          scheduledAt,
          notifyAt,
          recurringExpiresAt,
          nextStatus,
          anchor.anchorDayOfMonth,
          anchor.wallClockHour,
          anchor.wallClockMinute,
        ]
      );
    } else {
      updated = await client.query<ScheduledMessageRow>(
        `UPDATE scheduled_messages
         SET scheduled_at = $3,
             notify_at = $4,
             expires_at = $5,
             status = $6,
             version = version + 1,
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2
         RETURNING *`,
        [messageId, userId, scheduledAt, notifyAt, expiresAt, nextStatus]
      );
    }

    const row = updated.rows[0];
    if (!row) {
      await client.query('COMMIT');
      return null;
    }

    await client.query(
      `INSERT INTO scheduled_message_events (
         message_id,
         from_status,
         to_status,
         version,
         actor,
         reason
       )
       VALUES ($1, $2, $3, $4, 'ALICE', $5)`,
      [
        row.id,
        fromStatus,
        row.status,
        row.version,
        isRecurringRow(existing)
          ? 'Schedule time updated and wall-clock anchor re-anchored via /edit'
          : 'Schedule time updated via /edit',
      ]
    );

    await client.query('COMMIT');
    return row;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function setScheduleAutoFallbackForUser(
  pool: Pool,
  messageId: string,
  userId: string,
  autoFallback: boolean
): Promise<ScheduledMessageRow | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const consentGuard = autoFallback
      ? `AND NOT EXISTS (
           SELECT 1 FROM recipient_global_opt_outs g
           WHERE g.recipient_phone_hash = sm.recipient_phone_hash
         )
         AND EXISTS (
           SELECT 1 FROM recipient_consents rc
           WHERE rc.sender_phone_hash = sm.sender_phone_hash
             AND rc.recipient_phone_hash = sm.recipient_phone_hash
             AND rc.status = 'OPTED_IN'
             AND rc.opt_in_expires_at > NOW()
         )`
      : '';

    const updated = await client.query<
      ScheduledMessageRow & { from_status: string }
    >(
      `WITH target AS (
         SELECT sm.id, sm.status AS from_status
         FROM scheduled_messages sm
         WHERE sm.id = $1
           AND sm.user_id = $2
           AND sm.status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK', 'AWAITING_CONFIRMATION')
           ${consentGuard}
         FOR UPDATE
       ),
       upd AS (
         UPDATE scheduled_messages sm
         SET auto_fallback = $3,
             version = sm.version + 1,
             updated_at = NOW()
         FROM target t
         WHERE sm.id = t.id
         RETURNING sm.*, t.from_status
       )
       SELECT * FROM upd`,
      [messageId, userId, autoFallback]
    );

    const row = updated.rows[0];
    if (!row) {
      await client.query('COMMIT');
      return null;
    }

    await client.query(
      `INSERT INTO scheduled_message_events (
         message_id,
         from_status,
         to_status,
         version,
         actor,
         reason
       )
       VALUES ($1, $2, $3, $4, 'ALICE', $5)`,
      [
        row.id,
        row.from_status,
        row.status,
        row.version,
        autoFallback
          ? 'Auto-fallback enabled via /edit'
          : 'Auto-fallback disabled via /edit',
      ]
    );

    await client.query('COMMIT');
    return row;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
