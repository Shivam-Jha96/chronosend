import { describe, it, expect, vi } from 'vitest';
import { Pool } from 'pg';
import {
  inferTimezoneFromE164,
  upsertUserFromWebhook,
  tryRecordInboundWebhookEvent,
  upsertConversationState,
  getConsentState,
  executeTier1PerSenderOptOutTx,
  executeTier2GlobalOptOutTx,
  createScheduledMessage,
  claimBotRelayCasLease,
  completeBotRelayAndShred,
  recordBotRelayFailure,
} from '../src/index.js';

function createMockPool(
  queryImpl: (sql: string, params?: unknown[]) => { rows: unknown[]; rowCount?: number }
) {
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => queryImpl(sql, params)),
    release: vi.fn(),
  };
  const pool = {
    query: vi.fn(async (sql: string, params?: unknown[]) => queryImpl(sql, params)),
    connect: vi.fn(async () => client),
  } as unknown as Pool;

  return { pool, client };
}

describe('users.repository', () => {
  it('infers timezone from E.164 prefix with Asia/Kolkata default', () => {
    expect(inferTimezoneFromE164('+919876543210')).toBe('Asia/Kolkata');
    expect(inferTimezoneFromE164('+971501234567')).toBe('Asia/Dubai');
    expect(inferTimezoneFromE164('+447911123456')).toBe('Europe/London');
    expect(inferTimezoneFromE164('+14155552671')).toBe('America/New_York');
    expect(inferTimezoneFromE164('+33612345678')).toBe('Asia/Kolkata');
  });

  it('upserts user from webhook', async () => {
    const { pool } = createMockPool(() => ({
      rows: [{ id: 'u1', sender_phone_hash: 'hash1' }],
      rowCount: 1,
    }));

    const user = await upsertUserFromWebhook(pool, {
      senderPhoneHash: 'hash1',
      senderPhoneEncrypted: Buffer.from('enc-phone'),
      senderNameEncrypted: Buffer.from('enc-name'),
      timezone: 'Asia/Kolkata',
    });

    expect(user.id).toBe('u1');
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO users'),
      expect.any(Array)
    );
  });
});

describe('webhook-events.repository', () => {
  it('returns true on new webhook event and false on duplicate', async () => {
    const { pool: newPool } = createMockPool(() => ({
      rows: [{ webhook_event_id: 'evt-1' }],
      rowCount: 1,
    }));
    expect(
      await tryRecordInboundWebhookEvent(newPool, {
        webhookEventId: 'evt-1',
        eventType: 'messages',
        payloadSha256: 'a'.repeat(64),
      })
    ).toBe(true);

    const { pool: dupPool } = createMockPool(() => ({ rows: [], rowCount: 0 }));
    expect(
      await tryRecordInboundWebhookEvent(dupPool, {
        webhookEventId: 'evt-1',
        eventType: 'messages',
        payloadSha256: 'a'.repeat(64),
      })
    ).toBe(false);
  });
});

describe('conversation-states.repository', () => {
  it('upserts conversation state with default 15m TTL', async () => {
    const { pool } = createMockPool(() => ({
      rows: [{ sender_phone_hash: 'h1', state_step: 'AWAITING_TIME', version: 1 }],
      rowCount: 1,
    }));

    const state = await upsertConversationState(pool, {
      senderPhoneHash: 'h1',
      stateStep: 'AWAITING_TIME',
    });

    expect(state.state_step).toBe('AWAITING_TIME');
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('make_interval(mins => $5)'),
      ['h1', 'AWAITING_TIME', null, null, 15]
    );
  });
});

describe('consents.repository', () => {
  it('checks global opt-outs before per-sender consents', async () => {
    const { pool } = createMockPool((sql) => {
      if (sql.includes('recipient_global_opt_outs')) {
        return { rows: [{ exists: true }] };
      }
      return { rows: [] };
    });

    expect(await getConsentState(pool, 'alice', 'bob')).toBe('OPTED_OUT');
  });

  it('commits Tier 1 opt-out transaction and rolls back on error', async () => {
    const { pool, client } = createMockPool((sql) => {
      if (sql.includes('WITH target AS')) {
        return {
          rows: [
            {
              id: 'm1',
              user_id: 'u1',
              sender_phone_encrypted: Buffer.from('p'),
              recipient_name_encrypted: Buffer.from('n'),
              scheduled_at: new Date(),
              sender_timezone: 'Asia/Kolkata',
              version: 2,
              from_status: 'PENDING',
            },
          ],
        };
      }
      return { rows: [] };
    });

    const cancelled = await executeTier1PerSenderOptOutTx(pool, {
      senderPhoneHash: 'alice',
      recipientPhoneHash: 'bob',
    });

    expect(cancelled).toHaveLength(1);
    expect(client.query).toHaveBeenCalledWith('BEGIN');
    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(client.release).toHaveBeenCalled();

    const { pool: errPool, client: errClient } = createMockPool((sql) => {
      if (sql.includes('UPDATE recipient_consents')) {
        throw new Error('db failure');
      }
      return { rows: [] };
    });

    await expect(
      executeTier2GlobalOptOutTx(errPool, {
        recipientPhoneHash: 'bob',
        source: 'INBOUND_STOP',
      })
    ).rejects.toThrow('db failure');
    expect(errClient.query).toHaveBeenCalledWith('ROLLBACK');
    expect(errClient.release).toHaveBeenCalled();
  });
});

describe('schedules.repository', () => {
  it('creates FAST_TRACK schedule when scheduledAt is < 10 minutes away', async () => {
    const { pool, client } = createMockPool((sql) => {
      if (sql.includes('INSERT INTO scheduled_messages')) {
        return {
          rows: [{ id: 'sm-1', status: 'FAST_TRACK', version: 1 }],
        };
      }
      return { rows: [] };
    });

    const row = await createScheduledMessage(pool, {
      userId: 'u1',
      senderPhoneHash: 's1',
      senderPhoneEncrypted: Buffer.from('sp'),
      recipientPhoneHash: 'r1',
      recipientPhoneEncrypted: Buffer.from('rp'),
      recipientNameEncrypted: Buffer.from('rn'),
      messageContentEncrypted: Buffer.from('mc'),
      dekEncrypted: Buffer.from('dek'),
      kmsKeyId: 'kms-1',
      contentSha256: 'b'.repeat(64),
      waMeLink: 'https://wa.me/919876543210?text=hi',
      scheduledAt: new Date(Date.now() + 2 * 60 * 1000),
      senderTimezone: 'Asia/Kolkata',
      idempotencyKey: 'idem-1',
    });

    expect(row.status).toBe('FAST_TRACK');
    expect(client.query).toHaveBeenCalledWith('BEGIN');
    expect(client.query).toHaveBeenCalledWith('COMMIT');
  });
});

describe('hybrid-engine.repository', () => {
  it('enforces v4.4 CAS predicates and Erratum A.2 #4 users join', async () => {
    const { pool } = createMockPool(() => ({
      rows: [
        {
          id: 'sm-1',
          status: 'DISPATCHING',
          version: 4,
          sender_name_encrypted: Buffer.from('sn'),
          sender_phone_encrypted: Buffer.from('sp'),
          is_circuit_breaker_active: false,
        },
      ],
    }));

    const claimed = await claimBotRelayCasLease(pool, {
      messageId: 'sm-1',
      expectedVersion: 3,
      workerId: 'worker-1',
    });

    expect(claimed?.is_circuit_breaker_active).toBe(false);
    const sql = (pool.query as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(sql).toContain("sm.status = 'AWAITING_CONFIRMATION'");
    expect(sql).toContain('sm.personal_send_confirmed_at IS NULL');
    expect(sql).toContain('sm.auto_fallback = TRUE');
    expect(sql).toContain('sm.retry_count < sm.max_retries');
    expect(sql).toContain('NOT EXISTS');
    expect(sql).toContain('recipient_global_opt_outs');
    expect(sql).toContain('INNER JOIN users u ON u.id = c.user_id');
  });

  it('crypto-shreds DEK, ciphertext, and wa_me_link on completeBotRelayAndShred (Erratum A.2 #2)', async () => {
    const { pool, client } = createMockPool((sql) => {
      if (sql.includes('UPDATE scheduled_messages')) {
        return { rows: [{ id: 'sm-1', status: 'SENT_VIA_BOT', version: 5 }] };
      }
      return { rows: [] };
    });

    const completed = await completeBotRelayAndShred(pool, {
      messageId: 'sm-1',
      workerId: 'worker-1',
      metaMessageId: 'wamid.123',
    });

    expect(completed?.status).toBe('SENT_VIA_BOT');
    const updateSql = client.query.mock.calls[1][0] as string;
    expect(updateSql).toContain("dek_encrypted = E'\\x00'::bytea");
    expect(updateSql).toContain("message_content_encrypted = E'\\x00'::bytea");
    expect(updateSql).toContain("wa_me_link = ''");
  });

  it('records bot relay failure and transitions bounded retries', async () => {
    const { pool, client } = createMockPool((sql) => {
      if (sql.includes('UPDATE scheduled_messages')) {
        return { rows: [{ id: 'sm-1', status: 'FAILED', version: 5 }] };
      }
      return { rows: [] };
    });

    const failed = await recordBotRelayFailure(pool, {
      messageId: 'sm-1',
      workerId: 'worker-1',
      errorCode: '131026',
      errorMessage: 'Undeliverable',
      permanent: true,
    });

    expect(failed?.status).toBe('FAILED');
    expect(client.query).toHaveBeenCalledWith('COMMIT');
  });
});
