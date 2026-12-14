import { describe, it, expect, vi } from 'vitest';
import type { Pool } from 'pg';
import {
  BOUNDED_LEASE_REAPER_SQL,
  DatabaseMigrator,
  LEASE_REAPER_ADVISORY_LOCK_KEY,
  loadMigrationFiles,
  runAdvisoryLockLeaseReaper
} from '../src/index.js';

const EXPECTED_ORDERED_MIGRATIONS = [
  '001_v4_4_core_schema.sql',
  '002_pg_cron_reaper.sql',
  '002b_retention_cron.sql',
  '003_m5_wall_clock_recurrence.sql',
  '004_m6_platform_sessions.sql',
  '005_m7_saas_billing_and_batches.sql'
];

describe('@chronosend/database — Migrator & Advisory-Lock Lease Reaper Unit Tests', () => {
  it('loads ordered SQL migrations (001 through 005) with deterministic SHA-256 checksums', () => {
    const migrations = loadMigrationFiles();
    const ids = migrations.map((m) => m.id);
    expect(ids).toEqual(EXPECTED_ORDERED_MIGRATIONS);
    for (const m of migrations) {
      expect(m.checksum).toMatch(/^[0-9a-f]{64}$/);
      expect(m.sql.length).toBeGreaterThan(100);
    }
  });

  it('DatabaseMigrator applies pending migrations transactionally and skips already applied ones', async () => {
    const appliedLedger = new Map<string, string>();
    const queries: string[] = [];

    const mockClient = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        queries.push(sql.trim());
        if (sql.includes('SELECT id, checksum FROM schema_migrations')) {
          return {
            rows: Array.from(appliedLedger.entries()).map(([id, checksum]) => ({ id, checksum }))
          };
        }
        if (sql.startsWith('INSERT INTO schema_migrations') && params) {
          appliedLedger.set(String(params[0]), String(params[1]));
        }
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn()
    };

    const mockPool = { connect: vi.fn(async () => mockClient) } as unknown as Pool;
    const migrator = new DatabaseMigrator(mockPool);

    const firstRun = await migrator.runMigrations();
    expect(firstRun.applied).toEqual(EXPECTED_ORDERED_MIGRATIONS);
    expect(firstRun.skipped).toEqual([]);

    const secondRun = await migrator.runMigrations();
    expect(secondRun.applied).toEqual([]);
    expect(secondRun.skipped).toEqual(EXPECTED_ORDERED_MIGRATIONS);
    expect(mockClient.release).toHaveBeenCalledTimes(2);
  });

  it('runAdvisoryLockLeaseReaper acquires lock 440010, runs bounded SQL, and always unlocks', async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const mockClient = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        calls.push({ sql: sql.trim(), params });
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
        if (sql.includes('UPDATE scheduled_messages')) return { rows: [], rowCount: 4 };
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn()
    };

    const mockPool = { connect: vi.fn(async () => mockClient) } as unknown as Pool;
    const res = await runAdvisoryLockLeaseReaper(mockPool);

    expect(res).toEqual({ acquired: true, reapedCount: 4 });
    expect(calls[0].params).toEqual([LEASE_REAPER_ADVISORY_LOCK_KEY]);
    expect(calls[1].sql).toBe(BOUNDED_LEASE_REAPER_SQL);
    expect(calls[2].sql).toContain('pg_advisory_unlock');
    expect(calls[2].params).toEqual([440010]);
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });

  it('runAdvisoryLockLeaseReaper skips UPDATE cleanly when lock 440010 is held by another worker', async () => {
    const mockClient = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: false }], rowCount: 1 };
        throw new Error(`Unexpected query when lock not acquired: ${sql}`);
      }),
      release: vi.fn()
    };

    const mockPool = { connect: vi.fn(async () => mockClient) } as unknown as Pool;
    const res = await runAdvisoryLockLeaseReaper(mockPool);

    expect(res).toEqual({ acquired: false, reapedCount: 0 });
    expect(mockClient.query).toHaveBeenCalledTimes(1);
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });
});
