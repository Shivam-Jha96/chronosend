import {
  canonicalizeE164,
  computeContentSha256,
  computePhoneBlindIndex,
  type AppDekKeyRing,
  type KmsEnvelopeService,
} from '@chronosend/crypto';
import {
  cancelSchedule,
  clearConversationState,
  confirmLatestPersonalSend,
  confirmPersonalSend,
  disableAutoFallback,
  findScheduleByIdForUser,
  getActiveConversationState,
  inferTimezoneFromE164,
  triggerImmediateBotRelay,
  updateScheduleMessageContent,
  updateUserDisplayName,
  upsertConversationState,
  upsertInboundOptIn,
  upsertUserFromWebhook,
} from '@chronosend/database';
import {
  buildWaMeLink,
  type WhatsAppCloudApiAdapter,
} from '@chronosend/adapter-whatsapp-cloud-api';
import { validatePlainTextAndMedia } from '../services/anti-abuse.service.js';
import {
  handleTier1DisambiguationReply,
  handleTier1PerSenderOptOut,
  handleTier1StatelessListReply,
  handleTier2GlobalOptOut,
  isExcludedConversationalWord,
  type DbPool,
} from '../services/opt-out.service.js';
import {
  DETERMINISTIC_HELP_TEXT,
  createScheduleFromInboundText,
  finalizeScheduleCreation,
} from '../services/schedule-creation.service.js';
import { parseEnglishDateTimeExpression } from '../services/deterministic-datetime-parser.js';
import { handlePhase2SlashCommand } from '../services/slash-command.service.js';

export interface InboundContactCard {
  name?: {
    formatted_name?: string;
    first_name?: string;
  };
  phones?: Array<{
    phone?: string;
    wa_id?: string;
  }>;
}

export interface InboundMessage {
  id: string;
  from: string;
  type: string;
  timestamp: string;
  profileName?: string;
  text?: { body: string };
  button?: { payload?: string; text?: string };
  contacts?: InboundContactCard[];
  interactive?: {
    type: string;
    button_reply?: { id: string; title: string };
    list_reply?: { id: string; title: string };
  };
}

export interface InboundRouterDeps {
  pool: DbPool;
  adapter: WhatsAppCloudApiAdapter;
  appDek: AppDekKeyRing;
  kmsEnvelope: KmsEnvelopeService;
  wabaPhoneE164: string;
  blindIndexPepper?: string;
  onOptOutMetric?: (tier: 'GLOBAL' | 'PER_SENDER') => void;
  onCascadeCancelled?: (tier: 'GLOBAL' | 'PER_SENDER', count: number) => void;
  onOptOutDuration?: (tier: 'GLOBAL' | 'PER_SENDER', durationSeconds: number) => void;
  onScheduleCreated?: (mode: string) => void;
  onPersonalSendConfirmed?: () => void;
  /** Deterministic slash commands (FR-CLI-03..06 / ADR-004). Enabled by default in zero-AI mode. */
  enablePhase2SlashCommands?: boolean;
  /** Feature flag gating Phase-2 wall-clock recurrence (FR-REC-01..04 / #4). Defaults to false. */
  enablePhase2Recurrence?: boolean;
}

function extractPhoneFromContactCards(contacts?: InboundContactCard[]): {
  rawPhone?: string;
  formattedName?: string;
} {
  const first = contacts?.[0];
  if (!first) return {};
  const firstPhone = first.phones?.[0];
  const rawCandidate = firstPhone?.wa_id || firstPhone?.phone;
  const formattedName = first.name?.formatted_name || first.name?.first_name;
  return {
    rawPhone: rawCandidate
      ? rawCandidate.startsWith('+')
        ? rawCandidate
        : `+${rawCandidate.replace(/[^\d]/g, '')}`
      : undefined,
    formattedName,
  };
}

export async function routeInboundWhatsAppMessage(
  deps: InboundRouterDeps,
  msg: InboundMessage,
): Promise<void> {
  const pepper = deps.blindIndexPepper ?? 'default-dev-pepper-at-least-32-bytes!!';
  const rawFrom = msg.from.startsWith('+') ? msg.from : `+${msg.from}`;
  const senderE164 = canonicalizeE164(rawFrom);
  const phoneBlindIdx = computePhoneBlindIndex(senderE164, pepper);
  const timezone = inferTimezoneFromE164(senderE164);

  // Step 0: Bootstrap / upsert user using real WhatsApp profile name when available
  const resolvedProfileName = msg.profileName?.trim();
  const user = await upsertUserFromWebhook(deps.pool, {
    senderPhoneHash: phoneBlindIdx,
    senderPhoneEncrypted: deps.appDek.encryptProfileField(senderE164),
    senderNameEncrypted: deps.appDek.encryptProfileField(
      resolvedProfileName || 'User',
    ),
    timezone,
    preserveExistingName: !resolvedProfileName,
  });

  // 1a. Stateless interactive list callbacks (UNSUB_PAIR:<hash>, UNSUB_ALL)
  if (msg.type === 'interactive' && msg.interactive?.list_reply) {
    const listReplyId = msg.interactive.list_reply.id;
    const res = await handleTier1StatelessListReply(deps, {
      recipientE164: senderE164,
      listReplyId,
      metaMessageId: msg.id,
    });
    if (res.handled) {
      return;
    }
  }

  // 1b. Interactive button & template quick-reply callbacks
  const isButtonCallback =
    (msg.type === 'interactive' && Boolean(msg.interactive?.button_reply)) ||
    (msg.type === 'button' && Boolean(msg.button?.payload || msg.button?.text));

  if (isButtonCallback) {
    const buttonId =
      msg.interactive?.button_reply?.id ?? msg.button?.payload ?? '';
    const buttonTitle =
      msg.interactive?.button_reply?.title ?? msg.button?.text ?? '';

    if (
      buttonId === '🛑 STOP / Opt-Out' ||
      buttonTitle === '🛑 STOP / Opt-Out' ||
      buttonId.startsWith('OPT_OUT:')
    ) {
      await handleTier2GlobalOptOut(deps, {
        recipientE164: senderE164,
        source: 'INTERACTIVE_BUTTON',
        metaMessageId: msg.id,
      });
      return;
    }

    if (buttonId.startsWith('TOGGLE_FALLBACK_OFF:')) {
      const scheduleId = buttonId.slice('TOGGLE_FALLBACK_OFF:'.length);
      await disableAutoFallback(deps.pool, scheduleId, user.id);
      await deps.adapter.sendText(
        senderE164,
        'Auto-Fallback has been turned OFF for this schedule.',
      );
      return;
    }

    if (
      buttonId.startsWith('CANCEL_JOB:') ||
      buttonId.startsWith('CANCEL_SCHEDULE:')
    ) {
      const scheduleId = buttonId.startsWith('CANCEL_JOB:')
        ? buttonId.slice('CANCEL_JOB:'.length)
        : buttonId.slice('CANCEL_SCHEDULE:'.length);
      await cancelSchedule(deps.pool, scheduleId, user.id, 'USER_CANCELLED');
      await deps.adapter.sendText(
        senderE164,
        'Your scheduled message has been cancelled.',
      );
      return;
    }

    if (
      buttonId.startsWith('SENT_VIA_PERSONAL:') ||
      buttonId === 'BTN_CONFIRM_SENT'
    ) {
      const confirmed = buttonId.startsWith('SENT_VIA_PERSONAL:')
        ? await confirmPersonalSend(
            deps.pool,
            buttonId.slice('SENT_VIA_PERSONAL:'.length),
            user.id,
          )
        : await confirmLatestPersonalSend(deps.pool, user.id);
      if (confirmed) {
        deps.onPersonalSendConfirmed?.();
      }
      await deps.adapter.sendText(
        senderE164,
        'Marked as sent via your personal WhatsApp.',
      );
      return;
    }

    if (
      buttonId.startsWith('BOT_RELAY:') ||
      buttonId.startsWith('SEND_VIA_BOT_NOW:')
    ) {
      const scheduleId = buttonId.startsWith('BOT_RELAY:')
        ? buttonId.slice('BOT_RELAY:'.length)
        : buttonId.slice('SEND_VIA_BOT_NOW:'.length);
      const delegated = await triggerImmediateBotRelay(
        deps.pool,
        scheduleId,
        user.id,
      );
      if (delegated) {
        await deps.adapter.sendText(
          senderE164,
          'Bot Relay has been queued for immediate delivery.',
        );
      } else {
        await deps.adapter.sendText(
          senderE164,
          'Unable to trigger Bot Relay. Ensure the recipient has opted in and the schedule is still active.',
        );
      }
      return;
    }

    if (
      buttonId.startsWith('EDIT_JOB:') ||
      buttonId.startsWith('EDIT_MESSAGE:')
    ) {
      const scheduleId = buttonId.startsWith('EDIT_JOB:')
        ? buttonId.slice('EDIT_JOB:'.length)
        : buttonId.slice('EDIT_MESSAGE:'.length);
      const editDraft = deps.appDek.encryptProfileField(
        JSON.stringify({ scheduleId }),
      );
      await upsertConversationState(deps.pool, {
        senderPhoneHash: phoneBlindIdx,
        stateStep: 'AWAITING_EDIT_MESSAGE',
        draftPayloadEncrypted: editDraft,
        ttlMinutes: 15,
      });
      await deps.adapter.sendText(
        senderE164,
        'Send your updated message text (max 500 characters) to replace this scheduled message.',
      );
      return;
    }

    if (buttonId === 'BTN_START_GUIDED_SCHEDULE') {
      await upsertConversationState(deps.pool, {
        senderPhoneHash: phoneBlindIdx,
        stateStep: 'GUIDED_AWAITING_RECIPIENT',
        draftPayloadEncrypted: deps.appDek.encryptProfileField(JSON.stringify({})),
        ttlMinutes: 15,
      });
      await deps.adapter.sendText(
        senderE164,
        'Step 1/3: Who should receive the message? Share their WhatsApp contact card or reply with their E.164 phone number (e.g. +14155550199).',
      );
      return;
    }

    if (buttonId === 'CONFIRM_DRAFT') {
      const pending = await getActiveConversationState(deps.pool, phoneBlindIdx);
      if (
        pending?.state_step === 'AWAITING_SCHEDULE_CONFIRM' &&
        pending.draft_payload_encrypted
      ) {
        const buf = Buffer.isBuffer(pending.draft_payload_encrypted)
          ? pending.draft_payload_encrypted
          : Buffer.from(pending.draft_payload_encrypted, 'base64');
        const { plaintext: rawJson } = deps.appDek.decryptProfileField(buf);
        const draft = JSON.parse(rawJson) as {
          recipientE164: string;
          recipientName: string;
          scheduledAtIso: string;
          messageBody: string;
          repeatRule?: string;
        };
        await clearConversationState(deps.pool, phoneBlindIdx);
        await finalizeScheduleCreation(deps, {
          sender: user,
          senderE164,
          recipientE164: draft.recipientE164,
          recipientName: draft.recipientName || 'Recipient',
          scheduledAt: new Date(draft.scheduledAtIso),
          messageBody: draft.messageBody,
          repeatRule: deps.enablePhase2Recurrence ? draft.repeatRule : undefined,
        });
      } else {
        await deps.adapter.sendText(
          senderE164,
          'That draft has expired. Please send your schedule again or reply HELP.',
        );
      }
      return;
    }

    if (buttonId === 'DISCARD_DRAFT') {
      await clearConversationState(deps.pool, phoneBlindIdx);
      await deps.adapter.sendText(
        senderE164,
        'Draft discarded. Send HELP or /schedule whenever you are ready.',
      );
      return;
    }
  }

  // 2. Active conversation_states continuation (checked BEFORE non-text rejection so WhatsApp contact cards work!)
  const activeState = await getActiveConversationState(deps.pool, phoneBlindIdx);
  if (activeState) {
    if (
      activeState.state_step === 'AWAITING_RECIPIENT_E164' &&
      activeState.draft_payload_encrypted &&
      (msg.type === 'text' || msg.type === 'contacts')
    ) {
      const buf = Buffer.isBuffer(activeState.draft_payload_encrypted)
        ? activeState.draft_payload_encrypted
        : Buffer.from(activeState.draft_payload_encrypted, 'base64');
      const { plaintext: rawJson } = deps.appDek.decryptProfileField(buf);
      const draft = JSON.parse(rawJson) as {
        recipientName?: string;
        scheduledAtIso?: string;
        messageBody: string;
        repeatRule?: string;
      };

      let candidatePhone: string | undefined;
      let contactName: string | undefined;
      if (msg.type === 'contacts') {
        const extracted = extractPhoneFromContactCards(msg.contacts);
        candidatePhone = extracted.rawPhone;
        contactName = extracted.formattedName;
      } else {
        candidatePhone = (msg.text?.body ?? '').trim();
      }

      if (!candidatePhone) {
        await deps.adapter.sendText(
          senderE164,
          'Could not read a valid phone number from that contact. Please reply with an E.164 phone number (e.g. +14155550199).',
        );
        return;
      }

      const recipientE164 = canonicalizeE164(candidatePhone);
      await clearConversationState(deps.pool, phoneBlindIdx);
      await finalizeScheduleCreation(deps, {
        sender: user,
        senderE164,
        recipientE164,
        recipientName: draft.recipientName ?? contactName ?? 'Recipient',
        scheduledAt: draft.scheduledAtIso
          ? new Date(draft.scheduledAtIso)
          : new Date(Date.now() + 3600_000),
        messageBody: draft.messageBody,
        repeatRule: deps.enablePhase2Recurrence ? draft.repeatRule : undefined,
      });
      return;
    }

    if (
      activeState.state_step === 'GUIDED_AWAITING_RECIPIENT' &&
      (msg.type === 'text' || msg.type === 'contacts')
    ) {
      let candidatePhone: string | undefined;
      let contactName: string | undefined;
      if (msg.type === 'contacts') {
        const extracted = extractPhoneFromContactCards(msg.contacts);
        candidatePhone = extracted.rawPhone;
        contactName = extracted.formattedName;
      } else {
        const textVal = (msg.text?.body ?? '').trim();
        const phoneMatch = /\+?[1-9]\d{6,14}/.exec(textVal);
        if (phoneMatch) {
          candidatePhone = phoneMatch[0].startsWith('+')
            ? phoneMatch[0]
            : `+${phoneMatch[0]}`;
        }
      }
      if (!candidatePhone) {
        await deps.adapter.sendText(
          senderE164,
          'Please provide a valid E.164 phone number (e.g. +14155550199) or share a WhatsApp contact card.',
        );
        return;
      }
      const recipientE164 = canonicalizeE164(candidatePhone);
      await upsertConversationState(deps.pool, {
        senderPhoneHash: phoneBlindIdx,
        stateStep: 'GUIDED_AWAITING_TIME',
        draftPayloadEncrypted: deps.appDek.encryptProfileField(
          JSON.stringify({
            recipientE164,
            recipientName: contactName ?? 'Recipient',
          }),
        ),
        ttlMinutes: 15,
      });
      await deps.adapter.sendText(
        senderE164,
        'Step 2/3: When should this message be sent? Reply e.g. "tomorrow at 9:00 AM", "in 30m", or "2026-12-20 16:30".',
      );
      return;
    }

    if (
      activeState.state_step === 'GUIDED_AWAITING_TIME' &&
      activeState.draft_payload_encrypted &&
      msg.type === 'text'
    ) {
      const timeText = (msg.text?.body ?? '').trim();
      const parsedTime = parseEnglishDateTimeExpression(
        timeText,
        user.timezone || 'UTC',
      );
      if (!parsedTime.date || parsedTime.isPast) {
        await deps.adapter.sendText(
          senderE164,
          'Please reply with a valid future English time (e.g. "tomorrow at 9:00 AM", "in 30m", or "2026-12-20 16:30").',
        );
        return;
      }

      const buf = Buffer.isBuffer(activeState.draft_payload_encrypted)
        ? activeState.draft_payload_encrypted
        : Buffer.from(activeState.draft_payload_encrypted, 'base64');
      const { plaintext: rawJson } = deps.appDek.decryptProfileField(buf);
      const draft = JSON.parse(rawJson) as {
        recipientE164: string;
        recipientName?: string;
        messageBody?: string | null;
      };

      if (draft.messageBody) {
        await clearConversationState(deps.pool, phoneBlindIdx);
        await finalizeScheduleCreation(deps, {
          sender: user,
          senderE164,
          recipientE164: draft.recipientE164,
          recipientName: draft.recipientName ?? 'Recipient',
          scheduledAt: parsedTime.date,
          messageBody: draft.messageBody,
        });
        return;
      }

      await upsertConversationState(deps.pool, {
        senderPhoneHash: phoneBlindIdx,
        stateStep: 'GUIDED_AWAITING_MESSAGE',
        draftPayloadEncrypted: deps.appDek.encryptProfileField(
          JSON.stringify({
            recipientE164: draft.recipientE164,
            recipientName: draft.recipientName ?? 'Recipient',
            scheduledAtIso: parsedTime.date.toISOString(),
          }),
        ),
        ttlMinutes: 15,
      });
      await deps.adapter.sendText(
        senderE164,
        'Step 3/3: What plain-text message should be sent (max 500 characters)?',
      );
      return;
    }

    if (
      activeState.state_step === 'GUIDED_AWAITING_MESSAGE' &&
      activeState.draft_payload_encrypted &&
      msg.type === 'text'
    ) {
      const bodyText = (msg.text?.body ?? '').trim();
      const check = validatePlainTextAndMedia('text', bodyText);
      if (!check.allowed) {
        await deps.adapter.sendText(
          senderE164,
          check.errorMessage ?? 'Message must be plain text up to 500 characters.',
        );
        return;
      }
      const buf = Buffer.isBuffer(activeState.draft_payload_encrypted)
        ? activeState.draft_payload_encrypted
        : Buffer.from(activeState.draft_payload_encrypted, 'base64');
      const { plaintext: rawJson } = deps.appDek.decryptProfileField(buf);
      const draft = JSON.parse(rawJson) as {
        recipientE164: string;
        recipientName?: string;
        scheduledAtIso: string;
      };
      await clearConversationState(deps.pool, phoneBlindIdx);
      await finalizeScheduleCreation(deps, {
        sender: user,
        senderE164,
        recipientE164: draft.recipientE164,
        recipientName: draft.recipientName ?? 'Recipient',
        scheduledAt: new Date(draft.scheduledAtIso),
        messageBody: bodyText,
      });
      return;
    }

    if (
      activeState.state_step === 'AWAITING_EDIT_MESSAGE' &&
      activeState.draft_payload_encrypted &&
      msg.type === 'text'
    ) {
      const updatedBody = (msg.text?.body ?? '').trim();
      const mediaCheck = validatePlainTextAndMedia('text', updatedBody);
      if (!mediaCheck.allowed) {
        await deps.adapter.sendText(
          senderE164,
          mediaCheck.errorMessage ?? 'Message must be plain text up to 500 characters.',
        );
        return;
      }

      const buf = Buffer.isBuffer(activeState.draft_payload_encrypted)
        ? activeState.draft_payload_encrypted
        : Buffer.from(activeState.draft_payload_encrypted, 'base64');
      const { plaintext: rawJson } = deps.appDek.decryptProfileField(buf);
      const { scheduleId } = JSON.parse(rawJson) as { scheduleId: string };

      const existing = await findScheduleByIdForUser(deps.pool, scheduleId, user.id);
      if (!existing) {
        await clearConversationState(deps.pool, phoneBlindIdx);
        await deps.adapter.sendText(
          senderE164,
          'That scheduled message could not be found or is no longer editable.',
        );
        return;
      }

      const recipientPhoneBuf = Buffer.isBuffer(existing.recipient_phone_encrypted)
        ? existing.recipient_phone_encrypted
        : Buffer.from(existing.recipient_phone_encrypted, 'base64');
      const { plaintext: recipientE164 } =
        deps.appDek.decryptProfileField(recipientPhoneBuf);

      const sealed = await deps.kmsEnvelope.encryptMessage(updatedBody);
      const waMeLink = buildWaMeLink(recipientE164, updatedBody);

      const updated = await updateScheduleMessageContent(
        deps.pool,
        scheduleId,
        user.id,
        {
          messageContentEncrypted: sealed.messageContentEncrypted,
          dekEncrypted: sealed.dekEncrypted,
          kmsKeyId: sealed.kmsKeyId,
          contentSha256: computeContentSha256(updatedBody),
          waMeLink,
        },
      );
      await clearConversationState(deps.pool, phoneBlindIdx);

      if (updated) {
        await deps.adapter.sendText(
          senderE164,
          'Your scheduled message text has been updated.',
        );
      } else {
        await deps.adapter.sendText(
          senderE164,
          'Unable to edit this schedule because it is already dispatching or completed.',
        );
      }
      return;
    }

    if (
      activeState.state_step === 'TIER1_OPT_OUT_DISAMBIGUATION' &&
      msg.type === 'text'
    ) {
      await handleTier1DisambiguationReply(deps, {
        recipientE164: senderE164,
        selectionText: (msg.text?.body ?? '').trim(),
        state: activeState,
        metaMessageId: msg.id,
      });
      return;
    }
  }

  // 3. Non-text multimedia rejection
  if (msg.type !== 'text') {
    const check = validatePlainTextAndMedia(msg.type);
    await deps.adapter.sendText(
      senderE164,
      check.errorMessage ?? 'Only plain-text messages are supported.',
    );
    return;
  }

  const rawText = (msg.text?.body ?? '').trim();

  // 4. Phase-1 keywords (explicitly excluding Cancel/End/Quit)
  if (isExcludedConversationalWord(rawText)) {
    await deps.adapter.sendText(
      senderE164,
      'Got it. If you want to cancel a specific schedule, tap "Cancel Schedule" on its card.',
    );
    return;
  }

  const upper = rawText.toUpperCase();

  if (upper.startsWith('NAME ')) {
    const preferredName = rawText.slice(5).trim();
    if (preferredName.length > 0) {
      await updateUserDisplayName(
        deps.pool,
        phoneBlindIdx,
        deps.appDek.encryptProfileField(preferredName),
      );
      await deps.adapter.sendText(
        senderE164,
        `Thanks! Your display name is now set to "${preferredName}".`,
      );
    }
    return;
  }

  if (
    upper === 'START' ||
    upper === 'YES' ||
    upper.startsWith('START ')
  ) {
    const optInSource = upper.startsWith('START') ? 'INBOUND_START' : 'INBOUND_YES';
    let targetSenderHash = phoneBlindIdx;
    if (upper.startsWith('START ')) {
      const arg = rawText.slice('START '.length).trim();
      if (/^[0-9a-f]{64}$/i.test(arg)) {
        targetSenderHash = arg.toLowerCase();
      } else if (/^\+?[1-9]\d{6,14}$/.test(arg)) {
        const senderArgE164 = canonicalizeE164(arg.startsWith('+') ? arg : `+${arg}`);
        targetSenderHash = computePhoneBlindIndex(senderArgE164, pepper);
      }
    }

    await upsertInboundOptIn(deps.pool, {
      senderPhoneHash: targetSenderHash,
      recipientPhoneHash: phoneBlindIdx,
      source: optInSource,
      metaMessageId: msg.id,
    });
    await deps.adapter.sendText(
      senderE164,
      'You are now opted in to receive scheduled messages via Bot Relay.',
    );
    return;
  }

  if (upper === 'STOP') {
    await handleTier2GlobalOptOut(deps, {
      recipientE164: senderE164,
      source: 'KEYWORD_STOP',
      metaMessageId: msg.id,
    });
    return;
  }

  // Strictly match `UNSUBSCRIBE <Name>` for Tier 1; never misclassify natural phrases like "Stop by the store"
  if (upper.startsWith('UNSUBSCRIBE ')) {
    const targetSenderName = rawText.slice('UNSUBSCRIBE '.length).trim();
    if (targetSenderName.length > 0) {
      await handleTier1PerSenderOptOut(deps, {
        recipientE164: senderE164,
        targetSenderName,
        metaMessageId: msg.id,
      });
      return;
    }
  }

  if (upper === 'HELP' || upper === '?') {
    await deps.adapter.sendInteractiveButtons(
      senderE164,
      DETERMINISTIC_HELP_TEXT,
      [
        {
          type: 'reply',
          reply: { id: 'BTN_START_GUIDED_SCHEDULE', title: '📅 New Schedule' },
        },
      ],
    );
    return;
  }

  // 4b. Deterministic Slash Grammar (FR-CLI-03..06 / ADR-004, enabled by default in zero-AI mode)
  if (rawText.startsWith('/')) {
    const slashEnabled =
      deps.enablePhase2SlashCommands ??
      process.env.ENABLE_PHASE2_SLASH_COMMANDS !== 'false';
    if (!slashEnabled) {
      await deps.adapter.sendText(
        senderE164,
        'Power-user slash commands are part of Phase 2 and are not enabled yet. Send a deterministic English schedule request or reply HELP.',
      );
      return;
    }

    await handlePhase2SlashCommand(deps, {
      user,
      senderE164,
      phoneBlindIdx,
      rawText,
    });
    return;
  }

  // 5. Deterministic English Schedule Recognizer (Zero AI / Zero External NLU)
  await createScheduleFromInboundText(deps, {
    sender: user,
    senderE164,
    rawText,
    messageType: msg.type,
    metaMessageId: msg.id,
  });
}
