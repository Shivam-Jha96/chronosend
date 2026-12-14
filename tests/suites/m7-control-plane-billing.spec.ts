import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  AppDekKeyRing,
  KmsEnvelopeService,
  LocalDevKmsProvider,
  computePhoneBlindIndex,
} from '@chronosend/crypto';
import * as db from '@chronosend/database';
import { adapterRegistry } from '@chronosend/adapter-registry';
import { ViberAdapter, computeViberSignature } from '@chronosend/adapter-viber';
import { LineAdapter } from '@chronosend/adapter-line';
import { SignalAdapter } from '@chronosend/adapter-signal';
import type { WhatsAppCloudApiAdapter } from '@chronosend/adapter-whatsapp-cloud-api';

vi.mock('@chronosend/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@chronosend/database')>();
  return {
    ...actual,
    upsertUserFromWebhook: vi.fn(),
    getActiveConversationState: vi.fn(),
    clearConversationState: vi.fn(),
    upsertConversationState: vi.fn(),
    getConsentState: vi.fn(),
    createScheduledMessage: vi.fn(),
    findScheduleByIdForUser: vi.fn(),
    listSchedulesForUser: vi.fn(),
    updateScheduleMessageContent: vi.fn(),
    updateScheduleTimeForUser: vi.fn(),
    setScheduleAutoFallbackForUser: vi.fn(),
    cancelScheduleForUser: vi.fn(),
    countActive24hSchedules: vi.fn(),
    countDistinctRecipientsForContentHash1h: vi.fn(),
    tryRecordInboundWebhookEvent: vi.fn(),
    markWebhookEventProcessed: vi.fn(),
    upsertUserSubscription: vi.fn(),
    getUserSubscriptionTier: vi.fn(),
    createScheduleImportBatch: vi.fn(),
    completeScheduleImportBatch: vi.fn(),
    listPlatformSessionsForUser: vi.fn(),
    upsertPlatformSession: vi.fn(),
  };
});

import { routeInboundWhatsAppMessage } from '../../apps/api-gateway/src/webhooks/inbound-router.js';
import {
  checkSenderQuotasAndSpam,
  TIER_QUOTA_LIMITS,
} from '../../apps/api-gateway/src/services/anti-abuse.service.js';
import {
  buildSessionCookie,
  signPortalSessionToken,
  verifyPortalSessionToken,
} from '../../apps/api-gateway/src/auth/session-auth.js';
import { sanitizeCsvCell } from '../../apps/api-gateway/src/portal/portal.routes.js';
import { PortalEventBus } from '../../apps/api-gateway/src/portal/portal-event-bus.js';
import { createServer } from '../../apps/api-gateway/src/server.js';

const PEPPER = 'default-dev-pepper-at-least-32-bytes!!';
const JWT_SECRET = 'chronosend-test-jwt-secret-key-2026';
const STRIPE_SECRET = 'whsec_test_stripe_secret_12345';

function makeAppDek(): AppDekKeyRing {
  return new AppDekKeyRing({ 1: Buffer.alloc(32, 0x41) }, 1);
}

function makeKms(): KmsEnvelopeService {
  return new KmsEnvelopeService(
    new LocalDevKmsProvider(Buffer.alloc(32, 0x52)),
    'local-dev-key',
  );
}

function makeMockWaAdapter() {
  return {
    sendText: vi.fn().mockResolvedValue({ wamid: 'wamid.txt.1' }),
    sendTemplate: vi.fn().mockResolvedValue({ wamid: 'wamid.tpl.1' }),
    sendInteractiveButtons: vi.fn().mockResolvedValue({ wamid: 'wamid.btn.1' }),
    sendInteractiveList: vi.fn().mockResolvedValue({ wamid: 'wamid.list.1' }),
  } as unknown as WhatsAppCloudApiAdapter & {
    sendText: ReturnType<typeof vi.fn>;
    sendInteractiveButtons: ReturnType<typeof vi.fn>;
  };
}

function signStripePayload(rawBody: string, secret: string, tsSeconds: number): string {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${tsSeconds}.${rawBody}`)
    .digest('hex');
  return `t=${tsSeconds},v1=${sig}`;
}

describe('M5/M6/M7 — Recurrence Wiring, rawBody Webhooks, Portal Control Plane & Stripe Billing', () => {
  const mockPool = {} as any;
  let appDek: AppDekKeyRing;
  let kmsEnvelope: KmsEnvelopeService;
  let waAdapter: ReturnType<typeof makeMockWaAdapter>;
  let aliceUser: db.UserRow;

  beforeEach(() => {
    vi.clearAllMocks();
    appDek = makeAppDek();
    kmsEnvelope = makeKms();
    waAdapter = makeMockWaAdapter();
    aliceUser = {
      id: 'user-alice-m7',
      sender_phone_hash: computePhoneBlindIndex('+14155550100', PEPPER),
      sender_phone_encrypted: appDek.encryptProfileField('+14155550100'),
      sender_name_encrypted: appDek.encryptProfileField('Alice'),
      timezone: 'America/New_York',
      monthly_quota_period: '2026-12',
      monthly_scheduled_count: 0,
      rolling_24h_scheduled_count: 0,
      is_circuit_breaker_active: false,
      created_at: new Date(),
      updated_at: new Date(),
    };
    vi.mocked(db.upsertUserFromWebhook).mockResolvedValue(aliceUser);
    vi.mocked(db.getActiveConversationState).mockResolvedValue(null);
    vi.mocked(db.countActive24hSchedules).mockResolvedValue(0);
    vi.mocked(db.countDistinctRecipientsForContentHash1h).mockResolvedValue(0);
    vi.mocked(db.getConsentState).mockResolvedValue('OPTED_IN');
    vi.mocked(db.getUserSubscriptionTier).mockResolvedValue('FREE');
    vi.mocked(db.tryRecordInboundWebhookEvent).mockResolvedValue(true);
    vi.mocked(db.markWebhookEventProcessed).mockResolvedValue(undefined);
    vi.mocked(db.createScheduledMessage).mockImplementation(async (_pool, input) => ({
      id: `sched-${Math.random().toString(36).slice(2, 8)}`,
      user_id: input.userId,
      status: 'PENDING',
      dispatch_mode: 'HYBRID',
      scheduled_at: input.scheduledAt,
      sender_timezone: input.senderTimezone,
      auto_fallback: input.autoFallback ?? false,
      recurrence_rule: input.recurrenceRule ?? null,
      channel_id: input.channelId ?? 'whatsapp-cloud-api',
      recipient_phone_encrypted: input.recipientPhoneEncrypted,
      created_at: new Date(),
      updated_at: new Date(),
    } as db.ScheduledMessageRow));
  });

  afterEach(() => {
    adapterRegistry.clear?.();
  });

  describe('1. M5 #4 Recurrence Wiring & Bug Fixes', () => {
    it('persists canonical recurrenceRule and wall-clock anchor on direct /schedule --repeat when enabled', async () => {
      await routeInboundWhatsAppMessage(
        {
          pool: mockPool,
          adapter: waAdapter,
          appDek,
          kmsEnvelope,
          nluEndpointUrl: 'http://nlu.local/parse',
          wabaPhoneE164: '+14155550000',
          blindIndexPepper: PEPPER,
          enablePhase2SlashCommands: true,
          enablePhase2Recurrence: true,
        },
        {
          id: 'm-rec-direct',
          from: '14155550100',
          type: 'text',
          timestamp: '1700001000',
          text: {
            body: '/schedule --repeat weekly +14155550199 2027-01-15T14:30:00Z | Weekly sync',
          },
        },
      );

      expect(db.createScheduledMessage).toHaveBeenCalledWith(
        mockPool,
        expect.objectContaining({
          recurrenceRule: 'FREQ=WEEKLY',
          wallClockHour: 9, // 14:30 UTC == 09:30 EST (America/New_York)
          wallClockMinute: 30,
          anchorDayOfMonth: 15,
        }),
      );
      expect(waAdapter.sendText).toHaveBeenCalledWith(
        '+14155550100',
        expect.stringContaining('Recurrence rule "weekly" recorded'),
      );
    });

    it('does NOT persist recurrenceRule when enablePhase2Recurrence is false', async () => {
      await routeInboundWhatsAppMessage(
        {
          pool: mockPool,
          adapter: waAdapter,
          appDek,
          kmsEnvelope,
          nluEndpointUrl: 'http://nlu.local/parse',
          wabaPhoneE164: '+14155550000',
          blindIndexPepper: PEPPER,
          enablePhase2SlashCommands: true,
          enablePhase2Recurrence: false,
        },
        {
          id: 'm-rec-off',
          from: '14155550100',
          type: 'text',
          timestamp: '1700001001',
          text: {
            body: '/schedule --repeat daily +14155550199 in 2h | Daily ping',
          },
        },
      );

      const callArg = vi.mocked(db.createScheduledMessage).mock.calls[0]![1];
      expect(callArg.recurrenceRule).toBeUndefined();
      expect(waAdapter.sendText).toHaveBeenCalledWith(
        '+14155550100',
        expect.stringContaining('disabled pending M5 activation'),
      );
    });

    it('forwards draft.repeatRule in AWAITING_RECIPIENT_E164 when enablePhase2Recurrence is true', async () => {
      const draftJson = JSON.stringify({
        recipientName: 'Bob',
        scheduledAtIso: '2027-02-10T15:00:00Z',
        messageBody: 'Monthly report',
        repeatRule: 'monthly',
      });
      vi.mocked(db.getActiveConversationState).mockResolvedValue({
        state_step: 'AWAITING_RECIPIENT_E164',
        draft_payload_encrypted: appDek.encryptProfileField(draftJson),
      } as any);

      await routeInboundWhatsAppMessage(
        {
          pool: mockPool,
          adapter: waAdapter,
          appDek,
          kmsEnvelope,
          nluEndpointUrl: 'http://nlu.local/parse',
          wabaPhoneE164: '+14155550000',
          blindIndexPepper: PEPPER,
          enablePhase2SlashCommands: true,
          enablePhase2Recurrence: true,
        },
        {
          id: 'm-rec-draft',
          from: '14155550100',
          type: 'text',
          timestamp: '1700001002',
          text: { body: '+14155550199' },
        },
      );

      expect(db.createScheduledMessage).toHaveBeenCalledWith(
        mockPool,
        expect.objectContaining({
          recurrenceRule: 'FREQ=MONTHLY',
          anchorDayOfMonth: 10,
          wallClockHour: 10, // 15:00 UTC == 10:00 EST
          wallClockMinute: 0,
        }),
      );
    });

    it('/edit time mentions wall-clock re-anchoring for recurring schedules', async () => {
      vi.mocked(db.updateScheduleTimeForUser).mockResolvedValue({
        id: 'sched-rec-edit',
        recurrence_rule: 'FREQ=DAILY',
      } as db.ScheduledMessageRow);

      await routeInboundWhatsAppMessage(
        {
          pool: mockPool,
          adapter: waAdapter,
          appDek,
          kmsEnvelope,
          nluEndpointUrl: 'http://nlu.local/parse',
          wabaPhoneE164: '+14155550000',
          blindIndexPepper: PEPPER,
          enablePhase2SlashCommands: true,
          enablePhase2Recurrence: true,
        },
        {
          id: 'm-edit-rec-time',
          from: '14155550100',
          type: 'text',
          timestamp: '1700001003',
          text: { body: '/edit sched-rec-edit time 2027-03-01T16:45:00Z' },
        },
      );

      expect(waAdapter.sendText).toHaveBeenCalledWith(
        '+14155550100',
        expect.stringContaining('Wall-clock anchor re-anchored'),
      );
    });
  });

  describe('2. M6 Omnichannel rawBody Webhook Verification', () => {
    it('verifies ViberAdapter rawBody HMAC-SHA256 (200 valid, 401 invalid)', async () => {
      const viber = new ViberAdapter({ authToken: 'viber-secret-token-xyz' });
      await viber.initialize({
        accountId: 'viber-acct-1',
        channelId: 'viber',
        credentials: { authToken: 'viber-secret-token-xyz' },
        settings: {},
      });
      adapterRegistry.register(viber);

      const { fastify } = await createServer({
        pool: mockPool,
        appDek,
        kmsEnvelope,
        jwtSecret: JWT_SECRET,
        stripeWebhookSecret: STRIPE_SECRET,
      });

      const rawPayload = '{"event":"webhook","timestamp":1700000000}';
      const validSig = computeViberSignature(rawPayload, 'viber-secret-token-xyz');

      const okRes = await fastify.inject({
        method: 'POST',
        url: '/api/webhooks/viber',
        headers: {
          'content-type': 'application/json',
          'x-viber-content-signature': validSig,
        },
        payload: rawPayload,
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json().result.actionTaken).toBe('WEBHOOK_VERIFIED');

      const badRes = await fastify.inject({
        method: 'POST',
        url: '/api/webhooks/viber',
        headers: {
          'content-type': 'application/json',
          'x-viber-content-signature': '0'.repeat(64),
        },
        payload: rawPayload,
      });
      expect(badRes.statusCode).toBe(401);

      await fastify.close();
    });

    it('verifies LineAdapter rawBody HMAC-SHA256 (200 valid, 401 invalid)', async () => {
      const lineSecret = 'line-channel-secret-abc';
      const line = new LineAdapter();
      await line.initialize({
        accountId: 'line-acct-1',
        channelId: 'line',
        credentials: {
          channelAccessToken: 'mock_line_access_token',
          channelSecret: lineSecret,
        },
        settings: {},
      });
      adapterRegistry.register(line);

      const { fastify } = await createServer({
        pool: mockPool,
        appDek,
        kmsEnvelope,
        jwtSecret: JWT_SECRET,
        stripeWebhookSecret: STRIPE_SECRET,
      });

      const rawPayload = '{"events":[{"type":"follow"}]}';
      const validSig = crypto
        .createHmac('sha256', lineSecret)
        .update(rawPayload)
        .digest('base64');

      const okRes = await fastify.inject({
        method: 'POST',
        url: '/api/webhooks/line',
        headers: {
          'content-type': 'application/json',
          'x-line-signature': validSig,
          'x-chronosend-account-id': 'line-acct-1',
        },
        payload: rawPayload,
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json().result.handled).toBe(true);

      const badRes = await fastify.inject({
        method: 'POST',
        url: '/api/webhooks/line',
        headers: {
          'content-type': 'application/json',
          'x-line-signature': 'invalid-sig',
          'x-chronosend-account-id': 'line-acct-1',
        },
        payload: rawPayload,
      });
      expect(badRes.statusCode).toBe(401);

      await fastify.close();
    });
  });

  describe('3. M7 Auth, CSRF, IDOR Protection (T-M7-01), Quotas & Stripe Billing (T-M7-02)', () => {
    it('signs/verifies HS256 portal tokens and rejects tampered tokens', () => {
      const token = signPortalSessionToken({ userId: 'u-1', tier: 'PRO' }, JWT_SECRET, 300);
      const claims = verifyPortalSessionToken(token, JWT_SECRET);
      expect(claims).toMatchObject({ userId: 'u-1', tier: 'PRO' });
      expect(verifyPortalSessionToken(`${token}tampered`, JWT_SECRET)).toBeNull();
      expect(verifyPortalSessionToken(token, 'wrong-secret-key-123456')).toBeNull();
    });

    it('enforces auth, CSRF Origin on cookie mutations, and user_id IDOR scoping (T-M7-01)', async () => {
      const { fastify } = await createServer({
        pool: mockPool,
        appDek,
        kmsEnvelope,
        jwtSecret: JWT_SECRET,
        stripeWebhookSecret: STRIPE_SECRET,
        allowedOrigins: ['https://app.chronosend.example'],
      });

      // Unauthenticated -> 401
      const unauth = await fastify.inject({ method: 'GET', url: '/api/v1/schedules' });
      expect(unauth.statusCode).toBe(401);

      const aliceToken = signPortalSessionToken({ userId: 'alice', tier: 'PRO' }, JWT_SECRET);
      const cookie = buildSessionCookie(aliceToken, 3600, false);

      // Cookie mutating request with missing/bad Origin -> 403
      const csrfRes = await fastify.inject({
        method: 'DELETE',
        url: '/api/v1/schedules/sched-bobs',
        headers: {
          cookie,
          origin: 'https://evil.attacker.example',
        },
      });
      expect(csrfRes.statusCode).toBe(403);

      // Cross-tenant IDOR attempt via Bearer token -> 404 (strictly scoped to alice)
      vi.mocked(db.findScheduleByIdForUser).mockResolvedValue(null);
      const idorPatch = await fastify.inject({
        method: 'PATCH',
        url: '/api/v1/schedules/sched-bobs',
        headers: { authorization: `Bearer ${aliceToken}` },
        payload: { message: 'hijacked' },
      });
      expect(idorPatch.statusCode).toBe(404);
      expect(db.findScheduleByIdForUser).toHaveBeenCalledWith(mockPool, 'sched-bobs', 'alice');

      await fastify.close();
    });

    it('verifies Stripe signature, enforces 300s replay window, and deduplicates replays (T-M7-02)', async () => {
      const eventBus = new PortalEventBus();
      const emitted: unknown[] = [];
      eventBus.subscribe('user-stripe-1', (ev) => emitted.push(ev));

      const { fastify } = await createServer({
        pool: mockPool,
        appDek,
        kmsEnvelope,
        jwtSecret: JWT_SECRET,
        stripeWebhookSecret: STRIPE_SECRET,
        eventBus,
      });

      const nowSec = Math.floor(Date.now() / 1000);
      const rawBody = JSON.stringify({
        id: 'evt_stripe_001',
        type: 'customer.subscription.created',
        data: {
          object: {
            id: 'sub_001',
            customer: 'cus_001',
            status: 'active',
            current_period_end: nowSec + 86400 * 30,
            metadata: { userId: 'user-stripe-1', tier: 'PRO' },
          },
        },
      });

      // Forged signature -> 401
      const forged = await fastify.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': `t=${nowSec},v1=${'a'.repeat(64)}`,
        },
        payload: rawBody,
      });
      expect(forged.statusCode).toBe(401);

      // Expired timestamp (>300s) -> 401
      const expiredTs = nowSec - 301;
      const expired = await fastify.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': signStripePayload(rawBody, STRIPE_SECRET, expiredTs),
        },
        payload: rawBody,
      });
      expect(expired.statusCode).toBe(401);

      // Valid signature -> 200 & upsertUserSubscription
      const validHeader = signStripePayload(rawBody, STRIPE_SECRET, nowSec);
      const ok = await fastify.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': validHeader,
        },
        payload: rawBody,
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ status: 'processed', eventId: 'evt_stripe_001' });
      expect(db.upsertUserSubscription).toHaveBeenCalledWith(
        mockPool,
        expect.objectContaining({
          userId: 'user-stripe-1',
          tier: 'PRO',
          status: 'ACTIVE',
        }),
      );
      expect(emitted).toHaveLength(1);

      // Duplicate replay -> 200 duplicate without double-upsert
      vi.mocked(db.tryRecordInboundWebhookEvent).mockResolvedValueOnce(false);
      const dup = await fastify.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': validHeader,
        },
        payload: rawBody,
      });
      expect(dup.statusCode).toBe(200);
      expect(dup.json()).toMatchObject({ status: 'duplicate', eventId: 'evt_stripe_001' });
      expect(db.upsertUserSubscription).toHaveBeenCalledTimes(1);

      await fastify.close();
    });

    it('enforces FREE, PRO, and BUSINESS tier quota limits', async () => {
      expect(TIER_QUOTA_LIMITS.FREE.maxMonthly).toBe(20);
      expect(TIER_QUOTA_LIMITS.PRO.maxMonthly).toBe(1500);
      expect(TIER_QUOTA_LIMITS.BUSINESS.maxMonthly).toBe(25000);

      const freeBlocked = await checkSenderQuotasAndSpam(mockPool, {
        userId: 'u-free',
        monthlyScheduledCount: 20,
        tier: 'FREE',
      });
      expect(freeBlocked.allowed).toBe(false);
      expect(freeBlocked.reason).toBe('MONTHLY_LIMIT_EXCEEDED');

      const proAllowed = await checkSenderQuotasAndSpam(mockPool, {
        userId: 'u-pro',
        monthlyScheduledCount: 20,
        tier: 'PRO',
      });
      expect(proAllowed.allowed).toBe(true);
    });
  });

  describe('4. Bulk CSV Formula Sanitization (T-M7-03), Signal QR Pairing & SSE EventBus', () => {
    it('strips leading formula injection prefixes from CSV cells', () => {
      expect(sanitizeCsvCell('=CMD|\' /C calc\'!A0')).toBe("CMD|' /C calc'!A0");
      expect(sanitizeCsvCell('+1+1')).toBe('1+1');
      expect(sanitizeCsvCell('-2+3')).toBe('2+3');
      expect(sanitizeCsvCell('@SUM(A1:A2)')).toBe('SUM(A1:A2)');
    });

    it('processes bulk CSV with formula sanitization and rejects >1000 rows (T-M7-03)', async () => {
      vi.mocked(db.createScheduleImportBatch).mockResolvedValue({
        id: 'batch-1',
        user_id: 'user-csv',
        total_rows: 1,
        accepted_rows: 0,
        rejected_rows: 0,
        status: 'PROCESSING',
        created_at: new Date(),
        updated_at: new Date(),
      });
      vi.mocked(db.completeScheduleImportBatch).mockResolvedValue({
        id: 'batch-1',
        user_id: 'user-csv',
        total_rows: 1,
        accepted_rows: 1,
        rejected_rows: 0,
        status: 'COMPLETED',
        created_at: new Date(),
        updated_at: new Date(),
      });

      const eventBus = new PortalEventBus();
      const events: string[] = [];
      eventBus.subscribe('user-csv', (ev) => events.push(ev.type));

      const { fastify } = await createServer({
        pool: mockPool,
        appDek,
        kmsEnvelope,
        jwtSecret: JWT_SECRET,
        stripeWebhookSecret: STRIPE_SECRET,
        eventBus,
      });

      const token = signPortalSessionToken({ userId: 'user-csv', tier: 'PRO' }, JWT_SECRET);

      const csv = [
        'recipient_e164,scheduled_at,message,recipient_name',
        '+14155550199,2027-06-01T12:00:00Z,=CMD|calc!A0,@Bob',
      ].join('\n');

      const ok = await fastify.inject({
        method: 'POST',
        url: '/api/v1/schedules/bulk-csv',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'text/csv',
        },
        payload: csv,
      });
      expect(ok.statusCode).toBe(200);
      const body = ok.json();
      expect(body.acceptedRows).toBe(1);
      expect(body.sanitizedPreview[0].message).not.toMatch(/^[=+\-@]/);
      expect(body.sanitizedPreview[0].recipientName).toBe('Bob');
      expect(events).toContain('bulk_csv.progress');
      expect(events).toContain('bulk_csv.completed');

      // >1000 rows -> 400
      const tooManyRows = Array.from(
        { length: 1001 },
        () => '+14155550199,2027-06-01T12:00:00Z,Hello,Alice',
      ).join('\n');
      const rejected = await fastify.inject({
        method: 'POST',
        url: '/api/v1/schedules/bulk-csv',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'text/csv',
        },
        payload: tooManyRows,
      });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json().error).toBe('CSV_ROW_LIMIT_EXCEEDED');

      await fastify.close();
    });

    it('starts Signal secondary-device QR pairing and saves PENDING_PAIRING session', async () => {
      const signal = new SignalAdapter();
      await signal.initialize({
        accountId: 'sig-acct-1',
        channelId: 'signal',
        credentials: { authToken: 'mock_signal_token', account: '+14155550100' },
        settings: { endpoint: 'http://127.0.0.1:8080/api/v1/rpc' },
      });
      adapterRegistry.register(signal);

      vi.mocked(db.upsertPlatformSession).mockResolvedValue({
        id: 'plat-sess-1',
        user_id: 'user-sig',
        channel_id: 'signal',
        account_identifier: 'sig-acct-1',
        status: 'PENDING_PAIRING',
      } as db.UserPlatformSessionRow);

      const { fastify } = await createServer({
        pool: mockPool,
        appDek,
        kmsEnvelope,
        jwtSecret: JWT_SECRET,
        stripeWebhookSecret: STRIPE_SECRET,
      });
      const token = signPortalSessionToken({ userId: 'user-sig', tier: 'FREE' }, JWT_SECRET);

      const res = await fastify.inject({
        method: 'POST',
        url: '/api/v1/channels/signal/pair',
        headers: { authorization: `Bearer ${token}` },
        payload: { accountId: 'sig-acct-1', deviceName: 'Chronosend Web' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe('PENDING_PAIRING');
      expect(res.json().provisioningUri).toMatch(/^sgnl:\/\/linkdevice\?/);
      expect(db.upsertPlatformSession).toHaveBeenCalledWith(
        mockPool,
        expect.objectContaining({
          userId: 'user-sig',
          channelId: 'signal',
          status: 'PENDING_PAIRING',
        }),
      );

      await fastify.close();
    });
  });
});
