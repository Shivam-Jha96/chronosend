import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  AppDekKeyRing,
  KmsEnvelopeService,
  LocalDevKmsProvider,
  computePhoneBlindIndex,
} from '@chronosend/crypto';
import * as db from '@chronosend/database';
import type { WhatsAppCloudApiAdapter } from '@chronosend/adapter-whatsapp-cloud-api';

vi.mock('@chronosend/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@chronosend/database')>();
  return {
    ...actual,
    upsertUserFromWebhook: vi.fn(),
    getActiveConversationState: vi.fn(),
    clearConversationState: vi.fn(),
    upsertConversationState: vi.fn(),
    countActive24hSchedules: vi.fn(),
    countDistinctRecipientsForContentHash1h: vi.fn(),
    getConsentState: vi.fn(),
    createScheduledMessage: vi.fn(),
    listSchedulesForUser: vi.fn(),
    listActiveSendersForRecipient: vi.fn(),
    executeTier1PerSenderOptOutTx: vi.fn(),
    executeTier2GlobalOptOutTx: vi.fn(),
    updateUserTimezone: vi.fn(),
    cancelScheduleForUser: vi.fn(),
  };
});

import { parseInboundMessageDeterministically } from '../../apps/api-gateway/src/services/deterministic-message-parser.service.js';
import { routeInboundWhatsAppMessage } from '../../apps/api-gateway/src/webhooks/inbound-router.js';

const PEPPER = 'default-dev-pepper-at-least-32-bytes!!';
const FIXED_NOW = new Date('2026-11-25T08:00:00Z');

function makeAppDek(): AppDekKeyRing {
  return new AppDekKeyRing({ 1: Buffer.alloc(32, 0x71) }, 1);
}

function makeKms(): KmsEnvelopeService {
  return new KmsEnvelopeService(
    new LocalDevKmsProvider(Buffer.alloc(32, 0x72)),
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

describe('ADR-004 Zero-AI Deterministic English Recognition, Guided Wizard & Default-On Slash Commands', () => {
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
      id: 'user-alice-det',
      sender_phone_hash: computePhoneBlindIndex('+14155550100', PEPPER),
      sender_phone_encrypted: appDek.encryptProfileField('+14155550100'),
      sender_name_encrypted: appDek.encryptProfileField('Alice'),
      timezone: 'Asia/Kolkata',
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
    vi.mocked(db.createScheduledMessage).mockResolvedValue({
      id: 'sched-det-1',
      dispatch_mode: 'HYBRID',
    } as db.ScheduledMessageRow);
  });

  function makeDeps() {
    return {
      pool: mockPool,
      adapter,
      appDek,
      kmsEnvelope,
      wabaPhoneE164: '+14155550000',
      blindIndexPepper: PEPPER,
    };
  }

  it('extracts slots deterministically for English schedules (relative, ISO, weekday+TZ, URLs, emojis, stop/cancel in body)', () => {
    const r1 = parseInboundMessageDeterministically(
      'Remind Bob (+919123456789) tomorrow at 9:00 AM to bring the project slides',
      'Asia/Kolkata',
      FIXED_NOW,
    );
    expect(r1).toMatchObject({
      intent: 'SCHEDULE_RELAY',
      valid: true,
      confidenceBand: 'auto_proceed',
      recipientName: 'Bob',
      recipientE164: '+919123456789',
      messageBody: 'bring the project slides',
    });

    const r2 = parseInboundMessageDeterministically(
      'Text Anita (+919855556666) on 2026-12-25 00:01 IST: Merry Christmas! 🎄✨',
      'Asia/Kolkata',
      FIXED_NOW,
    );
    expect(r2).toMatchObject({
      intent: 'SCHEDULE_RELAY',
      valid: true,
      recipientName: 'Anita',
      recipientE164: '+919855556666',
      messageBody: 'Merry Christmas! 🎄✨',
    });

    const r3 = parseInboundMessageDeterministically(
      'Remind Dev (+919866667777) at 15:00 tomorrow: Review PR https://github.com/org/repo/pull/42',
      'Asia/Kolkata',
      FIXED_NOW,
    );
    expect(r3.valid).toBe(true);
    expect(r3.messageBody).toBe('Review PR https://github.com/org/repo/pull/42');

    const past = parseInboundMessageDeterministically(
      'Remind Bob (+919123456789) yesterday at 9:00 AM about the report',
      'Asia/Kolkata',
      FIXED_NOW,
    );
    expect(past.valid).toBe(false);
    expect(past.errorCode).toBe('PAST_TIMESTAMP');

    const media = parseInboundMessageDeterministically(
      'Schedule this photo and voice note to Bob (+919123456789) tomorrow at 9 AM',
      'Asia/Kolkata',
      FIXED_NOW,
    );
    expect(media.valid).toBe(false);
    expect(media.errorCode).toBe('MULTIMEDIA_NOT_SUPPORTED');

    const group = parseInboundMessageDeterministically(
      'Send reminder to Family WhatsApp Group tomorrow at 8 AM',
      'Asia/Kolkata',
      FIXED_NOW,
    );
    expect(group.valid).toBe(false);
    expect(group.errorCode).toBe('GROUPS_NOT_SUPPORTED_PHASE1');
  });

  it('closes Risk #1: rejects open-domain chatter and Hinglish cleanly without writing conversation_states', async () => {
    for (const msg of [
      'Hello, what can you do?',
      'Can you book a flight from Delhi to Mumbai?',
      'Kal subah 9 baje Raj (+919811112222) ko bol dena ki standup hai',
    ]) {
      await routeInboundWhatsAppMessage(makeDeps(), {
        id: `m-unk-${msg.length}`,
        from: '14155550100',
        type: 'text',
        timestamp: '1700000200',
        text: { body: msg },
      });
    }

    expect(db.upsertConversationState).not.toHaveBeenCalled();
    expect(db.createScheduledMessage).not.toHaveBeenCalled();
    expect(adapter.sendInteractiveButtons).toHaveBeenCalledTimes(3);
    expect(adapter.sendInteractiveButtons.mock.calls[0]![1]).toContain(
      'only schedules plain-text English reminders',
    );
  });

  it('handles HELP keyword deterministically and completes the 3-step Guided Wizard end-to-end', async () => {
    let currentState: db.ConversationStateRow | null = null;
    vi.mocked(db.upsertConversationState).mockImplementation(async (_p, inp) => {
      currentState = {
        sender_phone_hash: inp.senderPhoneHash,
        state_step: inp.stateStep,
        draft_payload_encrypted: inp.draftPayloadEncrypted ?? null,
        dek_encrypted: null,
        version: 1,
        expires_at: new Date(Date.now() + 600_000),
        updated_at: new Date(),
      };
      return currentState;
    });
    vi.mocked(db.getActiveConversationState).mockImplementation(
      async () => currentState,
    );
    vi.mocked(db.clearConversationState).mockImplementation(async () => {
      currentState = null;
    });

    // 1. User sends HELP
    await routeInboundWhatsAppMessage(makeDeps(), {
      id: 'm-help',
      from: '14155550100',
      type: 'text',
      timestamp: '1700000201',
      text: { body: 'HELP' },
    });
    expect(adapter.sendInteractiveButtons).toHaveBeenCalledWith(
      '+14155550100',
      expect.stringContaining('Deterministic Scheduled Reminder Utility'),
      expect.arrayContaining([
        expect.objectContaining({
          reply: expect.objectContaining({ id: 'BTN_START_GUIDED_SCHEDULE' }),
        }),
      ]),
    );

    // 2. User taps New Schedule button -> Step 1/3
    await routeInboundWhatsAppMessage(makeDeps(), {
      id: 'm-btn-start',
      from: '14155550100',
      type: 'interactive',
      timestamp: '1700000202',
      interactive: {
        type: 'button_reply',
        button_reply: { id: 'BTN_START_GUIDED_SCHEDULE', title: 'New Schedule' },
      },
    });
    expect(currentState?.state_step).toBe('GUIDED_AWAITING_RECIPIENT');

    // 3. User shares WhatsApp contact card -> Step 2/3
    await routeInboundWhatsAppMessage(makeDeps(), {
      id: 'm-wiz-contact',
      from: '14155550100',
      type: 'contacts',
      timestamp: '1700000203',
      contacts: [
        {
          name: { formatted_name: 'Bob' },
          phones: [{ wa_id: '14155550199' }],
        },
      ],
    });
    expect(currentState?.state_step).toBe('GUIDED_AWAITING_TIME');

    // 4. User replies with English time -> Step 3/3
    await routeInboundWhatsAppMessage(makeDeps(), {
      id: 'm-wiz-time',
      from: '14155550100',
      type: 'text',
      timestamp: '1700000204',
      text: { body: 'in 2 hours' },
    });
    expect(currentState?.state_step).toBe('GUIDED_AWAITING_MESSAGE');

    // 5. User replies with message body -> finalizes schedule!
    await routeInboundWhatsAppMessage(makeDeps(), {
      id: 'm-wiz-body',
      from: '14155550100',
      type: 'text',
      timestamp: '1700000205',
      text: { body: 'Please bring the signed contract.' },
    });
    expect(currentState).toBeNull();
    expect(db.createScheduledMessage).toHaveBeenCalledTimes(1);
  });

  it('sends 1-tap Confirm Card for ambiguous times ("at 7") and creates schedule on CONFIRM_DRAFT', async () => {
    let saved: db.ConversationStateRow | null = null;
    vi.mocked(db.upsertConversationState).mockImplementation(async (_p, inp) => {
      saved = {
        sender_phone_hash: inp.senderPhoneHash,
        state_step: inp.stateStep,
        draft_payload_encrypted: inp.draftPayloadEncrypted ?? null,
        dek_encrypted: null,
        version: 1,
        expires_at: new Date(Date.now() + 600_000),
        updated_at: new Date(),
      };
      return saved;
    });
    vi.mocked(db.getActiveConversationState).mockImplementation(
      async () => saved,
    );

    await routeInboundWhatsAppMessage(makeDeps(), {
      id: 'm-ambig',
      from: '14155550100',
      type: 'text',
      timestamp: '1700000210',
      text: { body: 'Remind Mom (+919822223333) at 7 to check the courier' },
    });

    expect(saved?.state_step).toBe('AWAITING_SCHEDULE_CONFIRM');
    expect(db.createScheduledMessage).not.toHaveBeenCalled();

    await routeInboundWhatsAppMessage(makeDeps(), {
      id: 'm-confirm-draft',
      from: '14155550100',
      type: 'interactive',
      timestamp: '1700000211',
      interactive: {
        type: 'button_reply',
        button_reply: { id: 'CONFIRM_DRAFT', title: 'Confirm' },
      },
    });
    expect(db.createScheduledMessage).toHaveBeenCalledTimes(1);
  });

  it('enables slash commands by default in Phase 1 zero-AI mode without needing explicit flag', async () => {
    vi.mocked(db.listSchedulesForUser).mockResolvedValue({ total: 0, rows: [] });

    await routeInboundWhatsAppMessage(makeDeps(), {
      id: 'm-slash-default',
      from: '14155550100',
      type: 'text',
      timestamp: '1700000220',
      text: { body: '/list pending 1' },
    });

    expect(db.listSchedulesForUser).toHaveBeenCalledTimes(1);
    expect(adapter.sendText).toHaveBeenCalledWith(
      '+14155550100',
      expect.stringContaining('No pending schedules found'),
    );
  });

  it('routes natural English CANCEL_SCHEDULE to a 1-tap cancel picker without calling NLU', async () => {
    vi.mocked(db.listSchedulesForUser).mockResolvedValue({
      total: 1,
      rows: [
        {
          id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          scheduled_at: new Date('2026-12-20T09:00:00Z'),
        } as db.ScheduledMessageRow,
      ],
    });

    await routeInboundWhatsAppMessage(makeDeps(), {
      id: 'm-cancel-nat',
      from: '14155550100',
      type: 'text',
      timestamp: '1700000225',
      text: { body: 'Cancel my scheduled message to Bob tomorrow at 9 AM' },
    });

    expect(adapter.sendInteractiveButtons).toHaveBeenCalledWith(
      '+14155550100',
      expect.stringContaining('Select a pending schedule to cancel'),
      expect.arrayContaining([
        expect.objectContaining({
          reply: expect.objectContaining({
            id: 'CANCEL_JOB:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          }),
        }),
      ]),
    );
  });
});
