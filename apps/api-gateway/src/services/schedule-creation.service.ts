import {
  computeContentSha256,
  computePhoneBlindIndex,
  type AppDekKeyRing,
  type KmsEnvelopeService,
} from '@chronosend/crypto';
import {
  createScheduledMessage,
  getConsentState,
  listSchedulesForUser,
  upsertConversationState,
  type UserRow,
} from '@chronosend/database';
import {
  buildConfirmationButtons,
  buildWaMeLink,
  formatMaskedPhone,
  type WhatsAppCloudApiAdapter,
} from '@chronosend/adapter-whatsapp-cloud-api';
import {
  extractWallClockAnchor,
  parseRecurrenceRule,
} from '@chronosend/temporal';
import {
  checkSenderQuotasAndSpam,
  validatePlainTextAndMedia,
} from './anti-abuse.service.js';
import { parseInboundMessageDeterministically } from './deterministic-message-parser.service.js';
import {
  handleTier1PerSenderOptOut,
  handleTier2GlobalOptOut,
} from './opt-out.service.js';

export type DbPool = Parameters<typeof createScheduledMessage>[0];

export interface ScheduleCreationDeps {
  pool: DbPool;
  adapter: WhatsAppCloudApiAdapter;
  appDek: AppDekKeyRing;
  kmsEnvelope: KmsEnvelopeService;
  wabaPhoneE164: string;
  blindIndexPepper?: string;
  onScheduleCreated?: (mode: string) => void;
  onOptOutMetric?: (tier: 'GLOBAL' | 'PER_SENDER') => void;
  onCascadeCancelled?: (tier: 'GLOBAL' | 'PER_SENDER', count: number) => void;
  onOptOutDuration?: (
    tier: 'GLOBAL' | 'PER_SENDER',
    durationSeconds: number,
  ) => void;
  enablePhase2Recurrence?: boolean;
}

export const DETERMINISTIC_HELP_TEXT = [
  'ChronoSend — Deterministic Scheduled Reminder Utility (English, plain-text <= 500 chars):',
  '• Natural syntax: "Remind Bob (+14155550199) tomorrow at 9:00 AM: Bring project slides"',
  '• Slash commands: /schedule <+E164|Name> <time> | <msg>, /list, /edit, /cancel, /timezone',
  '• Identity & Opt-out: NAME <Your Name>, START, STOP, UNSUBSCRIBE <Sender Name>',
].join('\n');

export const CLOSED_DOMAIN_REJECTION_TEXT = [
  'ChronoSend only schedules plain-text English reminders (no general chat).',
  'Try: "Remind Bob (+14155550199) tomorrow at 9:00 AM: Happy Birthday!" or "/schedule +14155550199 in 30m | Call me"',
  'Reply HELP for all commands, or tap "New Schedule" below.',
].join('\n');

function formatClockPreview(date: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || 'UTC',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export async function createScheduleFromInboundText(
  deps: ScheduleCreationDeps,
  input: {
    sender: UserRow;
    senderE164: string;
    rawText: string;
    messageType: string;
    metaMessageId?: string;
  },
): Promise<{
  status:
    | 'CREATED'
    | 'AWAITING_E164'
    | 'AWAITING_CONFIRM'
    | 'AWAITING_GUIDED_STEP'
    | 'CANCEL_PROMPT'
    | 'OPT_OUT'
    | 'HELP'
    | 'REJECTED';
  scheduleId?: string;
}> {
  const mediaCheck = validatePlainTextAndMedia(
    input.messageType,
    input.rawText,
  );
  if (!mediaCheck.allowed) {
    await deps.adapter.sendText(
      input.senderE164,
      mediaCheck.errorMessage ?? 'Invalid message.',
    );
    return { status: 'REJECTED' };
  }

  // 100% deterministic in-process English recognizer (zero AI / zero external HTTP)
  const parsed = parseInboundMessageDeterministically(
    input.rawText,
    input.sender.timezone || 'UTC',
  );

  // 1. HELP intent
  if (parsed.intent === 'HELP') {
    await deps.adapter.sendInteractiveButtons(
      input.senderE164,
      DETERMINISTIC_HELP_TEXT,
      [
        {
          type: 'reply',
          reply: {
            id: 'BTN_START_GUIDED_SCHEDULE',
            title: '📅 New Schedule',
          },
        },
      ],
    );
    return { status: 'HELP' };
  }

  // 2. Natural-language English OPT_OUT intent
  if (parsed.intent === 'OPT_OUT') {
    if (parsed.optOutTier === 'PER_SENDER' && parsed.recipientName) {
      await handleTier1PerSenderOptOut(deps, {
        recipientE164: input.senderE164,
        targetSenderName: parsed.recipientName,
        metaMessageId: input.metaMessageId,
      });
    } else {
      await handleTier2GlobalOptOut(deps, {
        recipientE164: input.senderE164,
        source: 'KEYWORD_STOP',
        metaMessageId: input.metaMessageId,
      });
    }
    return { status: 'OPT_OUT' };
  }

  // 3. Natural-language English CANCEL_SCHEDULE intent -> deterministic 1-tap picker
  if (parsed.intent === 'CANCEL_SCHEDULE') {
    const { rows } = await listSchedulesForUser(deps.pool, input.sender.id, {
      filter: 'pending',
      limit: 3,
      offset: 0,
    });
    if (rows.length === 0) {
      await deps.adapter.sendText(
        input.senderE164,
        'You have no active pending schedules to cancel.',
      );
      return { status: 'CANCEL_PROMPT' };
    }

    const buttons = rows.slice(0, 3).map((row) => ({
      type: 'reply' as const,
      reply: {
        id: `CANCEL_JOB:${row.id}`,
        title: `❌ ${row.id.slice(0, 8)}`.slice(0, 20),
      },
    }));

    const lines = rows.map(
      (r) =>
        `• ${r.id.slice(0, 8)} (${formatClockPreview(new Date(r.scheduled_at), input.sender.timezone)})`,
    );
    await deps.adapter.sendInteractiveButtons(
      input.senderE164,
      `Select a pending schedule to cancel (or run /cancel <id>):\n${lines.join('\n')}`,
      buttons,
    );
    return { status: 'CANCEL_PROMPT' };
  }

  // 4. Strict closed-domain rejection for UNKNOWN / prompt-injection / out-of-scope chatter
  if (parsed.intent === 'UNKNOWN') {
    await deps.adapter.sendInteractiveButtons(
      input.senderE164,
      CLOSED_DOMAIN_REJECTION_TEXT,
      [
        {
          type: 'reply',
          reply: {
            id: 'BTN_START_GUIDED_SCHEDULE',
            title: '📅 New Schedule',
          },
        },
      ],
    );
    return { status: 'REJECTED' };
  }

  // 5. Explicit deterministic validation errors on SCHEDULE_RELAY
  if (parsed.errorCode === 'MESSAGE_EXCEEDS_500_CHARS') {
    await deps.adapter.sendText(
      input.senderE164,
      'Messages must be plain text up to 500 characters.',
    );
    return { status: 'REJECTED' };
  }
  if (parsed.errorCode === 'MULTIMEDIA_NOT_SUPPORTED') {
    await deps.adapter.sendText(
      input.senderE164,
      'Only plain-text messages are supported. Photos, videos, voice notes, and attachments cannot be scheduled.',
    );
    return { status: 'REJECTED' };
  }
  if (parsed.errorCode === 'GROUPS_NOT_SUPPORTED_PHASE1') {
    await deps.adapter.sendText(
      input.senderE164,
      'WhatsApp group chats are not supported. Please specify an individual recipient E.164 phone number.',
    );
    return { status: 'REJECTED' };
  }
  if (parsed.errorCode === 'PAST_TIMESTAMP') {
    await deps.adapter.sendText(
      input.senderE164,
      'Scheduled time must be in the future. Please provide an upcoming date/time (e.g., "tomorrow at 9:00 AM" or "in 30m").',
    );
    return { status: 'REJECTED' };
  }

  // 6. Anti-abuse quotas & spam fingerprint check before persisting drafts or schedules
  const contentSha256 = computeContentSha256(
    parsed.messageBody ?? input.rawText,
  );
  const quotaCheck = await checkSenderQuotasAndSpam(deps.pool, {
    userId: input.sender.id,
    monthlyScheduledCount: input.sender.monthly_scheduled_count ?? 0,
    contentSha256,
  });
  if (!quotaCheck.allowed) {
    await deps.adapter.sendText(
      input.senderE164,
      quotaCheck.errorMessage ?? 'Quota or spam limit reached.',
    );
    return { status: 'REJECTED' };
  }

  // 7. Missing recipient E.164 -> prompt for phone number or WhatsApp contact card
  if (!parsed.recipientE164) {
    const draftPayload = JSON.stringify({
      rawText: input.rawText,
      recipientName: parsed.recipientName,
      scheduledAtIso: parsed.scheduledAtIso,
      messageBody: parsed.messageBody ?? input.rawText,
    });
    const encryptedDraft = deps.appDek.encryptProfileField(draftPayload);
    await upsertConversationState(deps.pool, {
      senderPhoneHash: input.sender.sender_phone_hash,
      stateStep: 'AWAITING_RECIPIENT_E164',
      draftPayloadEncrypted: encryptedDraft,
      ttlMinutes: 15,
    });
    await deps.adapter.sendText(
      input.senderE164,
      `Please reply with the recipient's phone number in E.164 format (e.g. +14155550199) or share their WhatsApp contact card for "${parsed.recipientName ?? 'your recipient'}".`,
    );
    return { status: 'AWAITING_E164' };
  }

  // 8. Missing future schedule time -> guided time step
  if (!parsed.scheduledAtIso) {
    const draftPayload = JSON.stringify({
      recipientE164: parsed.recipientE164,
      recipientName: parsed.recipientName ?? 'Recipient',
      messageBody: parsed.messageBody,
    });
    await upsertConversationState(deps.pool, {
      senderPhoneHash: input.sender.sender_phone_hash,
      stateStep: 'GUIDED_AWAITING_TIME',
      draftPayloadEncrypted: deps.appDek.encryptProfileField(draftPayload),
      ttlMinutes: 15,
    });
    await deps.adapter.sendText(
      input.senderE164,
      'When should this message be sent? Reply with a future English time (e.g. "tomorrow at 9:00 AM", "in 30m", or "2026-12-20 16:30").',
    );
    return { status: 'AWAITING_GUIDED_STEP' };
  }

  // 9. Missing message body -> guided message step
  if (!parsed.messageBody) {
    const draftPayload = JSON.stringify({
      recipientE164: parsed.recipientE164,
      recipientName: parsed.recipientName ?? 'Recipient',
      scheduledAtIso: parsed.scheduledAtIso,
    });
    await upsertConversationState(deps.pool, {
      senderPhoneHash: input.sender.sender_phone_hash,
      stateStep: 'GUIDED_AWAITING_MESSAGE',
      draftPayloadEncrypted: deps.appDek.encryptProfileField(draftPayload),
      ttlMinutes: 15,
    });
    await deps.adapter.sendText(
      input.senderE164,
      'What plain-text message should be sent (max 500 characters)?',
    );
    return { status: 'AWAITING_GUIDED_STEP' };
  }

  const scheduledAt = new Date(parsed.scheduledAtIso);

  // 10. Ambiguous time or suspicious recipient name -> 1-tap Confirmation Card
  if (parsed.confidenceBand === 'confirm_card') {
    const draftPayload = JSON.stringify({
      recipientE164: parsed.recipientE164,
      recipientName: parsed.recipientName ?? 'Recipient',
      scheduledAtIso: scheduledAt.toISOString(),
      messageBody: parsed.messageBody,
    });
    await upsertConversationState(deps.pool, {
      senderPhoneHash: input.sender.sender_phone_hash,
      stateStep: 'AWAITING_SCHEDULE_CONFIRM',
      draftPayloadEncrypted: deps.appDek.encryptProfileField(draftPayload),
      ttlMinutes: 15,
    });
    const previewTime = formatClockPreview(
      scheduledAt,
      input.sender.timezone || 'UTC',
    );
    await deps.adapter.sendInteractiveButtons(
      input.senderE164,
      `Confirm schedule?\nTo: ${parsed.recipientName ?? 'Recipient'} (${formatMaskedPhone(parsed.recipientE164)})\nWhen: ${previewTime} (${input.sender.timezone || 'UTC'})\nMsg: ${parsed.messageBody.slice(0, 120)}`,
      [
        {
          type: 'reply',
          reply: { id: 'CONFIRM_DRAFT', title: '✅ Confirm' },
        },
        {
          type: 'reply',
          reply: { id: 'DISCARD_DRAFT', title: '❌ Discard' },
        },
      ],
    );
    return { status: 'AWAITING_CONFIRM' };
  }

  // 11. Complete & unambiguous -> persist schedule directly
  return finalizeScheduleCreation(deps, {
    sender: input.sender,
    senderE164: input.senderE164,
    recipientE164: parsed.recipientE164,
    recipientName: parsed.recipientName ?? 'Recipient',
    scheduledAt,
    messageBody: parsed.messageBody,
  });
}

export async function finalizeScheduleCreation(
  deps: ScheduleCreationDeps,
  input: {
    sender: UserRow;
    senderE164: string;
    recipientE164: string;
    recipientName: string;
    scheduledAt: Date;
    messageBody: string;
    repeatRule?: string;
    channelId?: string;
    platformSessionId?: string | null;
  },
): Promise<{ status: 'CREATED'; scheduleId: string }> {
  const pepper =
    deps.blindIndexPepper ?? 'default-dev-pepper-at-least-32-bytes!!';
  const recipientBlindIdx = computePhoneBlindIndex(input.recipientE164, pepper);
  const consentStatus = await getConsentState(
    deps.pool,
    input.sender.sender_phone_hash,
    recipientBlindIdx,
  );

  const senderTimezone = input.sender.timezone || 'UTC';
  let recurrenceParams: {
    recurrenceRule?: string;
    anchorDayOfMonth?: number;
    wallClockHour?: number;
    wallClockMinute?: number;
    maxOccurrences?: number;
    recurrenceUntilAt?: Date;
  } = {};

  if (input.repeatRule) {
    const parsedRule = parseRecurrenceRule(input.repeatRule);
    const anchor = extractWallClockAnchor(input.scheduledAt, senderTimezone);
    recurrenceParams = {
      recurrenceRule: parsedRule.canonical,
      anchorDayOfMonth: parsedRule.byMonthDay ?? anchor.anchorDayOfMonth,
      wallClockHour: anchor.wallClockHour,
      wallClockMinute: anchor.wallClockMinute,
      ...(parsedRule.count !== undefined
        ? { maxOccurrences: parsedRule.count }
        : {}),
      ...(parsedRule.until !== undefined
        ? { recurrenceUntilAt: parsedRule.until }
        : {}),
    };
  }

  const autoFallback = consentStatus === 'OPTED_IN';
  const envelope = await deps.kmsEnvelope.encryptMessage(input.messageBody);
  const waMeLink = buildWaMeLink(input.recipientE164, input.messageBody);

  const created = await createScheduledMessage(deps.pool, {
    userId: input.sender.id,
    senderPhoneHash: input.sender.sender_phone_hash,
    senderPhoneEncrypted: input.sender.sender_phone_encrypted,
    recipientPhoneHash: recipientBlindIdx,
    recipientPhoneEncrypted: deps.appDek.encryptProfileField(
      input.recipientE164,
    ),
    recipientNameEncrypted: deps.appDek.encryptProfileField(
      input.recipientName,
    ),
    messageContentEncrypted: envelope.messageContentEncrypted,
    dekEncrypted: envelope.dekEncrypted,
    kmsKeyId: envelope.kmsKeyId,
    contentSha256: computeContentSha256(input.messageBody),
    scheduledAt: input.scheduledAt,
    senderTimezone,
    autoFallback,
    consentStatus,
    waMeLink,
    idempotencyKey: `sched-${input.sender.id}-${Date.now()}`,
    ...recurrenceParams,
    ...(input.channelId ? { channelId: input.channelId } : {}),
    ...(input.platformSessionId !== undefined
      ? { platformSessionId: input.platformSessionId }
      : {}),
  });

  deps.onScheduleCreated?.(created.dispatch_mode ?? 'HYBRID');

  if (consentStatus === 'UNKNOWN') {
    const wabaDigits = deps.wabaPhoneE164.replace(/\D/g, '');
    await deps.adapter.sendText(
      input.senderE164,
      `Note: ${formatMaskedPhone(input.recipientE164)} hasn't opted in to Bot Relay yet. Share this invite link so they can opt in: https://wa.me/${wabaDigits}?text=START`,
    );
  }

  await deps.adapter.sendInteractiveButtons(
    input.senderE164,
    `Scheduled for ${input.recipientName} (${formatMaskedPhone(input.recipientE164)}) at ${input.scheduledAt.toISOString()}.\nAuto-Fallback: ${autoFallback ? 'ON' : 'OFF'}`,
    buildConfirmationButtons(created.id),
  );

  return { status: 'CREATED', scheduleId: created.id };
}
