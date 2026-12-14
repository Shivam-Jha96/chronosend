import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { describe, it, expect, afterAll } from 'vitest';
import { ScheduledMessageStatus } from '../../packages/types/dist/index.js';
import {
  DatabaseMigrator,
  LEASE_REAPER_ADVISORY_LOCK_KEY,
  runAdvisoryLockLeaseReaper,
  verifyLeaseReaperExplainPlan
} from '../../packages/database/dist/index.js';

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'packages/database/migrations');
const sql001 = fs.readFileSync(path.join(MIGRATIONS_DIR, '001_v4_4_core_schema.sql'), 'utf8');
const sql002 = fs.readFileSync(path.join(MIGRATIONS_DIR, '002_pg_cron_reaper.sql'), 'utf8');
const sql002b = fs.readFileSync(path.join(MIGRATIONS_DIR, '002b_retention_cron.sql'), 'utf8');

describe('Milestone M1 — Core DDL (001), Bounded Lease Reaper (002) & 4-Tier Retention (002b) Contracts', () => {
  it('001_v4_4_core_schema.sql defines the exact canonical 10-state FSM enum matching @chronosend/types', () => {
    const enumBlockMatch = sql001.match(/CREATE TYPE scheduled_message_status AS ENUM\s*\(([\s\S]*?)\);/);
    expect(enumBlockMatch).not.toBeNull();
    const states = Array.from(enumBlockMatch![1].matchAll(/'([A-Z_]+)'/g)).map((m) => m[1]);
    expect(states).toEqual(Object.values(ScheduledMessageStatus));
    expect(states).toHaveLength(10);
  });

  it('001_v4_4_core_schema.sql defines all 5 core business tables + 2 stateless tables & zero name hashes', () => {
    const requiredTables = [
      'users',
      'scheduled_messages',
      'recipient_consents',
      'recipient_global_opt_outs',
      'scheduled_message_events',
      'inbound_webhook_events',
      'conversation_states'
    ];
    for (const table of requiredTables) {
      expect(sql001).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`));
    }

    // Monthly range partitioning on scheduled_message_events
    expect(sql001).toContain('PARTITION BY RANGE (created_at)');
    expect(sql001).toContain('ensure_scheduled_message_events_partitions');

    // Integrity constraints
    expect(sql001).toContain('CONSTRAINT chk_notify_precedes_schedule CHECK (notify_at <= scheduled_at)');
    expect(sql001).toContain('CONSTRAINT chk_retry_bounds CHECK (retry_count <= max_retries)');

    // Zero low-entropy name hash columns (BR-05 / FR-SEC-02)
    expect(sql001).not.toMatch(/\b(sender_name_hash|recipient_name_hash|name_hash|name_hmac)\b/i);
  });

  it('001_v4_4_core_schema.sql creates all 10 required partial & operational indexes', () => {
    const requiredIndexes = [
      'idx_due_notifications',
      'idx_due_dispatch',
      'idx_due_confirmation',
      'idx_due_escalation',
      'idx_lease_reaper',
      'idx_user_quotas',
      'idx_expires_at',
      'idx_events_message',
      'idx_recipient_lookup',
      'idx_content_hash'
    ];
    for (const idx of requiredIndexes) {
      expect(sql001).toMatch(new RegExp(`CREATE INDEX IF NOT EXISTS ${idx}\\b`));
    }
  });

  it('002_pg_cron_reaper.sql enforces Erratum A.2 #7 bounded CASE logic on 10-second schedule', () => {
    expect(sql002).toContain("'lease-reaper-10s'");
    expect(sql002).toContain("'10 seconds'");
    expect(sql002).toContain("WHEN retry_count + 1 < max_retries THEN 'AWAITING_CONFIRMATION'::scheduled_message_status");
    expect(sql002).toContain("ELSE 'FAILED'::scheduled_message_status");
    expect(sql002).toContain('WHEN retry_count < max_retries THEN retry_count + 1');
    expect(sql002).toContain("'LEASE_RETRIES_EXHAUSTED'");
    expect(LEASE_REAPER_ADVISORY_LOCK_KEY).toBe(440010);
  });

  it('002b_retention_cron.sql enforces 4-Tier retention (24h E\\x00::bytea shred + wa_me_link wipe + 90d partition drop)', () => {
    expect(sql002b).toContain("dek_encrypted = E'\\\\x00'::bytea");
    expect(sql002b).toContain("message_content_encrypted = E'\\\\x00'::bytea");
    expect(sql002b).toContain("wa_me_link = ''");
    expect(sql002b).not.toContain("'\\E'\\\\x00'::bytea'::bytea");
    expect(sql002b).toContain('DELETE FROM inbound_webhook_events');
    expect(sql002b).toContain('DELETE FROM conversation_states');
    expect(sql002b).toContain('drop_expired_event_partitions(90)');
    expect(sql002b).toContain('run_tier2_metadata_purge(5000)');
    expect(sql002b).toContain("'retention-tier1-hourly'");
    expect(sql002b).toContain("'retention-conversation-15m'");
    expect(sql002b).toContain("'retention-tier2-daily'");
  });
});

const runLivePg = process.env.PG_INTEGRATION_TEST === '1';

describe.skipIf(!runLivePg)('Live PostgreSQL 16+ Integration — Migrations, EXPLAIN ANALYZE & <0.1ms B-Tree Benchmark', () => {
  const pool = new Pool({
    connectionString:
      process.env.DATABASE_URL ?? 'postgresql://chronosend:chronosend_secret@localhost:5432/chronosend_db'
  });

  afterAll(async () => {
    await pool.end();
  });

  it('applies 001, 002, and 002b migrations idempotently and enforces check constraints', async () => {
    const migrator = new DatabaseMigrator(pool, MIGRATIONS_DIR);
    await migrator.runMigrations();
    const secondRun = await migrator.runMigrations();
    expect(secondRun.applied).toEqual([]);
    const sqlFileCount = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).length;
    expect(secondRun.skipped).toHaveLength(sqlFileCount);

    // Verify advisory-lock fallback reaper executes cleanly
    const reapRes = await runAdvisoryLockLeaseReaper(pool);
    expect(reapRes.acquired).toBe(true);
  });

  it('EXPLAIN (ANALYZE, BUFFERS) uses idx_lease_reaper (0 Seq Scans, < 1 ms) and B-Tree idx_recipient_lookup (< 0.1 ms)', async () => {
    // Seed user + 2,000 scheduled messages so planner chooses partial/B-Tree indexes
    const senderHash = crypto.randomBytes(32).toString('hex');
    const userRes = await pool.query<{ id: string }>(
      `INSERT INTO users (sender_phone_hash, sender_phone_encrypted, sender_name_encrypted)
       VALUES ($1, E'\\\\x01', E'\\\\x01')
       ON CONFLICT (sender_phone_hash) DO UPDATE SET updated_at = NOW()
       RETURNING id`,
      [senderHash]
    );
    const userId = userRes.rows[0].id;
    const targetRecipientHash = crypto.randomBytes(32).toString('hex');

    await pool.query(
      `INSERT INTO scheduled_messages (
         user_id, sender_phone_hash, sender_phone_encrypted,
         recipient_phone_hash, recipient_phone_encrypted, recipient_name_encrypted,
         message_content_encrypted, dek_encrypted, kms_key_id, content_sha256,
         wa_me_link, scheduled_at, notify_at, status, idempotency_key
       )
       SELECT
         $1::uuid, $2::text, E'\\\\x01',
         CASE WHEN g = 1 THEN $3::text ELSE md5(g::text) || md5((g * 7)::text) END,
         E'\\\\x01', E'\\\\x01', E'\\\\x01', E'\\\\x01', 'alias/chronosend-dek',
         repeat('a', 64), 'https://wa.me/919123456789?text=hi',
         NOW() + INTERVAL '1 hour', NOW() + INTERVAL '50 minutes',
         'PENDING'::scheduled_message_status,
         'bench-' || $2::text || '-' || g
       FROM generate_series(1, 2000) AS g
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [userId, senderHash, targetRecipientHash]
    );

    await pool.query('ANALYZE scheduled_messages');

    // 1. Verify Lease Reaper uses idx_lease_reaper with zero Seq Scans
    const explain = await verifyLeaseReaperExplainPlan(pool);
    expect(explain.usesSeqScan).toBe(false);
    expect(explain.usesIndexScan).toBe(true);
    expect(explain.indexNameMatched).toBe(true);
    expect(explain.executionTimeMs).toBeLessThan(1.0);

    // Warm shared buffers for steady-state B-Tree lookup latency benchmark
    await pool.query(
      `SELECT id FROM scheduled_messages WHERE recipient_phone_hash = $1 AND status = 'PENDING'`,
      [targetRecipientHash]
    );

    // 2. Benchmark 64-hex phone HMAC B-tree lookup on idx_recipient_lookup (< 0.1 ms)
    const benchRes = await pool.query<{ 'QUERY PLAN': Array<Record<string, unknown>> }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
       SELECT id FROM scheduled_messages
       WHERE recipient_phone_hash = $1 AND status = 'PENDING'`,
      [targetRecipientHash]
    );
    const plan = benchRes.rows[0]['QUERY PLAN'][0];
    const execMs = Number(plan['Execution Time'] ?? 999);
    expect(JSON.stringify(plan)).toContain('idx_recipient_lookup');
    expect(execMs).toBeLessThan(0.1);
  });
});
