import { Pool, PoolClient } from 'pg';
import { ScheduledMessageStatus } from '@chronosend/types';
import { ScheduledMessageRow } from './schedules.repository.js';
import { advanceOrFinalizeRecurringRowTx, isRecurringRow } from './recurrence-advance.js';

type Queryable = Pool | PoolClient;

export interface CasLeaseCandidateRow extends ScheduledMessageRow {
  sender_name_encrypted: Buffer;
  sender_phone_encrypted: Buffer;
  is_circuit_breaker_active: boolean;
}

export interface ClaimBotRelayCasLeaseInput {
  messageId: string;
  expectedVersion: number;
  workerId: string;
  leaseSeconds?: number;
}

export interface CompleteBotRelayInput {
  messageId: string;
  workerId: string;
  metaMessageId: string;
}

export interface RecordBotRelayFailureInput {
  messageId: string;
  workerId: string;
  errorCode: string;
  errorMessage: string;
  fbtraceId?: string;
  permanent?: boolean;
  /** Optional Retry-After backoff in seconds (e.g., from Meta HTTP 429 response header). */
  retryAfterSeconds?: number;
}

export async function claimDueNotifications(
  pool: Pool,
  limit: number
): Promise<ScheduledMessageRow[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const result = await client.query<ScheduledMessageRow>(
      `WITH due AS (
         SELECT id
         FROM scheduled_messages
         WHERE status = 'PENDING'
           AND notify_at <= NOW()
         ORDER BY notify_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE scheduled_messages sm
       SET status = 'NOTIFIED',
           notified_at = NOW(),
           version = sm.version + 1,
           updated_at = NOW()
       FROM due
       WHERE sm.id = due.id
       RETURNING sm.*`,
      [limit]
    );

    for (const row of result.rows) {
      await client.query(
        `INSERT INTO scheduled_message_events (
           message_id,
           from_status,
           to_status,
           version,
           actor,
           reason
         )
         VALUES ($1, 'PENDING', 'NOTIFIED', $2, 'SYSTEM', 'T-10m advance notification claimed')`,
        [row.id, row.version]
      );
    }

    await client.query('COMMIT');
    return result.rows;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function claimDueDispatchCards(
  pool: Pool,
  limit: number
): Promise<ScheduledMessageRow[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const result = await client.query<
      ScheduledMessageRow & { from_status: string }
    >(
      `WITH due AS (
         SELECT id, status AS from_status
         FROM scheduled_messages
         WHERE status IN ('NOTIFIED', 'FAST_TRACK')
           AND scheduled_at <= NOW()
         ORDER BY scheduled_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE scheduled_messages sm
       SET status = 'AWAITING_CONFIRMATION',
           version = sm.version + 1,
           updated_at = NOW()
       FROM due
       WHERE sm.id = due.id
       RETURNING sm.*, due.from_status`,
      [limit]
    );

    for (const row of result.rows) {
      await client.query(
        `INSERT INTO scheduled_message_events (
           message_id,
           from_status,
           to_status,
           version,
           actor,
           reason
         )
         VALUES ($1, $2, 'AWAITING_CONFIRMATION', $3, 'SYSTEM', 'T0 dispatch card claimed')`,
        [row.id, row.from_status, row.version]
      );
    }

    await client.query('COMMIT');
    return result.rows;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function claimDueEscalations(
  pool: Queryable,
  limit: number
): Promise<ScheduledMessageRow[]> {
  const result = await pool.query<ScheduledMessageRow>(
    `WITH due AS (
       SELECT id
       FROM scheduled_messages
       WHERE status = 'AWAITING_CONFIRMATION'
         AND escalated_at IS NULL
         AND scheduled_at <= NOW() - INTERVAL '3 minutes'
       ORDER BY scheduled_at ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     UPDATE scheduled_messages sm
     SET escalated_at = NOW(),
         version = sm.version + 1,
         updated_at = NOW()
     FROM due
     WHERE sm.id = due.id
     RETURNING sm.*`,
    [limit]
  );
  return result.rows;
}

export async function expireUnconfirmedPersonalOnly(
  pool: Pool,
  limit: number
): Promise<ScheduledMessageRow[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Non-recurring one-shot personal-only rows transition to terminal EXPIRED
    const result = await client.query<ScheduledMessageRow>(
      `WITH due AS (
         SELECT id
         FROM scheduled_messages
         WHERE status = 'AWAITING_CONFIRMATION'
           AND scheduled_at <= NOW() - INTERVAL '10 minutes'
           AND personal_send_confirmed_at IS NULL
           AND auto_fallback = FALSE
           AND recurrence_rule IS NULL
         ORDER BY scheduled_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE scheduled_messages sm
       SET status = 'EXPIRED',
           version = sm.version + 1,
           updated_at = NOW()
       FROM due
       WHERE sm.id = due.id
       RETURNING sm.*`,
      [limit]
    );

    for (const row of result.rows) {
      await client.query(
        `INSERT INTO scheduled_message_events (
           message_id,
           from_status,
           to_status,
           version,
           actor,
           reason
         )
         VALUES ($1, 'AWAITING_CONFIRMATION', 'EXPIRED', $2, 'SYSTEM', 'T+10m personal-only expired')`,
        [row.id, row.version]
      );
    }

    // Recurring personal-only rows emit MISFIRED and advance in-place instead of dying (FR-REC-01)
    const recurringDue = await client.query<ScheduledMessageRow>(
      `SELECT *
       FROM scheduled_messages
       WHERE status = 'AWAITING_CONFIRMATION'
         AND scheduled_at <= NOW() - INTERVAL '10 minutes'
         AND personal_send_confirmed_at IS NULL
         AND auto_fallback = FALSE
         AND recurrence_rule IS NOT NULL
       ORDER BY scheduled_at ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [limit]
    );

    const processedRecurring: ScheduledMessageRow[] = [];
    for (const recRow of recurringDue.rows) {
      const adv = await advanceOrFinalizeRecurringRowTx(client, recRow, {
        fromStatus: ScheduledMessageStatus.AWAITING_CONFIRMATION,
        completionStatus: ScheduledMessageStatus.EXPIRED,
        actor: 'SYSTEM',
        reasonMeta: 'T+10m recurring personal-only unconfirmed (MISFIRED)',
        currentOccurrenceMisfired: true,
        shredOnComplete: false,
      });
      processedRecurring.push(adv.row);
    }

    await client.query('COMMIT');
    return [...result.rows, ...processedRecurring];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function listCasEligibleFallbackCandidates(
  pool: Queryable,
  limit: number
): Promise<ScheduledMessageRow[]> {
  const result = await pool.query<ScheduledMessageRow>(
    `SELECT *
     FROM scheduled_messages
     WHERE status = 'AWAITING_CONFIRMATION'
       AND scheduled_at <= NOW() - INTERVAL '10 minutes'
       AND personal_send_confirmed_at IS NULL
       AND auto_fallback = TRUE
       AND retry_count < max_retries
       AND (next_retry_at IS NULL OR next_retry_at <= NOW())
     ORDER BY scheduled_at ASC
     LIMIT $1`,
    [limit]
  );
  return result.rows;
}

export async function claimBotRelayCasLease(
  pool: Queryable,
  input: ClaimBotRelayCasLeaseInput
): Promise<CasLeaseCandidateRow | null> {
  const leaseSeconds = input.leaseSeconds ?? 30;
  const result = await pool.query<CasLeaseCandidateRow>(
    `WITH claimed AS (
       UPDATE scheduled_messages sm
       SET status = 'DISPATCHING',
           version = sm.version + 1,
           lease_timeout_at = NOW() + make_interval(secs => $4),
           lease_owner = $3,
           updated_at = NOW()
       WHERE sm.id = $1
         AND sm.version = $2
         AND sm.status = 'AWAITING_CONFIRMATION'
         AND sm.personal_send_confirmed_at IS NULL
         AND sm.auto_fallback = TRUE
         AND sm.retry_count < sm.max_retries
         AND (sm.next_retry_at IS NULL OR sm.next_retry_at <= NOW())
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
       RETURNING sm.*
     )
     SELECT
       c.*,
       u.sender_name_encrypted,
       u.sender_phone_encrypted,
       u.is_circuit_breaker_active
     FROM claimed c
     INNER JOIN users u ON u.id = c.user_id`,
    [input.messageId, input.expectedVersion, input.workerId, leaseSeconds]
  );
  return result.rows[0] ?? null;
}

export async function completeBotRelayAndShred(
  pool: Pool,
  input: CompleteBotRelayInput
): Promise<ScheduledMessageRow | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Fast-path for one-shot non-recurring rows: immediate crypto-shred (Erratum A.2 #2)
    const updated = await client.query<ScheduledMessageRow>(
      `UPDATE scheduled_messages
       SET status = 'SENT_VIA_BOT',
           meta_message_id = $3,
           dispatched_at = NOW(),
           dek_encrypted = E'\\x00'::bytea,
           message_content_encrypted = E'\\x00'::bytea,
           wa_me_link = '',
           lease_owner = NULL,
           lease_timeout_at = NULL,
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1
         AND lease_owner = $2
         AND status = 'DISPATCHING'
         AND recurrence_rule IS NULL
       RETURNING *`,
      [input.messageId, input.workerId, input.metaMessageId]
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
         VALUES ($1, 'DISPATCHING', 'SENT_VIA_BOT', $2, 'WORKER', 'Bot relay delivered and crypto-shredded')`,
        [row.id, row.version]
      );

      await client.query('COMMIT');
      return row;
    }

    // Check for active recurring row: advance in-place without shredding unless series completed (ADR-003)
    const recurringCheck = await client.query<ScheduledMessageRow>(
      `SELECT *
       FROM scheduled_messages
       WHERE id = $1
         AND lease_owner = $2
         AND status = 'DISPATCHING'
         AND recurrence_rule IS NOT NULL
       FOR UPDATE`,
      [input.messageId, input.workerId]
    );

    const recurringRow = recurringCheck.rows[0];
    if (!recurringRow || !isRecurringRow(recurringRow)) {
      await client.query('COMMIT');
      return null;
    }

    const result = await advanceOrFinalizeRecurringRowTx(client, recurringRow, {
      fromStatus: ScheduledMessageStatus.DISPATCHING,
      completionStatus: ScheduledMessageStatus.SENT_VIA_BOT,
      actor: 'WORKER',
      reasonMeta: 'Bot relay delivered',
      metaMessageId: input.metaMessageId,
      shredOnComplete: true,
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

export async function recordBotRelayFailure(
  pool: Pool,
  input: RecordBotRelayFailureInput
): Promise<ScheduledMessageRow | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // If non-permanent failure occurs on a recurring row that would exhaust max_retries,
    // emit MISFIRED and advance in-place so a transient Meta 503 never kills an active series.
    if (!input.permanent) {
      const recCheck = await client.query<ScheduledMessageRow>(
        `SELECT *
         FROM scheduled_messages
         WHERE id = $1
           AND lease_owner = $2
           AND status = 'DISPATCHING'
           AND recurrence_rule IS NOT NULL
           AND retry_count + 1 >= max_retries
         FOR UPDATE`,
        [input.messageId, input.workerId]
      );

      const recRow = recCheck.rows[0];
      if (recRow && isRecurringRow(recRow)) {
        const adv = await advanceOrFinalizeRecurringRowTx(client, recRow, {
          fromStatus: ScheduledMessageStatus.DISPATCHING,
          completionStatus: ScheduledMessageStatus.FAILED,
          actor: 'WORKER',
          reasonMeta: `Transient retries exhausted (${input.errorCode}: ${input.errorMessage})`,
          currentOccurrenceMisfired: true,
          shredOnComplete: false,
        });
        await client.query('COMMIT');
        return adv.row;
      }
    }

    const updated = await client.query<ScheduledMessageRow>(
      `UPDATE scheduled_messages
       SET error_code = $3,
           error_message = $4,
           fbtrace_id = $5,
           retry_count = LEAST(retry_count + 1, max_retries),
           status = CASE
             WHEN $6::boolean OR (retry_count + 1 >= max_retries) THEN 'FAILED'::scheduled_message_status
             ELSE 'AWAITING_CONFIRMATION'::scheduled_message_status
           END,
           next_retry_at = CASE
             WHEN $6::boolean OR (retry_count + 1 >= max_retries) THEN NULL
             WHEN $7::integer IS NOT NULL AND $7::integer > 0 THEN NOW() + make_interval(secs => $7::integer)
             ELSE NULL
           END,
           lease_owner = NULL,
           lease_timeout_at = NULL,
           version = version + 1,
           updated_at = NOW()
       WHERE id = $1
         AND lease_owner = $2
         AND status = 'DISPATCHING'
       RETURNING *`,
      [
        input.messageId,
        input.workerId,
        input.errorCode,
        input.errorMessage,
        input.fbtraceId ?? null,
        input.permanent ?? false,
        input.retryAfterSeconds ?? null,
      ]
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
       VALUES ($1, 'DISPATCHING', $2, $3, 'WORKER', $4)`,
      [row.id, row.status, row.version, input.errorMessage]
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

export interface FastForwardSweepResult {
  fastForwardedCount: number;
  misfiredCount: number;
  completedCount: number;
}

/**
 * Startup & periodic reboot fast-forward sweep for overdue recurring series (`FR-REC-04`).
 * Recovers overdue active recurring rows (>15m past scheduled_at) and unshredded
 * LEASE_RETRIES_EXHAUSTED rows without emitting a catch-up spam burst.
 */
export async function fastForwardOverdueRecurringSchedules(
  pool: Pool,
  limit = 50,
  now = new Date()
): Promise<FastForwardSweepResult> {
  const client = await pool.connect();
  let fastForwardedCount = 0;
  let misfiredCount = 0;
  let completedCount = 0;

  try {
    await client.query('BEGIN');

    const overdue = await client.query<ScheduledMessageRow>(
      `SELECT *
       FROM scheduled_messages
       WHERE recurrence_rule IS NOT NULL
         AND (
           (
             status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK')
             AND scheduled_at < NOW() - INTERVAL '15 minutes'
           )
           OR (
             status = 'FAILED'
             AND error_code = 'LEASE_RETRIES_EXHAUSTED'
             AND dek_encrypted <> E'\\x00'::bytea
           )
         )
       ORDER BY scheduled_at ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [limit]
    );

    for (const row of overdue.rows) {
      if (!isRecurringRow(row)) continue;

      const adv = await advanceOrFinalizeRecurringRowTx(client, row, {
        fromStatus: row.status,
        completionStatus: ScheduledMessageStatus.EXPIRED,
        actor: 'SYSTEM',
        reasonMeta: 'Reboot/outage fast-forward recovery (MISFIRED)',
        currentOccurrenceMisfired: true,
        shredOnComplete: false,
        now,
      });

      misfiredCount += adv.misfiredCount;
      if (adv.advanced) {
        fastForwardedCount += 1;
      } else if (adv.seriesCompleted) {
        completedCount += 1;
      }
    }

    await client.query('COMMIT');
    return { fastForwardedCount, misfiredCount, completedCount };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
