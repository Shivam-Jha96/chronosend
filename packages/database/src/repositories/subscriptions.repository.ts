import { Pool, PoolClient } from 'pg';

type Queryable = Pool | PoolClient;

export type SubscriptionTier = 'FREE' | 'PRO' | 'BUSINESS';

export type SubscriptionStatus =
  | 'ACTIVE'
  | 'TRIALING'
  | 'PAST_DUE'
  | 'CANCELLED'
  | 'INCOMPLETE';

export type ImportBatchStatus = 'PROCESSING' | 'COMPLETED' | 'PARTIAL' | 'FAILED';

export interface UserSubscriptionRow {
  user_id: string;
  tier: SubscriptionTier;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  status: SubscriptionStatus;
  current_period_end: Date | null;
  updated_at: Date;
}

export interface UpsertUserSubscriptionInput {
  userId: string;
  tier: SubscriptionTier;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  status?: SubscriptionStatus;
  currentPeriodEnd?: Date | null;
}

export interface ScheduleImportBatchRow {
  id: string;
  user_id: string;
  total_rows: number;
  accepted_rows: number;
  rejected_rows: number;
  status: ImportBatchStatus;
  created_at: Date;
  updated_at: Date;
}

export async function getUserSubscription(
  pool: Queryable,
  userId: string
): Promise<UserSubscriptionRow | null> {
  const res = await pool.query<UserSubscriptionRow>(
    `SELECT * FROM user_subscriptions WHERE user_id = $1`,
    [userId]
  );
  return res.rows[0] ?? null;
}

export async function getUserSubscriptionTier(
  pool: Queryable,
  userId: string
): Promise<SubscriptionTier> {
  const sub = await getUserSubscription(pool, userId);
  if (!sub || sub.status === 'CANCELLED') {
    return 'FREE';
  }
  return sub.tier;
}

export async function upsertUserSubscription(
  pool: Queryable,
  input: UpsertUserSubscriptionInput
): Promise<UserSubscriptionRow> {
  const res = await pool.query<UserSubscriptionRow>(
    `INSERT INTO user_subscriptions (
       user_id,
       tier,
       stripe_customer_id,
       stripe_subscription_id,
       status,
       current_period_end,
       updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (user_id)
     DO UPDATE SET
       tier = EXCLUDED.tier,
       stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, user_subscriptions.stripe_customer_id),
       stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, user_subscriptions.stripe_subscription_id),
       status = EXCLUDED.status,
       current_period_end = COALESCE(EXCLUDED.current_period_end, user_subscriptions.current_period_end),
       updated_at = NOW()
     RETURNING *`,
    [
      input.userId,
      input.tier,
      input.stripeCustomerId ?? null,
      input.stripeSubscriptionId ?? null,
      input.status ?? 'ACTIVE',
      input.currentPeriodEnd ?? null,
    ]
  );
  return res.rows[0];
}

export async function createScheduleImportBatch(
  pool: Queryable,
  userId: string,
  totalRows: number
): Promise<ScheduleImportBatchRow> {
  const res = await pool.query<ScheduleImportBatchRow>(
    `INSERT INTO schedule_import_batches (user_id, total_rows, status)
     VALUES ($1, $2, 'PROCESSING')
     RETURNING *`,
    [userId, totalRows]
  );
  return res.rows[0];
}

export async function completeScheduleImportBatch(
  pool: Queryable,
  batchId: string,
  userId: string,
  counts: { acceptedRows: number; rejectedRows: number; status?: ImportBatchStatus }
): Promise<ScheduleImportBatchRow | null> {
  const derivedStatus: ImportBatchStatus =
    counts.status ??
    (counts.acceptedRows === 0 && counts.rejectedRows > 0
      ? 'FAILED'
      : counts.rejectedRows > 0
        ? 'PARTIAL'
        : 'COMPLETED');

  const res = await pool.query<ScheduleImportBatchRow>(
    `UPDATE schedule_import_batches
     SET accepted_rows = $3,
         rejected_rows = $4,
         status = $5,
         updated_at = NOW()
     WHERE id = $1 AND user_id = $2
     RETURNING *`,
    [batchId, userId, counts.acceptedRows, counts.rejectedRows, derivedStatus]
  );
  return res.rows[0] ?? null;
}
