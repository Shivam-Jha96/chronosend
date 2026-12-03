import { Pool, PoolClient } from 'pg';

type Queryable = Pool | PoolClient;

export type ConsentState = 'OPTED_IN' | 'UNKNOWN' | 'OPTED_OUT';

export interface ActiveSenderForRecipient {
  sender_phone_hash: string;
  sender_name_encrypted: Buffer;
  sender_phone_encrypted: Buffer;
}

export interface CancelledScheduleSummary {
  id: string;
  user_id: string;
  sender_phone_encrypted: Buffer;
  recipient_name_encrypted: Buffer;
  scheduled_at: Date;
  sender_timezone: string;
}

export interface UpsertInboundOptInInput {
  senderPhoneHash: string;
  recipientPhoneHash: string;
  source: string;
  metaMessageId?: string;
}

export interface Tier1OptOutInput {
  senderPhoneHash: string;
  recipientPhoneHash: string;
  metaMessageId?: string;
}

export interface Tier2OptOutInput {
  recipientPhoneHash: string;
  source: string;
  metaMessageId?: string;
}

export async function getConsentState(
  pool: Queryable,
  senderPhoneHash: string,
  recipientPhoneHash: string
): Promise<ConsentState> {
  const globalResult = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM recipient_global_opt_outs WHERE recipient_phone_hash = $1
     ) AS exists`,
    [recipientPhoneHash]
  );
  if (globalResult.rows[0]?.exists) {
    return 'OPTED_OUT';
  }

  const consentResult = await pool.query<{ status: string; is_valid: boolean }>(
    `SELECT status, (opt_in_expires_at > NOW()) AS is_valid
     FROM recipient_consents
     WHERE sender_phone_hash = $1
       AND recipient_phone_hash = $2`,
    [senderPhoneHash, recipientPhoneHash]
  );

  const row = consentResult.rows[0];
  if (!row) return 'UNKNOWN';
  if (row.status === 'OPTED_OUT') return 'OPTED_OUT';
  if (row.status === 'OPTED_IN' && row.is_valid) return 'OPTED_IN';
  return 'UNKNOWN';
}

export async function upsertInboundOptIn(
  pool: Queryable,
  input: UpsertInboundOptInInput
): Promise<void> {
  if (input.source === 'INBOUND_START' || input.source === 'INBOUND_YES') {
    await pool.query(
      `DELETE FROM recipient_global_opt_outs
       WHERE recipient_phone_hash = $1`,
      [input.recipientPhoneHash]
    );
  }

  const senderHashesToOptIn = new Set<string>();
  if (input.senderPhoneHash && input.senderPhoneHash !== input.recipientPhoneHash) {
    senderHashesToOptIn.add(input.senderPhoneHash);
  } else {
    // Bare START/YES: resolve inviting senders from active pending schedules or prior consent rows
    const pendingSenders = await pool.query<{ sender_phone_hash: string }>(
      `SELECT DISTINCT sender_phone_hash
       FROM scheduled_messages
       WHERE recipient_phone_hash = $1
         AND status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK', 'AWAITING_CONFIRMATION')
       UNION
       SELECT DISTINCT sender_phone_hash
       FROM recipient_consents
       WHERE recipient_phone_hash = $1
         AND sender_phone_hash != $1`,
      [input.recipientPhoneHash]
    );
    for (const row of pendingSenders.rows) {
      senderHashesToOptIn.add(row.sender_phone_hash);
    }
    if (senderHashesToOptIn.size === 0) {
      senderHashesToOptIn.add(input.senderPhoneHash);
    }
  }

  for (const senderPhoneHash of senderHashesToOptIn) {
    await pool.query(
      `INSERT INTO recipient_consents (
         sender_phone_hash,
         recipient_phone_hash,
         status,
         source,
         meta_message_id,
         consent_proof_at,
         opt_in_expires_at,
         updated_at
       )
       VALUES (
         $1,
         $2,
         'OPTED_IN',
         $3,
         $4,
         NOW(),
         NOW() + INTERVAL '2 years',
         NOW()
       )
       ON CONFLICT (sender_phone_hash, recipient_phone_hash) DO UPDATE SET
         status = 'OPTED_IN',
         source = EXCLUDED.source,
         meta_message_id = EXCLUDED.meta_message_id,
         consent_proof_at = NOW(),
         opt_in_expires_at = NOW() + INTERVAL '2 years',
         updated_at = NOW()`,
      [
        senderPhoneHash,
        input.recipientPhoneHash,
        input.source,
        input.metaMessageId ?? null,
      ]
    );

    if (senderPhoneHash !== input.recipientPhoneHash) {
      await pool.query(
        `UPDATE scheduled_messages
         SET consent_status = 'OPTED_IN',
             consent_proof_at = NOW(),
             updated_at = NOW()
         WHERE sender_phone_hash = $1
           AND recipient_phone_hash = $2
           AND status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK', 'AWAITING_CONFIRMATION')
           AND consent_status = 'UNKNOWN'`,
        [senderPhoneHash, input.recipientPhoneHash]
      );
    }
  }
}

export async function listActiveSendersForRecipient(
  pool: Queryable,
  recipientPhoneHash: string
): Promise<ActiveSenderForRecipient[]> {
  const result = await pool.query<ActiveSenderForRecipient>(
    `SELECT
       rc.sender_phone_hash,
       u.sender_name_encrypted,
       u.sender_phone_encrypted
     FROM recipient_consents rc
     INNER JOIN users u ON rc.sender_phone_hash = u.sender_phone_hash
     WHERE rc.recipient_phone_hash = $1
       AND rc.status = 'OPTED_IN'
       AND rc.opt_in_expires_at > NOW()`,
    [recipientPhoneHash]
  );
  return result.rows;
}

export async function executeTier1PerSenderOptOutTx(
  pool: Pool,
  input: Tier1OptOutInput
): Promise<CancelledScheduleSummary[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(
      `INSERT INTO recipient_consents (
         sender_phone_hash,
         recipient_phone_hash,
         status,
         source,
         meta_message_id,
         consent_proof_at,
         updated_at
       )
       VALUES ($1, $2, 'OPTED_OUT', 'INBOUND_STOP', $3, NOW(), NOW())
       ON CONFLICT (sender_phone_hash, recipient_phone_hash) DO UPDATE SET
         status = 'OPTED_OUT',
         meta_message_id = COALESCE(EXCLUDED.meta_message_id, recipient_consents.meta_message_id),
         updated_at = NOW()`,
      [input.senderPhoneHash, input.recipientPhoneHash, input.metaMessageId ?? null]
    );

    const cancelled = await client.query<
      CancelledScheduleSummary & { from_status: string; version: number }
    >(
      `WITH target AS (
         SELECT id, status AS from_status
         FROM scheduled_messages
         WHERE sender_phone_hash = $1
           AND recipient_phone_hash = $2
           AND status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK', 'AWAITING_CONFIRMATION')
         FOR UPDATE
       ),
       updated AS (
         UPDATE scheduled_messages sm
         SET status = 'CANCELLED',
             version = sm.version + 1,
             updated_at = NOW()
         FROM target t
         WHERE sm.id = t.id
         RETURNING
           sm.id,
           sm.user_id,
           sm.sender_phone_encrypted,
           sm.recipient_name_encrypted,
           sm.scheduled_at,
           sm.sender_timezone,
           sm.version,
           t.from_status
       )
       SELECT * FROM updated`,
      [input.senderPhoneHash, input.recipientPhoneHash]
    );

    for (const row of cancelled.rows) {
      await client.query(
        `INSERT INTO scheduled_message_events (
           message_id,
           from_status,
           to_status,
           version,
           actor,
           reason
         )
         VALUES ($1, $2, 'CANCELLED', $3, 'RECIPIENT_OPT_OUT', 'Tier 1 per-sender opt-out')`,
        [row.id, row.from_status, row.version]
      );
    }

    await client.query('COMMIT');
    return cancelled.rows.map((r) => ({
      id: r.id,
      user_id: r.user_id,
      sender_phone_encrypted: r.sender_phone_encrypted,
      recipient_name_encrypted: r.recipient_name_encrypted,
      scheduled_at: r.scheduled_at,
      sender_timezone: r.sender_timezone,
    }));
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function executeTier2GlobalOptOutTx(
  pool: Pool,
  input: Tier2OptOutInput
): Promise<CancelledScheduleSummary[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(
      `INSERT INTO recipient_global_opt_outs (
         recipient_phone_hash,
         opted_out_at,
         source,
         meta_message_id
       )
       VALUES ($1, NOW(), $2, $3)
       ON CONFLICT (recipient_phone_hash) DO UPDATE SET
         opted_out_at = NOW(),
         source = EXCLUDED.source,
         meta_message_id = COALESCE(EXCLUDED.meta_message_id, recipient_global_opt_outs.meta_message_id)`,
      [input.recipientPhoneHash, input.source, input.metaMessageId ?? null]
    );

    await client.query(
      `UPDATE recipient_consents
       SET status = 'OPTED_OUT',
           updated_at = NOW()
       WHERE recipient_phone_hash = $1`,
      [input.recipientPhoneHash]
    );

    const cancelled = await client.query<
      CancelledScheduleSummary & { from_status: string; version: number }
    >(
      `WITH target AS (
         SELECT id, status AS from_status
         FROM scheduled_messages
         WHERE recipient_phone_hash = $1
           AND status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK', 'AWAITING_CONFIRMATION')
         FOR UPDATE
       ),
       updated AS (
         UPDATE scheduled_messages sm
         SET status = 'CANCELLED',
             version = sm.version + 1,
             updated_at = NOW()
         FROM target t
         WHERE sm.id = t.id
         RETURNING
           sm.id,
           sm.user_id,
           sm.sender_phone_encrypted,
           sm.recipient_name_encrypted,
           sm.scheduled_at,
           sm.sender_timezone,
           sm.version,
           t.from_status
       )
       SELECT * FROM updated`,
      [input.recipientPhoneHash]
    );

    for (const row of cancelled.rows) {
      await client.query(
        `INSERT INTO scheduled_message_events (
           message_id,
           from_status,
           to_status,
           version,
           actor,
           reason
         )
         VALUES ($1, $2, 'CANCELLED', $3, 'RECIPIENT_OPT_OUT', 'Tier 2 global opt-out')`,
        [row.id, row.from_status, row.version]
      );
    }

    await client.query('COMMIT');
    return cancelled.rows.map((r) => ({
      id: r.id,
      user_id: r.user_id,
      sender_phone_encrypted: r.sender_phone_encrypted,
      recipient_name_encrypted: r.recipient_name_encrypted,
      scheduled_at: r.scheduled_at,
      sender_timezone: r.sender_timezone,
    }));
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
