import { Pool } from 'pg';

/**
 * Advisory-Lock Leader-Elected Lease Reaper Fallback (`EP04-T2` / `#39` / Erratum A.2 #7).
 *
 * Used when managed PostgreSQL providers restrict sub-minute `pg_cron` scheduling.
 * Only one worker pod acquires PostgreSQL advisory lock `440010` per 10-second tick.
 */

export const LEASE_REAPER_ADVISORY_LOCK_KEY = 440010;

export const BOUNDED_LEASE_REAPER_SQL = `
UPDATE scheduled_messages
SET
  status = CASE
    WHEN retry_count + 1 < max_retries THEN 'AWAITING_CONFIRMATION'::scheduled_message_status
    ELSE 'FAILED'::scheduled_message_status
  END,
  retry_count = CASE
    WHEN retry_count < max_retries THEN retry_count + 1
    ELSE retry_count
  END,
  lease_owner = NULL,
  lease_timeout_at = NULL,
  error_code = CASE
    WHEN retry_count + 1 >= max_retries AND error_code IS NULL THEN 'LEASE_RETRIES_EXHAUSTED'
    ELSE error_code
  END,
  updated_at = NOW()
WHERE status = 'DISPATCHING'
  AND lease_timeout_at IS NOT NULL
  AND lease_timeout_at < NOW();
`.trim();

export interface LeaseReaperTickResult {
  acquired: boolean;
  reapedCount: number;
}

export interface ExplainPlanCheckResult {
  usesIndexScan: boolean;
  usesSeqScan: boolean;
  indexNameMatched: boolean;
  executionTimeMs: number;
  planJson: unknown;
}

/**
 * Attempts to acquire PostgreSQL session advisory lock `440010` on a dedicated client,
 * runs the canonical Erratum A.2 #7 bounded Lease Reaper SQL if acquired, and always
 * releases the advisory lock in a `finally` block.
 */
export async function runAdvisoryLockLeaseReaper(pool: Pool): Promise<LeaseReaperTickResult> {
  const client = await pool.connect();
  let acquired = false;

  try {
    const lockRes = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [LEASE_REAPER_ADVISORY_LOCK_KEY]
    );
    acquired = Boolean(lockRes.rows[0]?.locked);

    if (!acquired) {
      return { acquired: false, reapedCount: 0 };
    }

    const updateRes = await client.query(BOUNDED_LEASE_REAPER_SQL);
    return {
      acquired: true,
      reapedCount: updateRes.rowCount ?? 0
    };
  } finally {
    if (acquired) {
      await client
        .query('SELECT pg_advisory_unlock($1)', [LEASE_REAPER_ADVISORY_LOCK_KEY])
        .catch(() => undefined);
    }
    client.release();
  }
}

/**
 * Runs `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` for the Lease Reaper predicate
 * and verifies that PostgreSQL uses `idx_lease_reaper` with zero Seq Scans.
 */
export async function verifyLeaseReaperExplainPlan(pool: Pool): Promise<ExplainPlanCheckResult> {
  const res = await pool.query<{ 'QUERY PLAN': Array<Record<string, unknown>> }>(`
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
    SELECT id FROM scheduled_messages
    WHERE status = 'DISPATCHING'
      AND lease_timeout_at IS NOT NULL
      AND lease_timeout_at < NOW()
  `);

  const planRoot = res.rows[0]?.['QUERY PLAN']?.[0] ?? {};
  const serialized = JSON.stringify(planRoot);
  const executionTimeMs = Number(planRoot['Execution Time'] ?? 0);

  return {
    usesIndexScan: /"Node Type":"(Index Scan|Index Only Scan|Bitmap Index Scan)"/.test(serialized),
    usesSeqScan: /"Node Type":"Seq Scan"/.test(serialized),
    indexNameMatched: serialized.includes('idx_lease_reaper'),
    executionTimeMs,
    planJson: planRoot
  };
}

/**
 * 10-second periodic worker fallback loop using `runAdvisoryLockLeaseReaper`.
 */
export class LeaseReaperFallbackLoop {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly pool: Pool,
    private readonly intervalMs = 10_000,
    private readonly onError?: (err: unknown) => void,
    private readonly onReaped?: (reapedCount: number) => void
  ) {}

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      runAdvisoryLockLeaseReaper(this.pool)
        .then((res) => {
          if (res.reapedCount > 0) {
            this.onReaped?.(res.reapedCount);
          }
        })
        .catch((err) => {
          this.onError?.(err);
        })
        .finally(() => {
          this.running = false;
        });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
