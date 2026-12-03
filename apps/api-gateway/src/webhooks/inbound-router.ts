import {
  canonicalizeE164,
  computePhoneBlindIndex,
  type AppDekKeyRing,
  type KmsEnvelopeService,
} from '@scheduler/crypto';
import {
  cancelSchedule,
  clearConversationState,
  confirmPersonalSend,
  disableAutoFallback,
  getActiveConversationState,
  inferTimezoneFromE164,
  updateUserDisplayName,
  upsertInboundOptIn,
  upsertUserFromWebhook,
} from '@scheduler/database';
import type { WhatsAppCloudApiAdapter } from '@scheduler/adapter-whatsapp-cloud-api';
import { validatePlainTextAndMedia } from '../services/anti-abuse.service.js';
import {
  handleTier1DisambiguationReply,
  handleTier1PerSenderOptOut,
  handleTier2GlobalOptOut,
  isExcludedConversationalWord,
  type DbPool,
} from '../services/opt-out.service.js';
import {
  createScheduleFromInboundText,
  finalizeScheduleCreation,
} from '../services/schedule-creation.service.js';
import type { FetchLike } from '../services/nlu-client.service.js';

export interface InboundMessage {
  id: string;
  from: string;
  type: string;
  timestamp: string;
  text?: { body: string };
  interactive?: {
    type: string;
    button_reply?: { id: string; title: string };
  };
}

export interface InboundRouterDeps {
  pool: DbPool;
  adapter: WhatsAppCloudApiAdapter;
  appDek: AppDekKeyRing;
  kmsEnvelope: KmsEnvelopeService;
  nluEndpointUrl: string;
  wabaPhoneE164: string;
  blindIndexPepper?: string;
  fetchImpl?: FetchLike;
  onOptOutMetric?: (tier: 'GLOBAL' | 'PER_SENDER') => void;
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

  // Step 0: Bootstrap / upsert user
  const user = await upsertUserFromWebhook(deps.pool, {
    senderPhoneHash: phoneBlindIdx,
    senderPhoneEncrypted: deps.appDek.encryptProfileField(senderE164),
    senderNameEncrypted: deps.appDek.encryptProfileField('User'),
    timezone,
  });

  // 1. Interactive button callbacks
  if (msg.type === 'interactive' && msg.interactive?.button_reply) {
    const buttonId = msg.interactive.button_reply.id;
    const buttonTitle = msg.interactive.button_reply.title;

    if (buttonId === '🛑 STOP / Opt-Out' || buttonTitle === '🛑 STOP / Opt-Out') {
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

    if (buttonId.startsWith('CANCEL_JOB:')) {
      const scheduleId = buttonId.slice('CANCEL_JOB:'.length);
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
      if (buttonId.startsWith('SENT_VIA_PERSONAL:')) {
        const scheduleId = buttonId.slice('SENT_VIA_PERSONAL:'.length);
        await confirmPersonalSend(deps.pool, scheduleId, user.id);
      }
      await deps.adapter.sendText(
        senderE164,
        'Marked as sent via your personal WhatsApp.',
      );
      return;
    }

    if (buttonId.startsWith('BOT_RELAY:')) {
      await deps.adapter.sendText(
        senderE164,
        'Bot Relay has been queued for this message.',
      );
      return;
    }

    if (buttonId.startsWith('EDIT_JOB:')) {
      await deps.adapter.sendText(
        senderE164,
        'Send your updated schedule message to replace this job.',
      );
      return;
    }
  }

  // 2. Non-text multimedia rejection
  if (msg.type !== 'text') {
    const check = validatePlainTextAndMedia(msg.type);
    await deps.adapter.sendText(
      senderE164,
      check.errorMessage ?? 'Only plain-text messages are supported.',
    );
    return;
  }

  const rawText = (msg.text?.body ?? '').trim();

  // 3. Active conversation_states continuation
  const activeState = await getActiveConversationState(deps.pool, phoneBlindIdx);
  if (activeState) {
    if (activeState.state_step === 'TIER1_OPT_OUT_DISAMBIGUATION') {
      await handleTier1DisambiguationReply(deps, {
        recipientE164: senderE164,
        selectionText: rawText,
        state: activeState,
        metaMessageId: msg.id,
      });
      return;
    }

    if (activeState.state_step === 'AWAITING_RECIPIENT_E164' && activeState.draft_payload_encrypted) {
      const buf = Buffer.isBuffer(activeState.draft_payload_encrypted)
        ? activeState.draft_payload_encrypted
        : Buffer.from(activeState.draft_payload_encrypted, 'base64');
      const { plaintext: rawJson } = deps.appDek.decryptProfileField(buf);
      const draft = JSON.parse(rawJson) as {
        recipientName?: string;
        scheduledAtIso?: string;
        messageBody: string;
      };
      const recipientE164 = canonicalizeE164(rawText);
      await clearConversationState(deps.pool, phoneBlindIdx);
      await finalizeScheduleCreation(deps, {
        sender: user,
        senderE164,
        recipientE164,
        recipientName: draft.recipientName ?? 'Recipient',
        scheduledAt: draft.scheduledAtIso
          ? new Date(draft.scheduledAtIso)
          : new Date(Date.now() + 3600_000),
        messageBody: draft.messageBody,
      });
      return;
    }
  }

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

  if (upper === 'START' || upper === 'YES') {
    await upsertInboundOptIn(deps.pool, {
      senderPhoneHash: phoneBlindIdx,
      recipientPhoneHash: phoneBlindIdx,
      source: upper,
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

  if (upper.startsWith('UNSUBSCRIBE ') || upper.startsWith('STOP ')) {
    const targetSenderName = upper.startsWith('UNSUBSCRIBE ')
      ? rawText.slice('UNSUBSCRIBE '.length).trim()
      : rawText.slice('STOP '.length).trim();
    await handleTier1PerSenderOptOut(deps, {
      recipientE164: senderE164,
      targetSenderName,
      metaMessageId: msg.id,
    });
    return;
  }

  // 5. Default fallthrough to ScheduleCreationService
  await createScheduleFromInboundText(deps, {
    sender: user,
    senderE164,
    rawText,
    messageType: msg.type,
  });
}
