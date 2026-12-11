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
  type WhatsAppCloudApiAdapter,
} from '@chronosend/adapter-whatsapp-cloud-api';

vi.mock('@chronosend/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@chronosend/database')>();
  return {
    ...actual,
    upsertUserFromWebhook: vi.fn(),
    getActiveConversationState: vi.fn(),
    clearConversationState: vi.fn(),
    upsertConversationState: vi.fn(),
    updateUserTimezone: vi.fn(),
    listSchedulesForUser: vi.fn(),
    cancelScheduleForUser: vi.fn(),
    findScheduleByIdForUser: vi.fn(),
    updateScheduleMessageContent: vi.fn(),
    updateScheduleTimeForUser: vi.fn(),
    setScheduleAutoFallbackForUser: vi.fn(),
    countActive24hSchedules: vi.fn(),
    countDistinctRecipientsForContentHash1h: vi.fn(),
    getConsentState: vi.fn(),
    createScheduledMessage: vi.fn(),
    expireUnconfirmedPersonalOnly: vi.fn(),
    isGlobalCircuitBreakerActive: vi.fn(),
    listCasEligibleFallbackCandidates: vi.fn(),
    claimBotRelayCasLease: vi.fn(),
    recordBotRelayFailure: vi.fn(),
  };
});

import { routeInboundWhatsAppMessage } from '../../apps/api-gateway/src/webhooks/inbound-router.js';
import {
  isValidIanaTimeZone,
  isValidRepeatRule,
  parseScheduleDateTime,
  parseSlashCommand,
} from '../../apps/api-gateway/src/services/slash-command.service.js';
import { HybridLifecycleEngine } from '../../apps/delivery-worker/src/hybrid-lifecycle.engine.js';

const PEPPER = 'default-dev-pepper-at-least-32-bytes!!';

function makeAppDek(): AppDekKeyRing {
  return new AppDekKeyRing({ 1: Buffer.alloc(32, 0x51) }, 1);
}

function makeKms(): KmsEnvelopeService {
  return new KmsEnvelopeService(
    new LocalDevKmsProvider(Buffer.alloc(32, 0x62)),
    'local-dev-key',
  );
}

function makeMockAdapter() {
  return {
    sendText: vi.fn().mockResolvedValue({ wamid: 'wamid.txt.1' }),
    sendTemplate: vi.fn().mockResolvedValue({ wamid: 'wamid.tpl.1' }),
    sendInteractiveButtons: vi.fn().mockResolvedValue({ wamid: 'wamid.btn.1' }),
    sendInteractiveList: vi.fn().mockResolvedValue({ wamid: 'wamid.list.1' }),
  } as unknown as WhatsAppCloudApiAdapter & {
    sendText: ReturnType<typeof vi.fn>;
    sendTemplate: ReturnType<typeof vi.fn>;
    sendInteractiveButtons: ReturnType<typeof vi.fn>;
    sendInteractiveList: ReturnType<typeof vi.fn>;
  };
}

describe('Milestone M5 (#48 EPIC-03-P2) — Phase-2 Power-User Slash Grammar (FR-CLI-03..06)', () => {
  const mockPool = {} as any;
  let appDek: AppDekKeyRing;
  let kmsEnvelope: KmsEnvelopeService;
  let adapter: ReturnType<typeof makeMockAdapter>;
  let aliceUser: db.UserRow;

  beforeEach(() => {
    vi.clearAllMocks();
    appDek = makeAppDek();
    kmsEnvelope = makeKms();
    adapter = makeMockAdapter();
    aliceUser = {
      id: 'user-alice-1',
      sender_phone_hash: computePhoneBlindIndex('+14155550100', PEPPER),
      sender_phone_encrypted: appDek.encryptProfileField('+14155550100'),
      sender_name_encrypted: appDek.encryptProfileField('Alice'),
      timezone: 'Asia/Kolkata',
      monthly_quota_period: '2026-12',
      monthly_scheduled_count: 1,
      rolling_24h_scheduled_count: 1,
      is_circuit_breaker_active: false,
      created_at: new Date(),
      updated_at: new Date(),
    };
    vi.mocked(db.upsertUserFromWebhook).mockResolvedValue(aliceUser);
    vi.mocked(db.getActiveConversationState).mockResolvedValue(null);
  });

  function makeRouterDeps(enablePhase2SlashCommands = true) {
    return {
      pool: mockPool,
      adapter,
      appDek,
      kmsEnvelope,
      nluEndpointUrl: 'http://nlu.local/parse',
      wabaPhoneE164: '+14155550000',
      blindIndexPepper: PEPPER,
      enablePhase2SlashCommands,
    };
  }

  describe('1. Pure Parser & Validators', () => {
    it('validates canonical IANA timezones and rejects abbreviations or invalid zones', () => {
      expect(isValidIanaTimeZone('Asia/Kolkata')).toBe(true);
      expect(isValidIanaTimeZone('America/New_York')).toBe(true);
      expect(isValidIanaTimeZone('UTC')).toBe(true);
      expect(isValidIanaTimeZone('IST')).toBe(false);
      expect(isValidIanaTimeZone('Mars/Olympus')).toBe(false);
      expect(isValidIanaTimeZone('')).toBe(false);
    });

    it('validates recurrence rules (shorthands and RFC 5545 FREQ=)', () => {
      expect(isValidRepeatRule('daily')).toBe(true);
      expect(isValidRepeatRule('weekly')).toBe(true);
      expect(isValidRepeatRule('monthly')).toBe(true);
      expect(isValidRepeatRule('weekdays')).toBe(true);
      expect(isValidRepeatRule('FREQ=WEEKLY;BYDAY=MO,WE,FR')).toBe(true);
      expect(isValidRepeatRule('RRULE:FREQ=MONTHLY;BYMONTHDAY=1')).toBe(true);
      expect(isValidRepeatRule('every-blue-moon')).toBe(false);
    });

    it('parses relative, ISO-8601, and local wall-clock schedule timestamps', () => {
      const baseNow = new Date('2026-12-11T10:00:00Z');
      const in30m = parseScheduleDateTime('in 30m', 'UTC', baseNow);
      expect(in30m?.toISOString()).toBe('2026-12-11T10:30:00.000Z');

      const iso = parseScheduleDateTime('2026-12-20T09:00:00Z', 'UTC', baseNow);
      expect(iso?.toISOString()).toBe('2026-12-20T09:00:00.000Z');

      // 2026-12-20 14:30 Asia/Kolkata (UTC+05:30) == 2026-12-20T09:00:00Z
      const kolkata = parseScheduleDateTime(
        '2026-12-20 14:30',
        'Asia/Kolkata',
        baseNow,
      );
      expect(kolkata?.toISOString()).toBe('2026-12-20T09:00:00.000Z');

      // Past timestamp rejected
      expect(
        parseScheduleDateTime('2026-12-10T09:00:00Z', 'UTC', baseNow),
      ).toBeNull();
    });

    it('parses /list, /schedule --repeat, /edit, /cancel, and /timezone grammars', () => {
      expect(parseSlashCommand('/list sent 2')).toEqual({
        command: 'list',
        filter: 'sent',
        page: 2,
      });
      expect(
        parseSlashCommand(
          '/schedule --repeat weekly +14155550199 in 2h | Weekly standup reminder',
        ),
      ).toEqual({
        command: 'schedule',
        repeatRule: 'weekly',
        target: '+14155550199',
        timeRaw: 'in 2h',
        message: 'Weekly standup reminder',
      });
      expect(
        parseSlashCommand('/edit sched-123 message Happy Anniversary!'),
      ).toEqual({
        command: 'edit',
        jobId: 'sched-123',
        field: 'message',
        value: 'Happy Anniversary!',
      });
      expect(parseSlashCommand('/cancel sched-123')).toEqual({
        command: 'cancel',
        jobId: 'sched-123',
      });
      expect(parseSlashCommand('/timezone Europe/London')).toEqual({
        command: 'timezone',
        timeZone: 'Europe/London',
      });
    });
  });

  describe('2. Phase-1 Safety Gate (Feature Flag Isolation)', () => {
    it('blocks slash commands cleanly when ENABLE_PHASE2_SLASH_COMMANDS is false (zero Phase-1 regression)', async () => {
      await routeInboundWhatsAppMessage(makeRouterDeps(false), {
        id: 'm-gated',
        from: '14155550100',
        type: 'text',
        timestamp: '1700000100',
        text: { body: '/list pending 1' },
      });

      expect(db.listSchedulesForUser).not.toHaveBeenCalled();
      expect(adapter.sendText).toHaveBeenCalledWith(
        '+14155550100',
        expect.stringContaining('Phase 2'),
      );
    });
  });

  describe('3. FR-CLI-03 (/list), FR-CLI-04 (/schedule --repeat), FR-CLI-05 (/edit & /cancel), FR-CLI-06 (/timezone)', () => {
    it('FR-CLI-03: renders paginated /list [pending|sent|all] [page] within <=500 chars', async () => {
      vi.mocked(db.listSchedulesForUser).mockResolvedValue({
        total: 7,
        rows: [
          {
            id: '11111111-2222-3333-4444-555555555555',
            recipient_name_encrypted: appDek.encryptProfileField('Bob'),
            recipient_phone_encrypted: appDek.encryptProfileField('+14155550199'),
            scheduled_at: new Date('2026-12-20T09:00:00Z'),
            status: 'PENDING',
          } as db.ScheduledMessageRow,
        ],
      });

      await routeInboundWhatsAppMessage(makeRouterDeps(true), {
        id: 'm-list',
        from: '14155550100',
        type: 'text',
        timestamp: '1700000101',
        text: { body: '/list pending 1' },
      });

      expect(db.listSchedulesForUser).toHaveBeenCalledWith(
        mockPool,
        'user-alice-1',
        { filter: 'pending', limit: 5, offset: 0 },
      );
      const reply = adapter.sendText.mock.calls[0]![1] as string;
      expect(reply).toContain('page 1/2');
      expect(reply).toContain('11111111');
      expect(reply).toContain('Bob');
      expect(reply.length).toBeLessThanOrEqual(500);
    });

    it('FR-CLI-04: creates scheduled message via /schedule --repeat fast-path and enforces consent + quota gates', async () => {
      vi.mocked(db.countActive24hSchedules).mockResolvedValue(0);
      vi.mocked(db.countDistinctRecipientsForContentHash1h).mockResolvedValue(0);
      vi.mocked(db.getConsentState).mockResolvedValue('OPTED_IN');
      vi.mocked(db.createScheduledMessage).mockResolvedValue({
        id: 'sched-repeat-1',
        dispatch_mode: 'HYBRID',
      } as db.ScheduledMessageRow);

      await routeInboundWhatsAppMessage(makeRouterDeps(true), {
        id: 'm-sched',
        from: '14155550100',
        type: 'text',
        timestamp: '1700000102',
        text: {
          body: '/schedule --repeat weekly +14155550199 in 2h | Weekly sync reminder',
        },
      });

      expect(db.createScheduledMessage).toHaveBeenCalledWith(
        mockPool,
        expect.objectContaining({
          userId: 'user-alice-1',
          autoFallback: true,
        }),
      );
      expect(adapter.sendInteractiveButtons).toHaveBeenCalledTimes(1);
      expect(adapter.sendText).toHaveBeenCalledWith(
        '+14155550100',
        expect.stringContaining('Recurrence rule "weekly"'),
      );
    });

    it('FR-CLI-04: prompts for E.164 when /schedule target is a name and rejects invalid repeat rules', async () => {
      vi.mocked(db.countActive24hSchedules).mockResolvedValue(0);
      vi.mocked(db.countDistinctRecipientsForContentHash1h).mockResolvedValue(0);
      vi.mocked(db.upsertConversationState).mockResolvedValue({} as any);

      await routeInboundWhatsAppMessage(makeRouterDeps(true), {
        id: 'm-sched-name',
        from: '14155550100',
        type: 'text',
        timestamp: '1700000103',
        text: { body: '/schedule Bob in 1h | Bring notes' },
      });

      expect(db.upsertConversationState).toHaveBeenCalledWith(
        mockPool,
        expect.objectContaining({ stateStep: 'AWAITING_RECIPIENT_E164' }),
      );

      await routeInboundWhatsAppMessage(makeRouterDeps(true), {
        id: 'm-sched-bad-rule',
        from: '14155550100',
        type: 'text',
        timestamp: '1700000104',
        text: { body: '/schedule --repeat bogus +14155550199 in 1h | Test' },
      });
      expect(adapter.sendText).toHaveBeenLastCalledWith(
        '+14155550100',
        expect.stringContaining('Invalid repeat rule'),
      );
    });

    it('FR-CLI-05: handles /edit (message, time, fallback) and /cancel strictly scoped to user_id', async () => {
      vi.mocked(db.findScheduleByIdForUser).mockResolvedValue({
        id: 'sched-99',
        user_id: 'user-alice-1',
        recipient_phone_encrypted: appDek.encryptProfileField('+14155550199'),
      } as db.ScheduledMessageRow);
      vi.mocked(db.updateScheduleMessageContent).mockResolvedValue({
        id: 'sched-99',
      } as db.ScheduledMessageRow);
      vi.mocked(db.updateScheduleTimeForUser).mockResolvedValue({
        id: 'sched-99',
      } as db.ScheduledMessageRow);
      vi.mocked(db.setScheduleAutoFallbackForUser).mockResolvedValue({
        id: 'sched-99',
      } as db.ScheduledMessageRow);
      vi.mocked(db.cancelScheduleForUser).mockResolvedValue({
        id: 'sched-99',
        status: 'CANCELLED',
      } as db.ScheduledMessageRow);

      // /edit message
      await routeInboundWhatsAppMessage(makeRouterDeps(true), {
        id: 'm-edit-msg',
        from: '14155550100',
        type: 'text',
        timestamp: '1700000105',
        text: { body: '/edit sched-99 message Updated text!' },
      });
      expect(db.updateScheduleMessageContent).toHaveBeenCalledWith(
        mockPool,
        'sched-99',
        'user-alice-1',
        expect.objectContaining({
          waMeLink: 'https://wa.me/14155550199?text=Updated%20text!',
        }),
      );

      // /edit time
      await routeInboundWhatsAppMessage(makeRouterDeps(true), {
        id: 'm-edit-time',
        from: '14155550100',
        type: 'text',
        timestamp: '1700000106',
        text: { body: '/edit sched-99 time in 3h' },
      });
      expect(db.updateScheduleTimeForUser).toHaveBeenCalledWith(
        mockPool,
        'sched-99',
        'user-alice-1',
        expect.any(Date),
      );

      // /edit fallback off
      await routeInboundWhatsAppMessage(makeRouterDeps(true), {
        id: 'm-edit-fb',
        from: '14155550100',
        type: 'text',
        timestamp: '1700000107',
        text: { body: '/edit sched-99 fallback off' },
      });
      expect(db.setScheduleAutoFallbackForUser).toHaveBeenCalledWith(
        mockPool,
        'sched-99',
        'user-alice-1',
        false,
      );

      // /cancel
      await routeInboundWhatsAppMessage(makeRouterDeps(true), {
        id: 'm-cancel',
        from: '14155550100',
        type: 'text',
        timestamp: '1700000108',
        text: { body: '/cancel sched-99' },
      });
      expect(db.cancelScheduleForUser).toHaveBeenCalledWith(
        mockPool,
        'sched-99',
        'user-alice-1',
        'SLASH_CANCEL',
      );
    });

    it('FR-CLI-06: updates users.timezone on valid /timezone and rejects invalid zones', async () => {
      vi.mocked(db.updateUserTimezone).mockResolvedValue({
        ...aliceUser,
        timezone: 'America/New_York',
      });

      await routeInboundWhatsAppMessage(makeRouterDeps(true), {
        id: 'm-tz-ok',
        from: '14155550100',
        type: 'text',
        timestamp: '1700000109',
        text: { body: '/timezone America/New_York' },
      });
      expect(db.updateUserTimezone).toHaveBeenCalledWith(
        mockPool,
        aliceUser.sender_phone_hash,
        'America/New_York',
      );

      await routeInboundWhatsAppMessage(makeRouterDeps(true), {
        id: 'm-tz-bad',
        from: '14155550100',
        type: 'text',
        timestamp: '1700000110',
        text: { body: '/timezone IST' },
      });
      expect(db.updateUserTimezone).toHaveBeenCalledTimes(1);
      expect(adapter.sendText).toHaveBeenLastCalledWith(
        '+14155550100',
        expect.stringContaining('Invalid IANA timezone'),
      );
    });
  });

  describe('4. M4 FR-REL-05 Certification — Meta 429/503 Retry Exhaustion to FAILED', () => {
    it('retries transient Meta 429/503 up to max_retries = 3, persists error_code/error_message/fbtrace_id, and transitions to FAILED', async () => {
      const sealed = await kmsEnvelope.encryptMessage('Retry exhaustion test');
      const state = {
        id: 'msg-exhaust-1',
        user_id: 'user-alice-1',
        sender_phone_encrypted: appDek.encryptProfileField('+14155550100'),
        sender_name_encrypted: appDek.encryptProfileField('Alice'),
        recipient_phone_encrypted: appDek.encryptProfileField('+14155550199'),
        message_content_encrypted: sealed.messageContentEncrypted,
        dek_encrypted: sealed.dekEncrypted,
        kms_key_id: sealed.kmsKeyId,
        idempotency_key: 'idem-exhaust-1',
        version: 1,
        retry_count: 0,
        max_retries: 3,
        status: 'AWAITING_CONFIRMATION',
        error_code: null as string | null,
        error_message: null as string | null,
        fbtrace_id: null as string | null,
      };

      const failingAdapter = {
        sendTemplate: vi
          .fn()
          .mockRejectedValueOnce(
            new MetaApiError({
              status: 429,
              code: 130429,
              message: 'Rate limited',
              fbtraceId: 'trace-1',
              retryAfterSeconds: 30,
            }),
          )
          .mockRejectedValueOnce(
            new MetaApiError({
              status: 503,
              code: 2,
              message: 'Meta unavailable',
              fbtraceId: 'trace-2',
            }),
          )
          .mockRejectedValueOnce(
            new MetaApiError({
              status: 503,
              code: 2,
              message: 'Meta unavailable final',
              fbtraceId: 'trace-3',
            }),
          ),
      };

      vi.mocked(db.expireUnconfirmedPersonalOnly).mockResolvedValue([]);
      vi.mocked(db.isGlobalCircuitBreakerActive).mockResolvedValue(false);
      vi.mocked(db.listCasEligibleFallbackCandidates).mockImplementation(async () =>
        state.retry_count < state.max_retries &&
        state.status === 'AWAITING_CONFIRMATION'
          ? [{ ...state } as any]
          : [],
      );
      vi.mocked(db.claimBotRelayCasLease).mockImplementation(async () => {
        state.version += 1;
        state.status = 'DISPATCHING';
        return { ...state } as any;
      });
      vi.mocked(db.recordBotRelayFailure).mockImplementation(async (_p, inp) => {
        state.retry_count += 1;
        state.error_code = inp.errorCode;
        state.error_message = inp.errorMessage;
        state.fbtrace_id = inp.fbtraceId ?? null;
        state.status =
          inp.permanent || state.retry_count >= state.max_retries
            ? 'FAILED'
            : 'AWAITING_CONFIRMATION';
        return { ...state } as any;
      });

      const engine = new HybridLifecycleEngine({
        pool: mockPool,
        adapter: failingAdapter,
        kmsEnvelope,
        appDek,
        workerId: 'worker-retry-cert',
      });

      // Attempt 1 (429 -> AWAITING_CONFIRMATION, retry_count=1)
      await engine.processDueFallbackOrExpiry();
      expect(state.retry_count).toBe(1);
      expect(state.status).toBe('AWAITING_CONFIRMATION');
      expect(state.fbtrace_id).toBe('trace-1');

      // Attempt 2 (503 -> AWAITING_CONFIRMATION, retry_count=2)
      await engine.processDueFallbackOrExpiry();
      expect(state.retry_count).toBe(2);
      expect(state.status).toBe('AWAITING_CONFIRMATION');
      expect(state.fbtrace_id).toBe('trace-2');

      // Attempt 3 (503 -> FAILED, retry_count=3)
      await engine.processDueFallbackOrExpiry();
      expect(state.retry_count).toBe(3);
      expect(state.status).toBe('FAILED');
      expect(state.error_code).toBe('2');
      expect(state.error_message).toBe('Meta unavailable final');
      expect(state.fbtrace_id).toBe('trace-3');

      // Attempt 4: zero candidates returned (permanently halted)
      const finalRes = await engine.processDueFallbackOrExpiry();
      expect(finalRes.dispatched).toBe(0);
      expect(finalRes.failed).toBe(0);
      expect(failingAdapter.sendTemplate).toHaveBeenCalledTimes(3);
    });
  });
});
