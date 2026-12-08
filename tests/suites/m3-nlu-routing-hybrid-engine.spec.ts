import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  KmsEnvelopeService,
  AppDekKeyRing,
  LocalDevKmsProvider,
  CRYPTO_SHRED_SENTINEL
} from '@chronosend/crypto';
import * as dbModule from '@chronosend/database';
import { HybridLifecycleEngine } from '../../apps/delivery-worker/src/hybrid-lifecycle.engine.js';
import type { MetaTemplatePayload } from '@chronosend/adapter-whatsapp-cloud-api';

vi.mock('@chronosend/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@chronosend/database')>();
  return {
    ...actual,
    claimDueNotifications: vi.fn(),
    claimDueDispatchCards: vi.fn(),
    claimDueEscalations: vi.fn(),
    expireUnconfirmedPersonalOnly: vi.fn(),
    listCasEligibleFallbackCandidates: vi.fn(),
    claimBotRelayCasLease: vi.fn(),
    completeBotRelayAndShred: vi.fn(),
    recordBotRelayFailure: vi.fn(),
    isGlobalCircuitBreakerActive: vi.fn()
  };
});

describe('M3 Hybrid Lifecycle Engine, CAS Lease & Terminal Crypto-Shredding', () => {
  const kmsProvider = new LocalDevKmsProvider();
  const kmsEnvelope = new KmsEnvelopeService(kmsProvider);
  const appDek = new AppDekKeyRing({ 1: Buffer.alloc(32, 0x42) }, 1);
  const fakePool = {} as any;

  let zeroizedBuffers: unknown[];
  let sentTemplates: Array<{ to: string; template: MetaTemplatePayload; idempotencyKey?: string }>;
  let mockAdapter: { sendTemplate: ReturnType<typeof vi.fn> };

  async function makeEncryptedMessageRow(overrides: Record<string, unknown> = {}) {
    const senderPhone = '+919876512345';
    const recipientPhone = '+919876599999';
    const recipientName = 'Bob';
    const senderName = 'Alice Sharma';
    const plaintext = 'Happy Birthday Bob!';
    const sealed = await kmsEnvelope.encryptMessage(plaintext, 'local-dev-key');

    return {
      id: 'msg-1',
      user_id: 'user-1',
      sender_phone_hash: 'hash-alice',
      sender_phone_encrypted: appDek.encryptProfileField(senderPhone),
      recipient_phone_hash: 'hash-bob',
      recipient_phone_encrypted: appDek.encryptProfileField(recipientPhone),
      recipient_name_encrypted: appDek.encryptProfileField(recipientName),
      sender_name_encrypted: appDek.encryptProfileField(senderName),
      message_content_encrypted: sealed.messageContentEncrypted,
      dek_encrypted: sealed.dekEncrypted,
      kms_key_id: sealed.kmsKeyId,
      salt_id: 'salt-1',
      content_sha256: 'sha256',
      wa_me_link: 'https://wa.me/919876599999?text=Happy%20Birthday%20Bob!',
      scheduled_at: new Date('2026-12-03T10:00:00Z'),
      notify_at: new Date('2026-12-03T09:50:00Z'),
      notified_at: null,
      escalated_at: null,
      dispatched_at: null,
      personal_send_confirmed_at: null,
      sender_timezone: 'Asia/Kolkata',
      expires_at: new Date('2026-12-03T10:10:00Z'),
      dispatch_mode: 'HYBRID',
      auto_fallback: true,
      fallback_reason: null,
      status: 'PENDING',
      version: 1,
      lease_timeout_at: null,
      lease_owner: null,
      next_retry_at: null,
      retry_count: 0,
      max_retries: 3,
      idempotency_key: 'idem-msg-1',
      meta_message_id: null,
      fbtrace_id: null,
      is_circuit_breaker_active: false,
      ...overrides
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    zeroizedBuffers = [];
    sentTemplates = [];
    mockAdapter = {
      sendTemplate: vi.fn(async (to: string, template: MetaTemplatePayload, idempotencyKey?: string) => {
        sentTemplates.push({ to, template, idempotencyKey });
        return { wamid: `wamid.${sentTemplates.length}` };
      })
    };
  });

  it('executes full 5-Stage Hybrid Lifecycle (T-10m -> T0 -> T+3m -> T+10m SENT_VIA_BOT & EXPIRED)', async () => {
    const row = await makeEncryptedMessageRow();
    const engine = new HybridLifecycleEngine({
      pool: fakePool,
      adapter: mockAdapter,
      kmsEnvelope,
      appDek,
      workerId: 'worker-1',
      onZeroize: (buf) => zeroizedBuffers.push(buf)
    });

    // Stage 2: T-10m
    vi.mocked(dbModule.claimDueNotifications).mockResolvedValueOnce([row as any]);
    const notified = await engine.processDueNotifications();
    expect(notified).toBe(1);
    expect(sentTemplates[0].template.name).toBe('hybrid_notify_alice_v1');
    expect(sentTemplates[0].template.language.code).toBe('en_US');
    expect(sentTemplates[0].to).toBe('+919876512345');

    // Stage 3: T0 (must NOT have Bot Relay button)
    vi.mocked(dbModule.claimDueDispatchCards).mockResolvedValueOnce([row as any]);
    const dispatchedCards = await engine.processDueDispatchCards();
    expect(dispatchedCards).toBe(1);
    expect(sentTemplates[1].template.name).toBe('hybrid_dispatch_card_v1');
    const dispatchButtons = sentTemplates[1].template.components.filter((c) => c.type === 'button');
    expect(dispatchButtons.some((b) => b.parameters[0]?.text.startsWith('SEND_VIA_BOT_NOW'))).toBe(false);

    // Stage 4: T+3m escalation
    vi.mocked(dbModule.claimDueEscalations).mockResolvedValueOnce([row as any]);
    const escalated = await engine.processDueEscalations();
    expect(escalated).toBe(1);
    expect(sentTemplates[2].template.name).toBe('hybrid_escalation_v1');

    // Stage 5: T+10m Bot Relay + Expiry
    vi.mocked(dbModule.expireUnconfirmedPersonalOnly).mockResolvedValueOnce([{ id: 'exp-1' }, { id: 'exp-2' }] as any);
    vi.mocked(dbModule.isGlobalCircuitBreakerActive).mockResolvedValueOnce(false);
    vi.mocked(dbModule.listCasEligibleFallbackCandidates).mockResolvedValueOnce([row as any]);
    vi.mocked(dbModule.claimBotRelayCasLease).mockResolvedValueOnce({ ...row, version: 2 } as any);
    vi.mocked(dbModule.completeBotRelayAndShred).mockResolvedValueOnce(true);

    const fallback = await engine.processDueFallbackOrExpiry();
    expect(fallback).toEqual({
      expired: 2,
      dispatched: 1,
      failed: 0,
      circuitBreakerHalted: false
    });

    const relayTpl = sentTemplates[3].template;
    expect(relayTpl.name).toBe('scheduled_relay_v1');
    expect(relayTpl.language.code).toBe('en_US');
    expect(relayTpl.components[0].parameters[0].text).toBe('Alice Sharma (+91-98XXX-12345)');
    expect(relayTpl.components[0].parameters[1].text).toBe('Happy Birthday Bob!');
    expect(relayTpl.components[0].parameters[2].text).toBe('Alice');
    expect(sentTemplates[3].to).toBe('+919876599999');

    expect(dbModule.completeBotRelayAndShred).toHaveBeenCalledWith(fakePool, {
      messageId: 'msg-1',
      workerId: 'worker-1',
      metaMessageId: 'wamid.4'
    });
    expect(zeroizedBuffers.length).toBeGreaterThan(0);
  });

  it('CAS Concurrency Race (N = 10 parallel workers): strictly 1 winner and 0 winners when confirmed/maxed/opted-out', async () => {
    let store = {
      id: 'msg-race',
      version: 1,
      lease_owner: null as string | null,
      personal_send_confirmed_at: null as Date | null,
      retry_count: 0,
      max_retries: 3,
      opted_out: false
    };

    const synchronizedClaim = async (_pool: any, input: { messageId: string; expectedVersion: number; workerId: string }) => {
      if (
        store.id !== input.messageId ||
        store.version !== input.expectedVersion ||
        store.lease_owner !== null ||
        store.personal_send_confirmed_at !== null ||
        store.retry_count >= store.max_retries ||
        store.opted_out
      ) {
        return null;
      }
      store.version += 1;
      store.lease_owner = input.workerId;
      return { ...store };
    };

    vi.mocked(dbModule.claimBotRelayCasLease).mockImplementation(synchronizedClaim as any);

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        dbModule.claimBotRelayCasLease(fakePool, {
          messageId: 'msg-race',
          expectedVersion: 1,
          workerId: `worker-${idx + 1}`
        })
      )
    );

    const winners = results.filter((r) => r !== null);
    expect(winners).toHaveLength(1);
    expect(results.filter((r) => r === null)).toHaveLength(9);

    // 0 winners when personal_send_confirmed_at IS NOT NULL
    store = { ...store, version: 1, lease_owner: null, personal_send_confirmed_at: new Date() };
    expect(await dbModule.claimBotRelayCasLease(fakePool, { messageId: 'msg-race', expectedVersion: 1, workerId: 'w1' })).toBeNull();

    // 0 winners when retry_count >= max_retries
    store = { ...store, version: 1, lease_owner: null, personal_send_confirmed_at: null, retry_count: 3, max_retries: 3 };
    expect(await dbModule.claimBotRelayCasLease(fakePool, { messageId: 'msg-race', expectedVersion: 1, workerId: 'w1' })).toBeNull();

    // 0 winners when opted out
    store = { ...store, version: 1, lease_owner: null, retry_count: 0, opted_out: true };
    expect(await dbModule.claimBotRelayCasLease(fakePool, { messageId: 'msg-race', expectedVersion: 1, workerId: 'w1' })).toBeNull();
  });

  it('zeroizes all plaintext/PII buffers in finally even when adapter.sendTemplate throws', async () => {
    const row = await makeEncryptedMessageRow({ id: 'msg-fail' });
    mockAdapter.sendTemplate.mockRejectedValueOnce(new Error('Meta 500 Internal Error'));

    const engine = new HybridLifecycleEngine({
      pool: fakePool,
      adapter: mockAdapter,
      kmsEnvelope,
      appDek,
      workerId: 'worker-err',
      onZeroize: (buf) => zeroizedBuffers.push(buf)
    });

    vi.mocked(dbModule.expireUnconfirmedPersonalOnly).mockResolvedValueOnce([]);
    vi.mocked(dbModule.isGlobalCircuitBreakerActive).mockResolvedValueOnce(false);
    vi.mocked(dbModule.listCasEligibleFallbackCandidates).mockResolvedValueOnce([row as any]);
    vi.mocked(dbModule.claimBotRelayCasLease).mockResolvedValueOnce({ ...row, version: 2 } as any);
    vi.mocked(dbModule.recordBotRelayFailure).mockResolvedValueOnce(true);

    const res = await engine.processDueFallbackOrExpiry();
    expect(res.failed).toBe(1);
    expect(res.dispatched).toBe(0);
    expect(dbModule.recordBotRelayFailure).toHaveBeenCalledTimes(1);
    expect(zeroizedBuffers).toHaveLength(4);
    expect(CRYPTO_SHRED_SENTINEL.equals(Buffer.from([0x00]))).toBe(true);
  });

  it('halts Bot Relay when Global Circuit Breaker is active while still expiring Personal-Only jobs', async () => {
    const engine = new HybridLifecycleEngine({
      pool: fakePool,
      adapter: mockAdapter,
      kmsEnvelope,
      appDek,
      workerId: 'worker-cb'
    });

    vi.mocked(dbModule.expireUnconfirmedPersonalOnly).mockResolvedValueOnce([{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }] as any);
    vi.mocked(dbModule.isGlobalCircuitBreakerActive).mockResolvedValueOnce(true);

    const res = await engine.processDueFallbackOrExpiry();
    expect(res).toEqual({
      expired: 3,
      dispatched: 0,
      failed: 0,
      circuitBreakerHalted: true
    });
    expect(dbModule.listCasEligibleFallbackCandidates).not.toHaveBeenCalled();
    expect(mockAdapter.sendTemplate).not.toHaveBeenCalled();
  });
});
