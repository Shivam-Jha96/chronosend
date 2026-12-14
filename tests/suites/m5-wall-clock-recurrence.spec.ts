import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { describe, it, expect, vi } from 'vitest';
import { loadConfig } from '../../packages/config/dist/index.js';
import {
  MAX_FAST_FORWARD_STEPS,
  computeNextOrFastForward,
  isValidRecurrenceRule,
  parseRecurrenceRule,
} from '../../packages/temporal/dist/index.js';
import {
  completeBotRelayAndShred,
  confirmPersonalSend,
  expireUnconfirmedPersonalOnly,
  fastForwardOverdueRecurringSchedules,
  recordBotRelayFailure,
} from '../../packages/database/dist/index.js';

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'packages/database/migrations');
const sql003 = fs.readFileSync(path.join(MIGRATIONS_DIR, '003_m5_wall_clock_recurrence.sql'), 'utf8');
const sql004 = fs.readFileSync(path.join(MIGRATIONS_DIR, '004_m6_platform_sessions.sql'), 'utf8');
const sql005 = fs.readFileSync(path.join(MIGRATIONS_DIR, '005_m7_saas_billing_and_batches.sql'), 'utf8');

function createMockPool(
  handler: (sql: string, params?: unknown[]) => { rows: unknown[]; rowCount?: number }
) {
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => handler(sql, params)),
    release: vi.fn(),
  };
  const pool = {
    query: vi.fn(async (sql: string, params?: unknown[]) => handler(sql, params)),
    connect: vi.fn(async () => client),
  } as unknown as Pool;
  return { pool, client };
}

function makeRecurringRow(overrides: Record<string, unknown> = {}) {
  const scheduledAt = new Date('2026-12-20T09:00:00.000Z');
  return {
    id: 'rec-row-1',
    user_id: 'user-1',
    sender_phone_hash: 'a'.repeat(64),
    sender_phone_encrypted: Buffer.from('sp'),
    recipient_phone_hash: 'b'.repeat(64),
    recipient_phone_encrypted: Buffer.from('rp'),
    recipient_name_encrypted: Buffer.from('rn'),
    message_content_encrypted: Buffer.from('secret-msg'),
    dek_encrypted: Buffer.from('wrapped-dek'),
    kms_key_id: 'alias/chronosend-dek',
    salt_id: 'v1',
    content_sha256: 'c'.repeat(64),
    wa_me_link: 'https://wa.me/15551234567?text=hi',
    scheduled_at: scheduledAt,
    notify_at: new Date(scheduledAt.getTime() - 10 * 60_000),
    notified_at: new Date(scheduledAt.getTime() - 10 * 60_000),
    escalated_at: null,
    dispatched_at: null,
    personal_send_confirmed_at: null,
    sender_timezone: 'UTC',
    expires_at: new Date(scheduledAt.getTime() + 90 * 24 * 3_600_000),
    dispatch_mode: 'HYBRID',
    auto_fallback: true,
    fallback_reason: null,
    status: 'DISPATCHING',
    version: 3,
    lease_timeout_at: new Date(Date.now() + 30_000),
    lease_owner: 'worker-1',
    next_retry_at: null,
    retry_count: 0,
    max_retries: 3,
    idempotency_key: 'base-key-1',
    base_idempotency_key: 'base-key-1',
    meta_message_id: 'wamid.old',
    fbtrace_id: null,
    error_code: null,
    error_message: null,
    consent_status: 'OPTED_IN',
    consent_proof_at: null,
    template_name: 'scheduled_relay_v1',
    template_language: 'en_US',
    recurrence_rule: 'FREQ=DAILY',
    anchor_day_of_month: 20,
    wall_clock_hour: 9,
    wall_clock_minute: 0,
    occurrence_index: 0,
    max_occurrences: null,
    recurrence_until_at: null,
    last_executed_at: null,
    channel_id: 'whatsapp-cloud-api',
    platform_session_id: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  };
}

describe('Milestone M5 — Feature Flag & Temporal Parser Security (T-M5-01)', () => {
  it('parses ENABLE_PHASE2_RECURRENCE safely from env strings (never z.coerce.boolean)', () => {
    expect(loadConfig({ ENABLE_PHASE2_RECURRENCE: 'false' }).ENABLE_PHASE2_RECURRENCE).toBe(false);
    expect(loadConfig({ ENABLE_PHASE2_RECURRENCE: 'FALSE' }).ENABLE_PHASE2_RECURRENCE).toBe(false);
    expect(loadConfig({ ENABLE_PHASE2_RECURRENCE: 'true' }).ENABLE_PHASE2_RECURRENCE).toBe(true);
    expect(loadConfig({}).ENABLE_PHASE2_RECURRENCE).toBe(false);
  });

  it('rejects malformed RRULEs and INTERVAL=0 / oversized intervals', () => {
    expect(isValidRecurrenceRule('daily')).toBe(true);
    expect(isValidRecurrenceRule('weekdays')).toBe(true);
    expect(isValidRecurrenceRule('FREQ=DAILY;INTERVAL=0')).toBe(false);
    expect(isValidRecurrenceRule('FREQ=DAILY;INTERVAL=366')).toBe(false);
    expect(isValidRecurrenceRule('FREQ=WEEKLY;BYDAY=XX')).toBe(false);
    expect(isValidRecurrenceRule('FREQ=MONTHLY;BYMONTHDAY=32')).toBe(false);
    expect(isValidRecurrenceRule('FREQ=DAILY;COUNT=1001')).toBe(false);
    expect(parseRecurrenceRule('hourly').canonical).toBe('FREQ=HOURLY');
  });

  it('guards against infinite fast-forward loops with MAX_FAST_FORWARD_STEPS = 10_000 (T-M5-01)', () => {
    expect(MAX_FAST_FORWARD_STEPS).toBe(10_000);
    expect(() =>
      computeNextOrFastForward({
        currentScheduledAt: new Date('2020-01-01T00:00:00.000Z'),
        rule: 'FREQ=HOURLY',
        timeZone: 'UTC',
        anchorDayOfMonth: 1,
        wallClockHour: 0,
        wallClockMinute: 0,
        currentOccurrenceIndex: 0,
        now: new Date('2026-12-14T00:00:00.000Z'),
      })
    ).toThrow(/MAX_FAST_FORWARD_STEPS/);
  });
});

describe('Milestone M5 — DDL Contract Checks for Migrations 003, 004, and 005', () => {
  it('003_m5_wall_clock_recurrence.sql adds recurrence columns, event_type, and preserves 10-state enum', () => {
    expect(sql003).not.toMatch(/ALTER TYPE scheduled_message_status/i);
    expect(sql003).not.toMatch(/\b(sender_name_hash|recipient_name_hash|name_hash|name_hmac)\b/i);
    expect(sql003).toContain('recurrence_rule');
    expect(sql003).toContain('anchor_day_of_month');
    expect(sql003).toContain('wall_clock_hour');
    expect(sql003).toContain('wall_clock_minute');
    expect(sql003).toContain('occurrence_index');
    expect(sql003).toContain('max_occurrences');
    expect(sql003).toContain('recurrence_until_at');
    expect(sql003).toContain('last_executed_at');
    expect(sql003).toContain('base_idempotency_key');
    expect(sql003).toContain('event_type VARCHAR(32) NOT NULL DEFAULT \'STATE_TRANSITION\'');
    expect(sql003).toContain('idx_active_recurring_due');
    expect(sql003).toContain('chk_recurrence_anchor_bounds');
    expect(sql003).toContain('chk_recurrence_wall_clock_bounds');
    expect(sql003).toContain('chk_recurrence_occurrence_nonneg');
  });

  it('004_m6_platform_sessions.sql creates KMS-enveloped user_platform_sessions & routing columns', () => {
    expect(sql004).toContain('CREATE TABLE IF NOT EXISTS user_platform_sessions');
    expect(sql004).toContain('credentials_encrypted BYTEA NOT NULL');
    expect(sql004).toContain('dek_encrypted BYTEA NOT NULL');
    expect(sql004).toContain('kms_key_id VARCHAR(128) NOT NULL');
    expect(sql004).toContain('UNIQUE (channel_id, account_identifier)');
    expect(sql004).toContain("DEFAULT 'whatsapp-cloud-api'");
    expect(sql004).toContain('platform_session_id UUID REFERENCES user_platform_sessions(id)');
    expect(sql004).not.toMatch(/\b(sender_name_hash|recipient_name_hash|name_hash|name_hmac)\b/i);
  });

  it('005_m7_saas_billing_and_batches.sql creates user_subscriptions and schedule_import_batches', () => {
    expect(sql005).toContain('CREATE TABLE IF NOT EXISTS user_subscriptions');
    expect(sql005).toContain("tier IN ('FREE', 'PRO', 'BUSINESS')");
    expect(sql005).toContain('stripe_customer_id VARCHAR(128) UNIQUE');
    expect(sql005).toContain('stripe_subscription_id VARCHAR(128) UNIQUE');
    expect(sql005).toContain('CREATE TABLE IF NOT EXISTS schedule_import_batches');
    expect(sql005).not.toMatch(/\b(sender_name_hash|recipient_name_hash|name_hash|name_hmac)\b/i);
  });
});

describe('Milestone M5 — Single-Active-Row CAS Transitions, Rotation & Survival (FR-REC-01..04)', () => {
  it('advances recurring Bot Relay row in-place, rotates idempotency_key, resets meta_message_id, and preserves ciphertext', async () => {
    const row = makeRecurringRow({
      scheduled_at: new Date(Date.now() + 2 * 3_600_000),
      occurrence_index: 0,
      base_idempotency_key: 'series-alpha',
      idempotency_key: 'series-alpha',
      meta_message_id: 'wamid.occ0',
    });

    const { pool, client } = createMockPool((sql, params) => {
      if (sql.includes('UPDATE scheduled_messages') && sql.includes('recurrence_rule IS NULL')) {
        return { rows: [] };
      }
      if (sql.includes('SELECT *') && sql.includes('recurrence_rule IS NOT NULL')) {
        return { rows: [row] };
      }
      if (sql.includes('UPDATE scheduled_messages') && sql.includes('base_idempotency_key = $6')) {
        return {
          rows: [
            {
              ...row,
              status: params?.[1],
              scheduled_at: params?.[2],
              occurrence_index: params?.[4],
              base_idempotency_key: params?.[5],
              idempotency_key: params?.[6],
              meta_message_id: null,
              expires_at: params?.[7],
              version: row.version + 1,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const res = await completeBotRelayAndShred(pool, {
      messageId: row.id,
      workerId: 'worker-1',
      metaMessageId: 'wamid.occ0',
    });

    expect(res).not.toBeNull();
    expect(res!.status).toBe('PENDING');
    expect(res!.occurrence_index).toBe(1);
    expect(res!.idempotency_key).toBe('series-alpha:occ:1');
    expect(res!.meta_message_id).toBeNull();

    const advanceCall = client.query.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes('base_idempotency_key = $6')
    );
    expect(advanceCall).toBeDefined();
    expect(advanceCall![0]).toContain('meta_message_id = NULL');
    expect(advanceCall![0]).not.toContain("dek_encrypted = E'\\x00'::bytea");

    const advEventCall = client.query.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes("'RECURRENCE_ADVANCED'")
    );
    expect(advEventCall).toBeDefined();
  });

  it('finalizes and immediately crypto-shreds when recurring Bot Relay reaches COUNT', async () => {
    const row = makeRecurringRow({
      occurrence_index: 2,
      max_occurrences: 3,
      recurrence_rule: 'FREQ=DAILY;COUNT=3',
    });

    const { pool, client } = createMockPool((sql, params) => {
      if (sql.includes('UPDATE scheduled_messages') && sql.includes('recurrence_rule IS NULL')) {
        return { rows: [] };
      }
      if (sql.includes('SELECT *') && sql.includes('recurrence_rule IS NOT NULL')) {
        return { rows: [row] };
      }
      if (sql.includes('UPDATE scheduled_messages') && sql.includes('dek_encrypted = CASE WHEN $4::boolean')) {
        return {
          rows: [
            {
              ...row,
              status: params?.[1],
              dek_encrypted: Buffer.from([0]),
              message_content_encrypted: Buffer.from([0]),
              wa_me_link: '',
              version: row.version + 1,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const res = await completeBotRelayAndShred(pool, {
      messageId: row.id,
      workerId: 'worker-1',
      metaMessageId: 'wamid.final',
    });

    expect(res?.status).toBe('SENT_VIA_BOT');
    expect(res?.wa_me_link).toBe('');
    const completedEvent = client.query.mock.calls.find(
      (c) => typeof c[0] === 'string' && c[0].includes("'SERIES_COMPLETED'")
    );
    expect(completedEvent).toBeDefined();
  });

  it('advances recurring schedule in-place on confirmPersonalSend', async () => {
    const row = makeRecurringRow({
      status: 'AWAITING_CONFIRMATION',
      scheduled_at: new Date(Date.now() + 3_600_000),
      occurrence_index: 0,
      base_idempotency_key: 'personal-ser',
    });

    const { pool, client } = createMockPool((sql, params) => {
      if (sql.includes('WITH target AS') && sql.includes('recurrence_rule IS NULL')) {
        return { rows: [] };
      }
      if (sql.includes('SELECT *') && sql.includes('recurrence_rule IS NOT NULL')) {
        return { rows: [row] };
      }
      if (sql.includes('base_idempotency_key = $6')) {
        return {
          rows: [
            {
              ...row,
              status: params?.[1],
              occurrence_index: params?.[4],
              idempotency_key: params?.[6],
              meta_message_id: null,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const res = await confirmPersonalSend(pool, row.id, row.user_id);
    expect(res?.status).toBe('PENDING');
    expect(res?.idempotency_key).toBe('personal-ser:occ:1');
    expect(client.query).toHaveBeenCalledWith('COMMIT');
  });

  it('survives transient max_retries exhaustion by emitting MISFIRED and advancing recurring series', async () => {
    const row = makeRecurringRow({
      retry_count: 2,
      max_retries: 3,
      scheduled_at: new Date(Date.now() + 3_600_000),
    });

    const { pool, client } = createMockPool((sql, params) => {
      if (sql.includes('SELECT *') && sql.includes('retry_count + 1 >= max_retries')) {
        return { rows: [row] };
      }
      if (sql.includes('base_idempotency_key = $6')) {
        return {
          rows: [
            {
              ...row,
              status: params?.[1],
              occurrence_index: params?.[4],
              idempotency_key: params?.[6],
              retry_count: 0,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const res = await recordBotRelayFailure(pool, {
      messageId: row.id,
      workerId: 'worker-1',
      errorCode: '503',
      errorMessage: 'Meta temporarily unavailable',
      permanent: false,
    });

    expect(res?.status).toBe('PENDING');
    expect(res?.retry_count).toBe(0);
    const misfiredCall = client.query.mock.calls.find(
      (c) =>
        typeof c[0] === 'string' &&
        (c[0].includes("'MISFIRED'") || (Array.isArray(c[1]) && c[1][6] === 'MISFIRED'))
    );
    expect(misfiredCall).toBeDefined();
  });

  it('emits MISFIRED and advances recurring personal-only row at T+10m expiry', async () => {
    const row = makeRecurringRow({
      status: 'AWAITING_CONFIRMATION',
      auto_fallback: false,
      scheduled_at: new Date(Date.now() + 3_600_000),
    });

    const { pool, client } = createMockPool((sql, params) => {
      if (sql.includes('WITH due AS')) {
        return { rows: [] };
      }
      if (sql.includes('SELECT *') && sql.includes('auto_fallback = FALSE')) {
        return { rows: [row] };
      }
      if (sql.includes('base_idempotency_key = $6')) {
        return {
          rows: [
            {
              ...row,
              status: params?.[1],
              occurrence_index: params?.[4],
              idempotency_key: params?.[6],
            },
          ],
        };
      }
      return { rows: [] };
    });

    const expired = await expireUnconfirmedPersonalOnly(pool, 10);
    expect(expired).toHaveLength(1);
    expect(expired[0].status).toBe('PENDING');
    const misfiredEvent = client.query.mock.calls.find(
      (c) =>
        typeof c[0] === 'string' &&
        (c[0].includes("'MISFIRED'") || (Array.isArray(c[1]) && c[1][6] === 'MISFIRED'))
    );
    expect(misfiredEvent).toBeDefined();
  });

  it('fast-forwards 4h overdue hourly recurring series on reboot and logs MISFIRED events', async () => {
    const now = new Date('2026-11-26T10:15:00.000Z');
    const row = makeRecurringRow({
      status: 'PENDING',
      recurrence_rule: 'FREQ=HOURLY',
      scheduled_at: new Date('2026-11-26T06:00:00.000Z'),
      occurrence_index: 0,
      base_idempotency_key: 'hourly-ser',
    });

    const { pool, client } = createMockPool((sql, params) => {
      if (sql.includes("error_code = 'LEASE_RETRIES_EXHAUSTED'")) {
        return { rows: [row] };
      }
      if (sql.includes('base_idempotency_key = $6')) {
        return {
          rows: [
            {
              ...row,
              status: params?.[1],
              scheduled_at: params?.[2],
              occurrence_index: params?.[4],
              idempotency_key: params?.[6],
            },
          ],
        };
      }
      return { rows: [] };
    });

    const sweep = await fastForwardOverdueRecurringSchedules(pool, 25, now);
    expect(sweep.fastForwardedCount).toBe(1);
    // 1 current misfired (06:00) + 4 skipped slots (07:00, 08:00, 09:00, 10:00)
    expect(sweep.misfiredCount).toBe(5);
    expect(sweep.completedCount).toBe(0);

    const misfiredInserts = client.query.mock.calls.filter(
      (c) =>
        typeof c[0] === 'string' &&
        (c[0].includes("'MISFIRED'") || (Array.isArray(c[1]) && c[1][6] === 'MISFIRED'))
    );
    expect(misfiredInserts).toHaveLength(5);
  });
});
