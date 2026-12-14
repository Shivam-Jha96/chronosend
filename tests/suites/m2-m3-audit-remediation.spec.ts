import { createHmac } from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  AppDekKeyRing,
  KmsEnvelopeService,
  LocalDevKmsProvider,
  computePhoneBlindIndex,
} from '@chronosend/crypto';
import * as db from '@chronosend/database';
import {
  MetaApiError,
  WhatsAppCloudApiAdapter,
  parseRetryAfterHeader,
} from '@chronosend/adapter-whatsapp-cloud-api';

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
    confirmLatestPersonalSend: vi.fn(),
    triggerImmediateBotRelay: vi.fn(),
    findScheduleByIdForUser: vi.fn(),
    updateScheduleMessageContent: vi.fn(),
    expireUnconfirmedPersonalOnly: vi.fn(),
    isGlobalCircuitBreakerActive: vi.fn(),
    listCasEligibleFallbackCandidates: vi.fn(),
    claimBotRelayCasLease: vi.fn(),
    recordBotRelayFailure: vi.fn(),
  };
});

import { createServer } from '../../apps/api-gateway/src/server.js';
import {
  resolveAppDekKeyRing,
  resolveKmsProvider,
} from '../../apps/api-gateway/src/index.js';
import { routeInboundWhatsAppMessage } from '../../apps/api-gateway/src/webhooks/inbound-router.js';
import { handleTier1PerSenderOptOut } from '../../apps/api-gateway/src/services/opt-out.service.js';
import { WabaQualityMonitorService } from '../../apps/api-gateway/src/services/waba-quality-monitor.service.js';
import { HybridLifecycleEngine } from '../../apps/delivery-worker/src/hybrid-lifecycle.engine.js';
import {
  resolveWorkerAppDek,
  resolveWorkerKmsProvider,
} from '../../apps/delivery-worker/src/index.js';

const APP_SECRET = 'audit-remediation-secret';
const VERIFY_TOKEN = 'audit-verify-token';
const PEPPER = 'default-dev-pepper-at-least-32-bytes!!';

function signBody(body: unknown): string {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return 'sha256=' + createHmac('sha256', APP_SECRET).update(raw).digest('hex');
}

function makeTestAppDek(): AppDekKeyRing {
  return new AppDekKeyRing({ 1: Buffer.alloc(32, 0x33) }, 1);
}

function makeTestKms(): KmsEnvelopeService {
  return new KmsEnvelopeService(
    new LocalDevKmsProvider(Buffer.alloc(32, 0x44)),
    'local-dev-key',
  );
}

function makeFullMockAdapter() {
  return {
    sendText: vi.fn().mockResolvedValue({ wamid: 'wamid.text.1' }),
    sendTemplate: vi.fn().mockResolvedValue({ wamid: 'wamid.tpl.1' }),
    sendInteractiveButtons: vi.fn().mockResolvedValue({ wamid: 'wamid.btn.1' }),
    sendInteractiveList: vi.fn().mockResolvedValue({ wamid: 'wamid.list.1' }),
    getPhoneNumberQualityRating: vi.fn().mockResolvedValue('GREEN'),
  } as unknown as WhatsAppCloudApiAdapter & {
    sendText: ReturnType<typeof vi.fn>;
    sendTemplate: ReturnType<typeof vi.fn>;
    sendInteractiveButtons: ReturnType<typeof vi.fn>;
    sendInteractiveList: ReturnType<typeof vi.fn>;
    getPhoneNumberQualityRating: ReturnType<typeof vi.fn>;
  };
}

describe('M0–M3 Audit Remediation Regression Suite (#42, #43, #44, #45, #2)', () => {
  const mockPool = {} as any;
  let appDek: AppDekKeyRing;
  let kmsEnvelope: KmsEnvelopeService;
  let adapter: ReturnType<typeof makeFullMockAdapter>;

  beforeEach(() => {
    vi.clearAllMocks();
    appDek = makeTestAppDek();
    kmsEnvelope = makeTestKms();
    adapter = makeFullMockAdapter();
  });

  describe('#42 Production Entrypoints, Quality Update & Status Error Webhooks', () => {
    it('processes phone_number_quality_update, status error signals (131051/131056), profile.name, and rejects stub /api/schedules', async () => {
      const qualityMonitor = new WabaQualityMonitorService(
        mockPool,
        adapter,
        appDek,
      );
      const recordSignalSpy = vi.spyOn(qualityMonitor, 'recordSignal');
      const ratingSpy = vi.spyOn(qualityMonitor, 'handleQualityRatingChange');
      vi.mocked(db.setGlobalCircuitBreaker).mockResolvedValue(1);
      vi.mocked(db.getUsersWithActiveAutoFallback).mockResolvedValue([]);
      vi.mocked(db.tryRecordInboundWebhookEvent).mockResolvedValue(true);
      vi.mocked(db.upsertUserFromWebhook).mockResolvedValue({
        id: 'u-alice',
        sender_phone_hash: 'hash-alice',
        sender_phone_encrypted: appDek.encryptProfileField('+14155550100'),
        sender_name_encrypted: appDek.encryptProfileField('Alice Real'),
        timezone: 'America/New_York',
        monthly_scheduled_count: 0,
      } as db.UserRow);
      vi.mocked(db.getActiveConversationState).mockResolvedValue(null);
      vi.mocked(db.upsertInboundOptIn).mockResolvedValue(undefined);

      const { fastify } = await createServer({
        whatsapp: {
          appSecret: APP_SECRET,
          verifyToken: VERIFY_TOKEN,
          pool: mockPool,
          qualityMonitor,
          routerDeps: {
            pool: mockPool,
            adapter,
            appDek,
            kmsEnvelope,
            wabaPhoneE164: '+14155550000',
            blindIndexPepper: PEPPER,
          },
        },
      });

      // 1. Stub /api/schedules returns 501 NOT_IMPLEMENTED
      const stubRes = await fastify.inject({
        method: 'POST',
        url: '/api/schedules',
        payload: { text: 'hello' },
      });
      expect(stubRes.statusCode).toBe(501);

      // 2. Webhook carrying quality update + status 131051 + inbound message with contacts[0].profile.name
      const payload = {
        entry: [
          {
            changes: [
              {
                field: 'phone_number_quality_update',
                value: { quality_rating: 'YELLOW' },
              },
              {
                field: 'messages',
                value: {
                  statuses: [
                    {
                      id: 'wamid.failed.1',
                      status: 'failed',
                      errors: [{ code: 131051, title: 'Unsupported message' }],
                    },
                  ],
                  contacts: [
                    { wa_id: '14155550100', profile: { name: 'Alice Real' } },
                  ],
                  messages: [
                    {
                      id: 'wamid.in.profile',
                      from: '14155550100',
                      type: 'text',
                      timestamp: String(Math.floor(Date.now() / 1000)),
                      text: { body: 'START' },
                    },
                  ],
                },
              },
            ],
          },
        ],
      };

      const res = await fastify.inject({
        method: 'POST',
        url: '/webhooks/whatsapp',
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256': signBody(payload),
        },
        payload,
      });
      expect(res.statusCode).toBe(200);

      await new Promise((r) => setTimeout(r, 30));

      expect(recordSignalSpy).toHaveBeenCalledWith(1);
      expect(ratingSpy).toHaveBeenCalledWith('YELLOW');
      expect(db.upsertUserFromWebhook).toHaveBeenCalledTimes(1);
      const upsertCall = vi.mocked(db.upsertUserFromWebhook).mock.calls[0]![1];
      expect(
        appDek.decryptProfileField(upsertCall.senderNameEncrypted).plaintext,
      ).toBe('Alice Real');
      expect(upsertCall.preserveExistingName).toBe(false);

      const metricsRes = await fastify.inject({ method: 'GET', url: '/metrics' });
      expect(metricsRes.body).toContain('scheduler_meta_errors_total{code="131051"} 1');
      expect(metricsRes.body).toContain('scheduler_waba_quality_state 1');

      await fastify.close();
    }, 15_000);

    it('enforces fail-closed production APP_DEK_MAP and resolves HttpMockKmsProvider when KMS_ENDPOINT_URL is set', () => {
      expect(() =>
        resolveAppDekKeyRing({ NODE_ENV: 'production' } as any),
      ).toThrow('APP_DEK_MAP is required in production');
      expect(() =>
        resolveWorkerAppDek({ NODE_ENV: 'production' } as any),
      ).toThrow('APP_DEK_MAP is required in production');

      const gwKms = resolveKmsProvider({
        NODE_ENV: 'development',
        KMS_ENDPOINT_URL: 'http://localhost:4010',
      } as any);
      const workerKms = resolveWorkerKmsProvider({
        NODE_ENV: 'development',
        KMS_ENDPOINT_URL: 'http://localhost:4010',
      } as any);
      expect(gwKms.constructor.name).toBe('HttpMockKmsProvider');
      expect(workerKms.constructor.name).toBe('HttpMockKmsProvider');
    });
  });

  describe('#43 Compliance: START/YES source, STOP false-positive fix & Stateless List Replies', () => {
    it('passes INBOUND_START / INBOUND_YES and resolves explicit sender invite phone on START <phone>', async () => {
      vi.mocked(db.upsertUserFromWebhook).mockResolvedValue({
        id: 'u-bob',
        sender_phone_hash: computePhoneBlindIndex('+14155550199', PEPPER),
        sender_phone_encrypted: appDek.encryptProfileField('+14155550199'),
        sender_name_encrypted: appDek.encryptProfileField('Bob'),
        timezone: 'America/New_York',
        monthly_scheduled_count: 0,
      } as db.UserRow);
      vi.mocked(db.getActiveConversationState).mockResolvedValue(null);
      const optInSpy = vi.mocked(db.upsertInboundOptIn).mockResolvedValue(undefined);

      const deps = {
        pool: mockPool,
        adapter,
        appDek,
        kmsEnvelope,
        wabaPhoneE164: '+14155550000',
        blindIndexPepper: PEPPER,
      };

      await routeInboundWhatsAppMessage(deps, {
        id: 'm-start',
        from: '14155550199',
        type: 'text',
        timestamp: '1700000000',
        text: { body: 'START +14155550100' },
      });

      expect(optInSpy).toHaveBeenCalledWith(mockPool, {
        senderPhoneHash: computePhoneBlindIndex('+14155550100', PEPPER),
        recipientPhoneHash: computePhoneBlindIndex('+14155550199', PEPPER),
        source: 'INBOUND_START',
        metaMessageId: 'm-start',
      });

      await routeInboundWhatsAppMessage(deps, {
        id: 'm-yes',
        from: '14155550199',
        type: 'text',
        timestamp: '1700000001',
        text: { body: 'YES' },
      });

      expect(optInSpy).toHaveBeenLastCalledWith(
        mockPool,
        expect.objectContaining({
          source: 'INBOUND_YES',
          metaMessageId: 'm-yes',
        }),
      );
    });

    it('does NOT misclassify "Stop by the store at 5pm" as a Tier-1 opt-out', async () => {
      vi.mocked(db.upsertUserFromWebhook).mockResolvedValue({
        id: 'u-alice',
        sender_phone_hash: 'h-alice',
        sender_phone_encrypted: appDek.encryptProfileField('+14155550100'),
        sender_name_encrypted: appDek.encryptProfileField('Alice'),
        timezone: 'America/New_York',
        monthly_scheduled_count: 0,
      } as db.UserRow);
      vi.mocked(db.getActiveConversationState).mockResolvedValue(null);
      vi.mocked(db.countActive24hSchedules).mockResolvedValue(0);
      vi.mocked(db.countDistinctRecipientsForContentHash1h).mockResolvedValue(0);
      vi.mocked(db.getConsentState).mockResolvedValue('OPTED_IN');
      vi.mocked(db.createScheduledMessage).mockResolvedValue({
        id: 'sched-stop-msg',
      } as db.ScheduledMessageRow);

      await routeInboundWhatsAppMessage(
        {
          pool: mockPool,
          adapter,
          appDek,
          kmsEnvelope,
          wabaPhoneE164: '+14155550000',
          blindIndexPepper: PEPPER,
        },
        {
          id: 'm-natural-stop',
          from: '14155550100',
          type: 'text',
          timestamp: '1700000002',
          text: { body: 'Stop by the store at 5pm' },
        },
      );

      expect(db.listActiveSendersForRecipient).not.toHaveBeenCalled();
      expect(db.executeTier1PerSenderOptOutTx).not.toHaveBeenCalled();
      expect(db.createScheduledMessage).not.toHaveBeenCalled();

      // And a valid schedule containing the word "stop" in its body creates cleanly without triggering opt-out
      await routeInboundWhatsAppMessage(
        {
          pool: mockPool,
          adapter,
          appDek,
          kmsEnvelope,
          wabaPhoneE164: '+14155550000',
          blindIndexPepper: PEPPER,
        },
        {
          id: 'm-schedule-with-stop',
          from: '14155550100',
          type: 'text',
          timestamp: '1700000003',
          text: {
            body: 'Remind Bob (+14155550199) in 30 minutes: Stop by the store at 5pm',
          },
        },
      );

      expect(db.listActiveSendersForRecipient).not.toHaveBeenCalled();
      expect(db.executeTier1PerSenderOptOutTx).not.toHaveBeenCalled();
      expect(db.createScheduledMessage).toHaveBeenCalledTimes(1);
    });

    it('sends stateless interactive list (UNSUB_PAIR / UNSUB_ALL) on Tier-1 collision and handles list_reply callbacks', async () => {
      vi.mocked(db.listActiveSendersForRecipient).mockResolvedValue([
        {
          sender_phone_hash: 'hash-alice-1',
          sender_phone_encrypted: appDek.encryptProfileField('+14155550101'),
          sender_name_encrypted: appDek.encryptProfileField('Alice'),
        },
        {
          sender_phone_hash: 'hash-alice-2',
          sender_phone_encrypted: appDek.encryptProfileField('+14155550102'),
          sender_name_encrypted: appDek.encryptProfileField('Alice'),
        },
      ]);
      vi.mocked(db.upsertConversationState).mockResolvedValue({} as any);

      const res = await handleTier1PerSenderOptOut(
        { pool: mockPool, adapter, appDek, blindIndexPepper: PEPPER },
        { recipientE164: '+14155550199', targetSenderName: 'Alice' },
      );

      expect(res.status).toBe('DISAMBIGUATION_REQUIRED');
      expect(adapter.sendInteractiveList).toHaveBeenCalledTimes(1);
      const listSections = adapter.sendInteractiveList.mock.calls[0]![3];
      const rowIds = listSections[0].rows.map((r: { id: string }) => r.id);
      expect(rowIds).toEqual([
        'UNSUB_PAIR:hash-alice-1',
        'UNSUB_PAIR:hash-alice-2',
        'UNSUB_ALL',
      ]);

      // Now simulate stateless list_reply webhook (UNSUB_PAIR:<hash>)
      vi.mocked(db.upsertUserFromWebhook).mockResolvedValue({
        id: 'u-bob',
        sender_phone_hash: computePhoneBlindIndex('+14155550199', PEPPER),
      } as db.UserRow);
      vi.mocked(db.executeTier1PerSenderOptOutTx).mockResolvedValue([]);
      vi.mocked(db.clearConversationState).mockResolvedValue(undefined);

      await routeInboundWhatsAppMessage(
        {
          pool: mockPool,
          adapter,
          appDek,
          kmsEnvelope,
          wabaPhoneE164: '+14155550000',
          blindIndexPepper: PEPPER,
        },
        {
          id: 'm-list-pair',
          from: '14155550199',
          type: 'interactive',
          timestamp: '1700000003',
          interactive: {
            type: 'list_reply',
            list_reply: { id: 'UNSUB_PAIR:hash-alice-1', title: 'Alice' },
          },
        },
      );

      expect(db.executeTier1PerSenderOptOutTx).toHaveBeenCalledWith(mockPool, {
        recipientPhoneHash: computePhoneBlindIndex('+14155550199', PEPPER),
        senderPhoneHash: 'hash-alice-1',
        metaMessageId: 'm-list-pair',
      });

      // And stateless UNSUB_ALL
      vi.mocked(db.executeTier2GlobalOptOutTx).mockResolvedValue([]);
      await routeInboundWhatsAppMessage(
        {
          pool: mockPool,
          adapter,
          appDek,
          kmsEnvelope,
          wabaPhoneE164: '+14155550000',
          blindIndexPepper: PEPPER,
        },
        {
          id: 'm-list-all',
          from: '14155550199',
          type: 'interactive',
          timestamp: '1700000004',
          interactive: {
            type: 'list_reply',
            list_reply: { id: 'UNSUB_ALL', title: 'Unsubscribe All' },
          },
        },
      );
      expect(db.executeTier2GlobalOptOutTx).toHaveBeenCalledTimes(1);
    });
  });

  describe('#44 & #2 Contact-Card Continuation, M3 Button Mutations & 429 Retry-After', () => {
    it('accepts WhatsApp contacts vCard during AWAITING_RECIPIENT_E164 instead of rejecting as media', async () => {
      const senderHash = computePhoneBlindIndex('+14155550100', PEPPER);
      vi.mocked(db.upsertUserFromWebhook).mockResolvedValue({
        id: 'u-alice',
        sender_phone_hash: senderHash,
        sender_phone_encrypted: appDek.encryptProfileField('+14155550100'),
        sender_name_encrypted: appDek.encryptProfileField('Alice'),
        timezone: 'America/New_York',
        monthly_scheduled_count: 0,
      } as db.UserRow);
      vi.mocked(db.getActiveConversationState).mockResolvedValue({
        sender_phone_hash: senderHash,
        state_step: 'AWAITING_RECIPIENT_E164',
        draft_payload_encrypted: appDek.encryptProfileField(
          JSON.stringify({
            recipientName: 'Bob',
            scheduledAtIso: new Date(Date.now() + 3600_000).toISOString(),
            messageBody: 'See you at lunch!',
          }),
        ),
        dek_encrypted: null,
        version: 1,
        expires_at: new Date(Date.now() + 600_000),
        updated_at: new Date(),
      });
      vi.mocked(db.clearConversationState).mockResolvedValue(undefined);
      vi.mocked(db.getConsentState).mockResolvedValue('OPTED_IN');
      vi.mocked(db.createScheduledMessage).mockResolvedValue({
        id: 'sched-vcard-1',
      } as db.ScheduledMessageRow);

      await routeInboundWhatsAppMessage(
        {
          pool: mockPool,
          adapter,
          appDek,
          kmsEnvelope,
          wabaPhoneE164: '+14155550000',
          blindIndexPepper: PEPPER,
        },
        {
          id: 'm-vcard',
          from: '14155550100',
          type: 'contacts',
          timestamp: '1700000010',
          contacts: [
            {
              name: { formatted_name: 'Bob Contact' },
              phones: [{ wa_id: '14155550199', phone: '+1 415-555-0199' }],
            },
          ],
        },
      );

      expect(db.clearConversationState).toHaveBeenCalledWith(mockPool, senderHash);
      expect(db.createScheduledMessage).toHaveBeenCalledTimes(1);
      expect(adapter.sendInteractiveButtons).toHaveBeenCalledTimes(1);
    });

    it('wires BOT_RELAY:<id>, EDIT_JOB:<id> -> follow-up text, and BTN_CONFIRM_SENT to DB mutations', async () => {
      const senderHash = computePhoneBlindIndex('+14155550100', PEPPER);
      vi.mocked(db.upsertUserFromWebhook).mockResolvedValue({
        id: 'u-alice',
        sender_phone_hash: senderHash,
        sender_phone_encrypted: appDek.encryptProfileField('+14155550100'),
        sender_name_encrypted: appDek.encryptProfileField('Alice'),
        timezone: 'America/New_York',
        monthly_scheduled_count: 0,
      } as db.UserRow);
      vi.mocked(db.triggerImmediateBotRelay).mockResolvedValue({
        id: 'sched-42',
      } as db.ScheduledMessageRow);
      vi.mocked(db.confirmLatestPersonalSend).mockResolvedValue({
        id: 'sched-42',
      } as db.ScheduledMessageRow);
      let savedEditState: db.ConversationStateRow | null = null;
      vi.mocked(db.upsertConversationState).mockImplementation(async (_p, inp) => {
        savedEditState = {
          sender_phone_hash: inp.senderPhoneHash,
          state_step: inp.stateStep,
          draft_payload_encrypted: inp.draftPayloadEncrypted ?? null,
          dek_encrypted: null,
          version: 1,
          expires_at: new Date(Date.now() + 600_000),
          updated_at: new Date(),
        };
        return savedEditState;
      });

      const deps = {
        pool: mockPool,
        adapter,
        appDek,
        kmsEnvelope,
        wabaPhoneE164: '+14155550000',
        blindIndexPepper: PEPPER,
      };

      // 1. BOT_RELAY:<id>
      await routeInboundWhatsAppMessage(deps, {
        id: 'm-relay',
        from: '14155550100',
        type: 'interactive',
        timestamp: '1700000020',
        interactive: {
          type: 'button_reply',
          button_reply: { id: 'BOT_RELAY:sched-42', title: 'Send via Bot' },
        },
      });
      expect(db.triggerImmediateBotRelay).toHaveBeenCalledWith(
        mockPool,
        'sched-42',
        'u-alice',
      );

      // 2. BTN_CONFIRM_SENT
      await routeInboundWhatsAppMessage(deps, {
        id: 'm-confirm',
        from: '14155550100',
        type: 'interactive',
        timestamp: '1700000021',
        interactive: {
          type: 'button_reply',
          button_reply: { id: 'BTN_CONFIRM_SENT', title: 'I Sent It' },
        },
      });
      expect(db.confirmLatestPersonalSend).toHaveBeenCalledWith(
        mockPool,
        'u-alice',
      );

      // 3. EDIT_JOB:<id> -> persists AWAITING_EDIT_MESSAGE -> follow-up updates DB
      await routeInboundWhatsAppMessage(deps, {
        id: 'm-edit-btn',
        from: '14155550100',
        type: 'interactive',
        timestamp: '1700000022',
        interactive: {
          type: 'button_reply',
          button_reply: { id: 'EDIT_JOB:sched-42', title: 'Edit' },
        },
      });
      expect(savedEditState?.state_step).toBe('AWAITING_EDIT_MESSAGE');

      vi.mocked(db.getActiveConversationState).mockResolvedValue(savedEditState);
      vi.mocked(db.findScheduleByIdForUser).mockResolvedValue({
        id: 'sched-42',
        user_id: 'u-alice',
        recipient_phone_encrypted: appDek.encryptProfileField('+14155550199'),
      } as db.ScheduledMessageRow);
      vi.mocked(db.updateScheduleMessageContent).mockResolvedValue({
        id: 'sched-42',
      } as db.ScheduledMessageRow);
      vi.mocked(db.clearConversationState).mockResolvedValue(undefined);

      await routeInboundWhatsAppMessage(deps, {
        id: 'm-edit-text',
        from: '14155550100',
        type: 'text',
        timestamp: '1700000023',
        text: { body: 'Updated birthday message!' },
      });

      expect(db.updateScheduleMessageContent).toHaveBeenCalledWith(
        mockPool,
        'sched-42',
        'u-alice',
        expect.objectContaining({
          waMeLink: 'https://wa.me/14155550199?text=Updated%20birthday%20message!',
        }),
      );
      expect(db.clearConversationState).toHaveBeenCalledWith(mockPool, senderHash);
    });

    it('parses HTTP 429 Retry-After header in WhatsAppCloudApiAdapter and forwards retryAfterSeconds in HybridLifecycleEngine', async () => {
      expect(parseRetryAfterHeader('45')).toBe(45);
      expect(parseRetryAfterHeader(null)).toBeUndefined();

      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              code: 130429,
              message: 'Rate limit hit',
              fbtrace_id: 'trace-429',
            },
          }),
          {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'retry-after': '42',
            },
          },
        ),
      );

      const realAdapter = new WhatsAppCloudApiAdapter({
        baseUrl: 'https://graph.facebook.com',
        apiVersion: 'v22.0',
        phoneNumberId: '15551234567',
        systemUserToken: 'token',
        fetchImpl: mockFetch as any,
      });

      let caught: unknown;
      try {
        await realAdapter.sendText('+14155550199', 'Hello');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MetaApiError);
      expect((caught as MetaApiError).status).toBe(429);
      expect((caught as MetaApiError).retryAfterSeconds).toBe(42);

      // Verify HybridLifecycleEngine passes retryAfterSeconds to recordBotRelayFailure
      const sealed = await kmsEnvelope.encryptMessage('Retry test');
      const candidateRow = {
        id: 'msg-429',
        user_id: 'u1',
        sender_phone_encrypted: appDek.encryptProfileField('+14155550100'),
        sender_name_encrypted: appDek.encryptProfileField('Alice'),
        recipient_phone_encrypted: appDek.encryptProfileField('+14155550199'),
        message_content_encrypted: sealed.messageContentEncrypted,
        dek_encrypted: sealed.dekEncrypted,
        kms_key_id: sealed.kmsKeyId,
        idempotency_key: 'idem-429',
        version: 1,
      };

      const failingAdapter = {
        sendTemplate: vi.fn().mockRejectedValue(
          new MetaApiError({
            status: 429,
            code: 130429,
            message: 'Rate limit hit',
            fbtraceId: 'trace-429',
            retryAfterSeconds: 42,
          }),
        ),
      };

      vi.mocked(db.expireUnconfirmedPersonalOnly).mockResolvedValueOnce([]);
      vi.mocked(db.isGlobalCircuitBreakerActive).mockResolvedValueOnce(false);
      vi.mocked(db.listCasEligibleFallbackCandidates).mockResolvedValueOnce([
        candidateRow as any,
      ]);
      vi.mocked(db.claimBotRelayCasLease).mockResolvedValueOnce({
        ...candidateRow,
        version: 2,
      } as any);
      vi.mocked(db.recordBotRelayFailure).mockResolvedValueOnce({} as any);

      const engine = new HybridLifecycleEngine({
        pool: mockPool,
        adapter: failingAdapter,
        kmsEnvelope,
        appDek,
        workerId: 'worker-429',
      });

      const result = await engine.processDueFallbackOrExpiry();
      expect(result.failed).toBe(1);
      expect(db.recordBotRelayFailure).toHaveBeenCalledWith(
        mockPool,
        expect.objectContaining({
          messageId: 'msg-429',
          workerId: 'worker-429',
          permanent: false,
          retryAfterSeconds: 42,
        }),
      );
    });
  });
});
