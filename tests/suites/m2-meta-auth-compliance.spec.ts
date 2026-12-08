import { createHmac } from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  AppDekKeyRing,
  KmsEnvelopeService,
  LocalDevKmsProvider,
} from '@chronosend/crypto';
import * as db from '@chronosend/database';

vi.mock('@chronosend/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@chronosend/database')>();
  return {
    ...actual,
    tryRecordInboundWebhookEvent: vi.fn(),
    upsertUserFromWebhook: vi.fn(),
    getActiveConversationState: vi.fn(),
    clearConversationState: vi.fn(),
    upsertConversationState: vi.fn(),
    countActive24hSchedules: vi.fn(),
    countDistinctRecipientsForContentHash1h: vi.fn(),
    listActiveSendersForRecipient: vi.fn(),
    executeTier1PerSenderOptOutTx: vi.fn(),
    executeTier2GlobalOptOutTx: vi.fn(),
    setGlobalCircuitBreaker: vi.fn(),
    getUsersWithActiveAutoFallback: vi.fn(),
    updateUserDisplayName: vi.fn(),
    upsertInboundOptIn: vi.fn(),
    getConsentState: vi.fn(),
    createScheduledMessage: vi.fn(),
    disableAutoFallback: vi.fn(),
    cancelSchedule: vi.fn(),
    confirmPersonalSend: vi.fn(),
  };
});
import { createServer } from '../../apps/api-gateway/src/server.js';
import {
  verifyMetaSignature,
  isTimestampWithinReplayWindow,
} from '../../apps/api-gateway/src/webhooks/whatsapp-signature.js';
import {
  validatePlainTextAndMedia,
  checkSenderQuotasAndSpam,
} from '../../apps/api-gateway/src/services/anti-abuse.service.js';
import {
  isExcludedConversationalWord,
  handleTier1PerSenderOptOut,
  handleTier1DisambiguationReply,
  handleTier2GlobalOptOut,
} from '../../apps/api-gateway/src/services/opt-out.service.js';
import { WabaQualityMonitorService } from '../../apps/api-gateway/src/services/waba-quality-monitor.service.js';
import { routeInboundWhatsAppMessage } from '../../apps/api-gateway/src/webhooks/inbound-router.js';

const APP_SECRET = 'test-meta-app-secret';
const VERIFY_TOKEN = 'test-verify-token';

function signBody(body: unknown): string {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return 'sha256=' + createHmac('sha256', APP_SECRET).update(raw).digest('hex');
}

function makeTestAppDek(): AppDekKeyRing {
  return new AppDekKeyRing({ 1: Buffer.alloc(32, 0x11) }, 1);
}

function makeTestKms(): KmsEnvelopeService {
  const provider = new LocalDevKmsProvider(Buffer.alloc(32, 0x22));
  return new KmsEnvelopeService(provider, 'local-dev-key');
}

function makeMockAdapter() {
  return {
    sendText: vi.fn().mockResolvedValue({ wamid: 'wamid.out.1' }),
    sendTemplate: vi.fn().mockResolvedValue({ wamid: 'wamid.tpl.1' }),
    sendInteractiveButtons: vi.fn().mockResolvedValue({ wamid: 'wamid.btn.1' }),
    getPhoneNumberQualityRating: vi.fn().mockResolvedValue('GREEN'),
  } as unknown as import('@chronosend/adapter-whatsapp-cloud-api').WhatsAppCloudApiAdapter & {
    sendText: ReturnType<typeof vi.fn>;
    sendTemplate: ReturnType<typeof vi.fn>;
    sendInteractiveButtons: ReturnType<typeof vi.fn>;
    getPhoneNumberQualityRating: ReturnType<typeof vi.fn>;
  };
}

describe('M2/M3 API Gateway: Meta Auth, Compliance, NLU Creation & Router', () => {
  const mockPool = {} as db.DbPool;
  let appDek: AppDekKeyRing;
  let kmsEnvelope: KmsEnvelopeService;
  let adapter: ReturnType<typeof makeMockAdapter>;

  beforeEach(() => {
    vi.clearAllMocks();
    appDek = makeTestAppDek();
    kmsEnvelope = makeTestKms();
    adapter = makeMockAdapter();
  });

  describe('1. Meta Webhook Signature & Replay Window', () => {
    it('verifies valid HMAC-SHA256 signature and rejects invalid/missing', () => {
      const payload = JSON.stringify({ hello: 'world' });
      const sig = signBody(payload);
      expect(verifyMetaSignature(payload, sig, APP_SECRET)).toBe(true);
      expect(verifyMetaSignature(payload, 'sha256=' + '0'.repeat(64), APP_SECRET)).toBe(false);
      expect(verifyMetaSignature(payload, undefined, APP_SECRET)).toBe(false);
    });

    it('enforces 300s replay window', () => {
      const nowMs = 1_700_000_000_000;
      const nowSec = Math.floor(nowMs / 1000);
      expect(isTimestampWithinReplayWindow(nowSec - 100, nowMs)).toBe(true);
      expect(isTimestampWithinReplayWindow(nowSec - 301, nowMs)).toBe(false);
      expect(isTimestampWithinReplayWindow(nowSec + 120, nowMs)).toBe(false);
    });
  });

  describe('2. Fastify GET Handshake, POST Auth/Replay/Dedup & <= 50ms ACK + /metrics', () => {
    it('handles GET /webhooks/whatsapp verification handshake', async () => {
      const { fastify } = await createServer({
        whatsapp: {
          appSecret: APP_SECRET,
          verifyToken: VERIFY_TOKEN,
          pool: mockPool,
          routerDeps: {
            pool: mockPool,
            adapter,
            appDek,
            kmsEnvelope,
            nluEndpointUrl: 'http://nlu.local/parse',
            wabaPhoneE164: '+14155550000',
          },
        },
      });

      const okRes = await fastify.inject({
        method: 'GET',
        url: `/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=12345`,
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.body).toBe('12345');

      const badRes = await fastify.inject({
        method: 'GET',
        url: '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345',
      });
      expect(badRes.statusCode).toBe(403);
      await fastify.close();
    }, 15_000);

    it('rejects invalid HMAC with 401, expired replay with 400, and ACKs valid POST <= 50ms', async () => {
      vi.mocked(db.tryRecordInboundWebhookEvent).mockResolvedValue(true);
      vi.mocked(db.upsertUserFromWebhook).mockResolvedValue({
        id: 'user-1',
        sender_phone_hash: 'blind-1',
        sender_phone_encrypted: appDek.encryptProfileField('+14155550100'),
        sender_name_encrypted: appDek.encryptProfileField('Alice'),
        timezone: 'America/New_York',
        monthly_scheduled_count: 0,
      } as db.UserRow);
      vi.mocked(db.getActiveConversationState).mockResolvedValue(null);

      const { fastify } = await createServer({
        whatsapp: {
          appSecret: APP_SECRET,
          verifyToken: VERIFY_TOKEN,
          pool: mockPool,
          routerDeps: {
            pool: mockPool,
            adapter,
            appDek,
            kmsEnvelope,
            nluEndpointUrl: 'http://nlu.local/parse',
            wabaPhoneE164: '+14155550000',
          },
        },
      });

      const nowSec = Math.floor(Date.now() / 1000);
      const validBody = {
        entry: [
          {
            changes: [
              {
                value: {
                  messages: [
                    {
                      id: 'wamid.1',
                      from: '14155550100',
                      type: 'text',
                      timestamp: String(nowSec),
                      text: { body: 'START' },
                    },
                  ],
                },
              },
            ],
          },
        ],
      };

      const badSigRes = await fastify.inject({
        method: 'POST',
        url: '/webhooks/whatsapp',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': 'sha256=' + 'a'.repeat(64),
        },
        payload: JSON.stringify(validBody),
      });
      expect(badSigRes.statusCode).toBe(401);

      const expiredBody = {
        entry: [
          {
            changes: [
              {
                value: {
                  messages: [
                    {
                      id: 'wamid.old',
                      from: '14155550100',
                      type: 'text',
                      timestamp: String(nowSec - 500),
                      text: { body: 'START' },
                    },
                  ],
                },
              },
            ],
          },
        ],
      };
      const expiredRes = await fastify.inject({
        method: 'POST',
        url: '/webhooks/whatsapp',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': signBody(expiredBody),
        },
        payload: JSON.stringify(expiredBody),
      });
      expect(expiredRes.statusCode).toBe(400);

      const start = performance.now();
      const okRes = await fastify.inject({
        method: 'POST',
        url: '/webhooks/whatsapp',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': signBody(validBody),
        },
        payload: JSON.stringify(validBody),
      });
      const elapsedMs = performance.now() - start;
      expect(okRes.statusCode).toBe(200);
      expect(elapsedMs).toBeLessThanOrEqual(50);

      const metricsRes = await fastify.inject({
        method: 'GET',
        url: '/metrics',
      });
      expect(metricsRes.statusCode).toBe(200);
      expect(metricsRes.body).toContain('scheduler_opt_out_total');
      await fastify.close();
    }, 15_000);
  });

  describe('3. Anti-Abuse Gates (Plain-Text, 500-char, Quotas, Spam)', () => {
    it('rejects non-text media and >500 char messages', () => {
      expect(validatePlainTextAndMedia('image').allowed).toBe(false);
      expect(validatePlainTextAndMedia('audio').allowed).toBe(false);
      expect(validatePlainTextAndMedia('text', 'a'.repeat(501)).allowed).toBe(false);
      expect(validatePlainTextAndMedia('text', 'Hello Bob').allowed).toBe(true);
    });

    it('enforces 5/24h, 20/month, and >3 distinct recipients/1h spam fingerprint', async () => {
      vi.spyOn(db, 'countActive24hSchedules').mockResolvedValue(5);
      const res24h = await checkSenderQuotasAndSpam(mockPool, {
        userId: 'u1',
        monthlyScheduledCount: 1,
      });
      expect(res24h.allowed).toBe(false);
      expect(res24h.reason).toBe('DAILY_24H_LIMIT_EXCEEDED');

      const resMonthly = await checkSenderQuotasAndSpam(mockPool, {
        userId: 'u1',
        monthlyScheduledCount: 20,
      });
      expect(resMonthly.allowed).toBe(false);
      expect(resMonthly.reason).toBe('MONTHLY_LIMIT_EXCEEDED');

      vi.mocked(db.countActive24hSchedules).mockResolvedValue(1);
      vi.mocked(db.countDistinctRecipientsForContentHash1h).mockResolvedValue(4);
      const onSpamDetected = vi.fn();

      const resSpam = await checkSenderQuotasAndSpam(mockPool, {
        userId: 'u1',
        monthlyScheduledCount: 1,
        contentSha256: 'hash123',
        onSpamDetected,
      });
      expect(resSpam.allowed).toBe(false);
      expect(resSpam.reason).toBe('SPAM_FINGERPRINT_DETECTED');
      expect(onSpamDetected).toHaveBeenCalledWith('u1');
    });
  });

  describe('4. Opt-Out Engine (Tier 1 Disambiguation, Tier 2 STOP, Cancel/End/Quit Exclusion)', () => {
    it('excludes Cancel, End, Quit from opt-out', () => {
      expect(isExcludedConversationalWord('Cancel')).toBe(true);
      expect(isExcludedConversationalWord('END')).toBe(true);
      expect(isExcludedConversationalWord('quit')).toBe(true);
      expect(isExcludedConversationalWord('STOP')).toBe(false);
    });

    it('handles Tier 1 collision disambiguation and resolves "Both"', async () => {
      const encPhone1 = appDek.encryptProfileField('+14155550101');
      const encName1 = appDek.encryptProfileField('Alice');
      const encPhone2 = appDek.encryptProfileField('+14155550102');
      const encName2 = appDek.encryptProfileField('Alice');

      vi.mocked(db.listActiveSendersForRecipient).mockResolvedValue([
        { sender_phone_hash: 's1', sender_phone_encrypted: encPhone1, sender_name_encrypted: encName1 },
        { sender_phone_hash: 's2', sender_phone_encrypted: encPhone2, sender_name_encrypted: encName2 },
      ]);

      let savedState: db.ConversationStateRow | null = null;
      vi.mocked(db.upsertConversationState).mockImplementation(async (_p, input) => {
        savedState = {
          sender_phone_hash: input.senderPhoneHash,
          state_step: input.stateStep,
          draft_payload_encrypted: input.draftPayloadEncrypted ?? null,
          dek_encrypted: null,
          version: 1,
          expires_at: new Date(),
          updated_at: new Date(),
        };
        return savedState;
      });

      const res = await handleTier1PerSenderOptOut(
        { pool: mockPool, adapter, appDek },
        { recipientE164: '+14155550199', targetSenderName: 'Alice' },
      );
      expect(res.status).toBe('DISAMBIGUATION_REQUIRED');
      expect(adapter.sendText).toHaveBeenCalledWith(
        '+14155550199',
        expect.stringContaining('3️⃣ Both'),
      );

      const txSpy = vi
        .mocked(db.executeTier1PerSenderOptOutTx)
        .mockResolvedValue([]);
      const clearSpy = vi
        .mocked(db.clearConversationState)
        .mockResolvedValue(undefined);

      const resolved = await handleTier1DisambiguationReply(
        { pool: mockPool, adapter, appDek },
        {
          recipientE164: '+14155550199',
          selectionText: '3',
          state: savedState!,
        },
      );
      expect(resolved.resolved).toBe(true);
      expect(txSpy).toHaveBeenCalledTimes(2);
      expect(clearSpy).toHaveBeenCalledTimes(1);
    });

    it('handles Tier 2 global STOP and notifies affected senders', async () => {
      const encPhone = appDek.encryptProfileField('+14155550101');
      const encName = appDek.encryptProfileField('Alice');
      vi.mocked(db.executeTier2GlobalOptOutTx).mockResolvedValue([
        {
          id: 'sched-1',
          user_id: 's1',
          sender_phone_encrypted: encPhone,
          recipient_name_encrypted: encName,
          scheduled_at: new Date(),
          sender_timezone: 'UTC',
        },
      ]);

      await handleTier2GlobalOptOut(
        { pool: mockPool, adapter, appDek },
        { recipientE164: '+14155550199', source: 'KEYWORD_STOP' },
      );

      expect(adapter.sendText).toHaveBeenCalledWith(
        '+14155550199',
        expect.stringContaining('globally opted out'),
      );
      expect(adapter.sendTemplate).toHaveBeenCalledTimes(1);
    });
  });

  describe('5. WABA Quality Monitor & Scoped Circuit Breaker', () => {
    it('trips circuit breaker on YELLOW/RED and notifies ONLY active auto-fallback users (0 mass broadcasts)', async () => {
      const cbSpy = vi.mocked(db.setGlobalCircuitBreaker).mockResolvedValue(0);
      const encPhone = appDek.encryptProfileField('+14155550101');
      vi.mocked(db.getUsersWithActiveAutoFallback).mockResolvedValue([
        { id: 'u1', sender_phone_encrypted: encPhone } as db.UserRow,
      ]);

      const onCircuitBreakerTripped = vi.fn();
      const monitor = new WabaQualityMonitorService(mockPool, adapter, appDek, {
        onCircuitBreakerTripped,
      });

      await monitor.handleQualityRatingChange('YELLOW');
      expect(cbSpy).toHaveBeenCalledWith(mockPool, true);
      expect(onCircuitBreakerTripped).toHaveBeenCalledWith('YELLOW');
      expect(adapter.sendText).toHaveBeenCalledTimes(1);
      expect(adapter.sendText).toHaveBeenCalledWith(
        '+14155550101',
        expect.stringContaining('temporarily paused'),
      );
    });
  });

  describe('6. Inbound Router: Step 0, NAME, START, NLU Creation & Interactive Buttons', () => {
    it('routes NAME, START, NLU creation (FAST_TRACK), and interactive buttons', async () => {
      vi.mocked(db.upsertUserFromWebhook).mockResolvedValue({
        id: 'u1',
        sender_phone_hash: 'blind-u1',
        sender_phone_encrypted: appDek.encryptProfileField('+14155550100'),
        sender_name_encrypted: appDek.encryptProfileField('Alice'),
        timezone: 'America/New_York',
        monthly_scheduled_count: 0,
      } as db.UserRow);
      vi.mocked(db.getActiveConversationState).mockResolvedValue(null);
      const nameSpy = vi.mocked(db.updateUserDisplayName).mockResolvedValue(null);
      const optInSpy = vi.mocked(db.upsertInboundOptIn).mockResolvedValue(undefined);
      const fallbackSpy = vi.mocked(db.disableAutoFallback).mockResolvedValue(null);
      const statusSpy = vi.mocked(db.cancelSchedule).mockResolvedValue(null);
      const confirmSpy = vi.mocked(db.confirmPersonalSend).mockResolvedValue(null);

      const routerDeps = {
        pool: mockPool,
        adapter,
        appDek,
        kmsEnvelope,
        nluEndpointUrl: 'http://nlu.local/parse',
        wabaPhoneE164: '+14155550000',
        fetchImpl: vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({
            intent: 'SCHEDULE_MESSAGE',
            recipient_name: 'Bob',
            recipient_e164: '+14155550199',
            scheduled_at_iso: new Date(Date.now() + 5 * 60_000).toISOString(),
            message_body: 'Happy Birthday!',
          }),
        }) as unknown as typeof fetch,
      };

      await routeInboundWhatsAppMessage(routerDeps, {
        id: 'm1',
        from: '14155550100',
        type: 'text',
        timestamp: '1700000000',
        text: { body: 'NAME Alice' },
      });
      expect(nameSpy).toHaveBeenCalledTimes(1);

      await routeInboundWhatsAppMessage(routerDeps, {
        id: 'm2',
        from: '14155550199',
        type: 'text',
        timestamp: '1700000001',
        text: { body: 'START' },
      });
      expect(optInSpy).toHaveBeenCalledTimes(1);

      vi.mocked(db.countActive24hSchedules).mockResolvedValue(0);
      vi.mocked(db.countDistinctRecipientsForContentHash1h).mockResolvedValue(0);
      vi.mocked(db.getConsentState).mockResolvedValue('OPTED_IN');
      const createSpy = vi
        .mocked(db.createScheduledMessage)
        .mockResolvedValue({ id: 'sched-uuid-1' } as db.ScheduledMessageRow);

      await routeInboundWhatsAppMessage(routerDeps, {
        id: 'm3',
        from: '14155550100',
        type: 'text',
        timestamp: '1700000002',
        text: { body: 'Remind Bob Happy Birthday in 5 minutes' },
      });
      expect(createSpy).toHaveBeenCalledWith(
        mockPool,
        expect.objectContaining({ autoFallback: true }),
      );
      expect(adapter.sendInteractiveButtons).toHaveBeenCalledTimes(1);

      await routeInboundWhatsAppMessage(routerDeps, {
        id: 'm4',
        from: '14155550100',
        type: 'interactive',
        timestamp: '1700000003',
        interactive: {
          type: 'button_reply',
          button_reply: { id: 'TOGGLE_FALLBACK_OFF:sched-uuid-1', title: 'Turn Fallback Off' },
        },
      });
      expect(fallbackSpy).toHaveBeenCalledWith(mockPool, 'sched-uuid-1', 'u1');

      await routeInboundWhatsAppMessage(routerDeps, {
        id: 'm5',
        from: '14155550100',
        type: 'interactive',
        timestamp: '1700000004',
        interactive: {
          type: 'button_reply',
          button_reply: { id: 'CANCEL_JOB:sched-uuid-1', title: 'Cancel Schedule' },
        },
      });
      expect(statusSpy).toHaveBeenCalledWith(mockPool, 'sched-uuid-1', 'u1', 'USER_CANCELLED');

      await routeInboundWhatsAppMessage(routerDeps, {
        id: 'm6',
        from: '14155550100',
        type: 'interactive',
        timestamp: '1700000005',
        interactive: {
          type: 'button_reply',
          button_reply: { id: 'SENT_VIA_PERSONAL:sched-uuid-1', title: 'Sent' },
        },
      });
      expect(confirmSpy).toHaveBeenCalledWith(mockPool, 'sched-uuid-1', 'u1');
    });
  });
});
