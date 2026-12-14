import { Pool, PoolClient } from 'pg';

type Queryable = Pool | PoolClient;

export interface UserRow {
  id: string;
  sender_phone_hash: string;
  sender_phone_encrypted: Buffer;
  sender_name_encrypted: Buffer;
  timezone: string;
  monthly_quota_period: string;
  monthly_scheduled_count: number;
  rolling_24h_scheduled_count: number;
  is_circuit_breaker_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface UpsertUserInput {
  senderPhoneHash: string;
  senderPhoneEncrypted: Buffer;
  senderNameEncrypted: Buffer;
  timezone?: string;
  /** When true, existing users keep their stored display name on conflict (e.g. custom NAME or prior WhatsApp profile name). */
  preserveExistingName?: boolean;
}

const E164_TIMEZONE_PREFIXES: Array<[string, string]> = [
  ['+971', 'Asia/Dubai'],
  ['+91', 'Asia/Kolkata'],
  ['+44', 'Europe/London'],
  ['+1', 'America/New_York'],
];

/**
 * Infers an IANA timezone from a canonical E.164 phone number prefix.
 * Defaults to 'Asia/Kolkata' when no known prefix matches.
 */
export function inferTimezoneFromE164(e164: string): string {
  const normalized = e164.trim();
  for (const [prefix, tz] of E164_TIMEZONE_PREFIXES) {
    if (normalized.startsWith(prefix)) {
      return tz;
    }
  }
  return 'Asia/Kolkata';
}

export async function upsertUserFromWebhook(
  pool: Queryable,
  input: UpsertUserInput
): Promise<UserRow> {
  const timezone = input.timezone ?? 'Asia/Kolkata';
  const preserveExistingName = input.preserveExistingName ?? false;
  const result = await pool.query<UserRow>(
    `INSERT INTO users (
       sender_phone_hash,
       sender_phone_encrypted,
       sender_name_encrypted,
       timezone
     )
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (sender_phone_hash) DO UPDATE SET
       sender_phone_encrypted = EXCLUDED.sender_phone_encrypted,
       sender_name_encrypted = CASE
         WHEN $5::boolean THEN users.sender_name_encrypted
         ELSE EXCLUDED.sender_name_encrypted
       END,
       updated_at = NOW()
     RETURNING *`,
    [
      input.senderPhoneHash,
      input.senderPhoneEncrypted,
      input.senderNameEncrypted,
      timezone,
      preserveExistingName,
    ]
  );
  return result.rows[0];
}

export async function findUserByPhoneHash(
  pool: Queryable,
  senderPhoneHash: string
): Promise<UserRow | null> {
  const result = await pool.query<UserRow>(
    `SELECT * FROM users WHERE sender_phone_hash = $1`,
    [senderPhoneHash]
  );
  return result.rows[0] ?? null;
}

export async function findUserById(
  pool: Queryable,
  userId: string
): Promise<UserRow | null> {
  const result = await pool.query<UserRow>(
    `SELECT * FROM users WHERE id = $1`,
    [userId]
  );
  return result.rows[0] ?? null;
}

export async function updateUserDisplayName(
  pool: Queryable,
  senderPhoneHash: string,
  senderNameEncrypted: Buffer
): Promise<UserRow | null> {
  const result = await pool.query<UserRow>(
    `UPDATE users
     SET sender_name_encrypted = $2,
         updated_at = NOW()
     WHERE sender_phone_hash = $1
     RETURNING *`,
    [senderPhoneHash, senderNameEncrypted]
  );
  return result.rows[0] ?? null;
}

export async function updateUserTimezone(
  pool: Queryable,
  senderPhoneHash: string,
  timezone: string
): Promise<UserRow | null> {
  const result = await pool.query<UserRow>(
    `UPDATE users
     SET timezone = $2,
         updated_at = NOW()
     WHERE sender_phone_hash = $1
     RETURNING *`,
    [senderPhoneHash, timezone]
  );
  return result.rows[0] ?? null;
}

export async function setGlobalCircuitBreaker(
  pool: Queryable,
  active: boolean
): Promise<number> {
  const result = await pool.query(
    `UPDATE users
     SET is_circuit_breaker_active = $1,
         updated_at = NOW()`,
    [active]
  );
  return result.rowCount ?? 0;
}

export async function isGlobalCircuitBreakerActive(
  pool: Queryable
): Promise<boolean> {
  const result = await pool.query<{ active: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM users WHERE is_circuit_breaker_active = TRUE
     ) AS active`
  );
  return result.rows[0]?.active ?? false;
}

export async function getUsersWithActiveAutoFallback(
  pool: Queryable
): Promise<UserRow[]> {
  const result = await pool.query<UserRow>(
    `SELECT DISTINCT u.*
     FROM users u
     INNER JOIN scheduled_messages sm ON sm.user_id = u.id
     WHERE sm.auto_fallback = TRUE
       AND sm.status IN ('PENDING', 'NOTIFIED', 'FAST_TRACK', 'AWAITING_CONFIRMATION')`
  );
  return result.rows;
}

export async function incrementMonthlyQuota(
  pool: Queryable,
  userId: string
): Promise<UserRow | null> {
  const result = await pool.query<UserRow>(
    `UPDATE users
     SET monthly_scheduled_count = CASE
           WHEN monthly_quota_period = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
             THEN monthly_scheduled_count + 1
           ELSE 1
         END,
         monthly_quota_period = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM'),
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [userId]
  );
  return result.rows[0] ?? null;
}
