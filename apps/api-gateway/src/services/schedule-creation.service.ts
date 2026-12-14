import {
  computeContentSha256,
  computePhoneBlindIndex,
  type AppDekKeyRing,
  type KmsEnvelopeService,
} from '@chronosend/crypto';
import {
  createScheduledMessage,
  getConsentState,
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
import {
  parseScheduleInVolatileRam,
  type FetchLike,
} from './nlu-client.service.js';

export type DbPool = Parameters<typeof createScheduledMessage>[0];

export interface ScheduleCreationDeps {
  pool: DbPool;
  adapter: WhatsAppCloudApiAdapter;
  appDek: AppDekKeyRing;
  kmsEnvelope: KmsEnvelopeService;
  nluEndpointUrl: string;
  wabaPhoneE164: string;
  blindIndexPepper?: string;
  fetchImpl?: FetchLike;
  onScheduleCreated?: (mode: string) => void;
  enablePhase2Recurrence?: boolean;
}

export async function createScheduleFromInboundText(
  deps: ScheduleCreationDeps,
  input: {
    sender: UserRow;
    senderE164: string;
    rawText: string;
    messageType: string;
  },
): Promise<{ status: 'CREATED' | 'AWAITING_E164' | 'REJECTED'; scheduleId?: string }> {
  const mediaCheck = validatePlainTextAndMedia(input.messageType, input.rawText);
  if (!mediaCheck.allowed) {
    await deps.adapter.sendText(
      input.senderE164,
      mediaCheck.errorMessage ?? 'Invalid message.',
    );
    return { status: 'REJECTED' };
  }

  const contentSha256 = computeContentSha256(input.rawText);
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

  const parsed = await parseScheduleInVolatileRam(
    deps.nluEndpointUrl,
    {
      rawText: input.rawText,
      timezone: input.sender.timezone || 'UTC',
    },
    deps.fetchImpl,
  );

  if (!parsed.recipient_e164) {
    const draftPayload = JSON.stringify({
      rawText: input.rawText,
      recipientName: parsed.recipient_name,
      scheduledAtIso: parsed.scheduled_at_iso,
      messageBody: parsed.message_body ?? input.rawText,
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
      `Please reply with the recipient's phone number in E.164 format (e.g. +14155550199) for "${parsed.recipient_name ?? 'your recipient'}".`,
    );
    return { status: 'AWAITING_E164' };
  }

  const messageBody = parsed.message_body ?? input.rawText;
  const scheduledAt = parsed.scheduled_at_iso
    ? new Date(parsed.scheduled_at_iso)
    : new Date(Date.now() + 3600_000);

  return finalizeScheduleCreation(deps, {
    sender: input.sender,
    senderE164: input.senderE164,
    recipientE164: parsed.recipient_e164,
    recipientName: parsed.recipient_name ?? 'Recipient',
    scheduledAt,
    messageBody,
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
  const pepper = deps.blindIndexPepper ?? 'default-dev-pepper-at-least-32-bytes!!';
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
      ...(parsedRule.count !== undefined ? { maxOccurrences: parsedRule.count } : {}),
      ...(parsedRule.until !== undefined ? { recurrenceUntilAt: parsedRule.until } : {}),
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
    recipientPhoneEncrypted: deps.appDek.encryptProfileField(input.recipientE164),
    recipientNameEncrypted: deps.appDek.encryptProfileField(input.recipientName),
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
