import { Pool, PoolClient } from 'pg';

type Queryable = Pool | PoolClient;

export interface ConversationStateRow {
  sender_phone_hash: string;
  state_step: string;
  draft_payload_encrypted: Buffer | null;
  dek_encrypted: Buffer | null;
  version: number;
  expires_at: Date;
  updated_at: Date;
}

export interface UpsertConversationStateInput {
  senderPhoneHash: string;
  stateStep: string;
  draftPayloadEncrypted?: Buffer | null;
  dekEncrypted?: Buffer | null;
  ttlMinutes?: number;
}

export async function upsertConversationState(
  pool: Queryable,
  input: UpsertConversationStateInput
): Promise<ConversationStateRow> {
  const ttlMinutes = input.ttlMinutes ?? 15;
  const result = await pool.query<ConversationStateRow>(
    `INSERT INTO conversation_states (
       sender_phone_hash,
       state_step,
       draft_payload_encrypted,
       dek_encrypted,
       expires_at,
       updated_at
     )
     VALUES (
       $1,
       $2,
       $3,
       $4,
       NOW() + make_interval(mins => $5),
       NOW()
     )
     ON CONFLICT (sender_phone_hash) DO UPDATE SET
       state_step = EXCLUDED.state_step,
       draft_payload_encrypted = EXCLUDED.draft_payload_encrypted,
       dek_encrypted = EXCLUDED.dek_encrypted,
       version = conversation_states.version + 1,
       expires_at = EXCLUDED.expires_at,
       updated_at = NOW()
     RETURNING *`,
    [
      input.senderPhoneHash,
      input.stateStep,
      input.draftPayloadEncrypted ?? null,
      input.dekEncrypted ?? null,
      ttlMinutes,
    ]
  );
  return result.rows[0];
}

export async function getActiveConversationState(
  pool: Queryable,
  senderPhoneHash: string
): Promise<ConversationStateRow | null> {
  const result = await pool.query<ConversationStateRow>(
    `SELECT *
     FROM conversation_states
     WHERE sender_phone_hash = $1
       AND expires_at > NOW()`,
    [senderPhoneHash]
  );
  return result.rows[0] ?? null;
}

export async function clearConversationState(
  pool: Queryable,
  senderPhoneHash: string
): Promise<void> {
  await pool.query(
    `DELETE FROM conversation_states
     WHERE sender_phone_hash = $1`,
    [senderPhoneHash]
  );
}
