import { Pool, PoolClient } from 'pg';

type Queryable = Pool | PoolClient;

export type PlatformSessionStatus =
  | 'ACTIVE'
  | 'PENDING_PAIRING'
  | 'DISCONNECTED'
  | 'REVOKED'
  | 'ERROR';

export interface UserPlatformSessionRow {
  id: string;
  user_id: string;
  channel_id: string;
  account_identifier: string;
  credentials_encrypted: Buffer;
  dek_encrypted: Buffer;
  kms_key_id: string;
  status: PlatformSessionStatus;
  metadata: Record<string, unknown>;
  last_health_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface UpsertPlatformSessionInput {
  userId: string;
  channelId: string;
  accountIdentifier: string;
  credentialsEncrypted: Buffer;
  dekEncrypted: Buffer;
  kmsKeyId: string;
  status?: PlatformSessionStatus;
  metadata?: Record<string, unknown>;
}

export async function upsertPlatformSession(
  pool: Queryable,
  input: UpsertPlatformSessionInput
): Promise<UserPlatformSessionRow> {
  const result = await pool.query<UserPlatformSessionRow>(
    `INSERT INTO user_platform_sessions (
       user_id,
       channel_id,
       account_identifier,
       credentials_encrypted,
       dek_encrypted,
       kms_key_id,
       status,
       metadata,
       last_health_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, NOW())
     ON CONFLICT (channel_id, account_identifier)
     DO UPDATE SET
       credentials_encrypted = EXCLUDED.credentials_encrypted,
       dek_encrypted = EXCLUDED.dek_encrypted,
       kms_key_id = EXCLUDED.kms_key_id,
       status = EXCLUDED.status,
       metadata = EXCLUDED.metadata,
       last_health_at = NOW(),
       updated_at = NOW()
     WHERE user_platform_sessions.user_id = EXCLUDED.user_id
     RETURNING *`,
    [
      input.userId,
      input.channelId,
      input.accountIdentifier,
      input.credentialsEncrypted,
      input.dekEncrypted,
      input.kmsKeyId,
      input.status ?? 'ACTIVE',
      JSON.stringify(input.metadata ?? {}),
    ]
  );

  if (!result.rows[0]) {
    throw new Error(
      `Platform account ${input.channelId}:${input.accountIdentifier} is already bound to another user`
    );
  }
  return result.rows[0];
}

export async function listPlatformSessionsForUser(
  pool: Queryable,
  userId: string,
  channelId?: string
): Promise<UserPlatformSessionRow[]> {
  if (channelId) {
    const res = await pool.query<UserPlatformSessionRow>(
      `SELECT *
       FROM user_platform_sessions
       WHERE user_id = $1 AND channel_id = $2
       ORDER BY created_at DESC`,
      [userId, channelId]
    );
    return res.rows;
  }

  const res = await pool.query<UserPlatformSessionRow>(
    `SELECT *
     FROM user_platform_sessions
     WHERE user_id = $1
     ORDER BY channel_id ASC, created_at DESC`,
    [userId]
  );
  return res.rows;
}

export async function getPlatformSessionByIdForUser(
  pool: Queryable,
  sessionId: string,
  userId: string
): Promise<UserPlatformSessionRow | null> {
  const res = await pool.query<UserPlatformSessionRow>(
    `SELECT *
     FROM user_platform_sessions
     WHERE id = $1 AND user_id = $2`,
    [sessionId, userId]
  );
  return res.rows[0] ?? null;
}

export async function updatePlatformSessionStatus(
  pool: Queryable,
  sessionId: string,
  userId: string,
  status: PlatformSessionStatus,
  metadata?: Record<string, unknown>
): Promise<UserPlatformSessionRow | null> {
  const res = await pool.query<UserPlatformSessionRow>(
    `UPDATE user_platform_sessions
     SET status = $3,
         metadata = COALESCE($4::jsonb, metadata),
         last_health_at = NOW(),
         updated_at = NOW()
     WHERE id = $1 AND user_id = $2
     RETURNING *`,
    [sessionId, userId, status, metadata ? JSON.stringify(metadata) : null]
  );
  return res.rows[0] ?? null;
}
