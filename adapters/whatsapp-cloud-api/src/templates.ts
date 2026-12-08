import { MAX_PLAINTEXT_MESSAGE_LENGTH } from '@chronosend/adapter-sdk';

export const TEMPLATE_LOCALE = 'en_US' as const;

export interface MetaTemplateTextParameter {
  type: 'text';
  text: string;
}

export interface MetaTemplateComponent {
  type: 'body' | 'button';
  sub_type?: 'quick_reply' | 'url';
  index?: string;
  parameters: MetaTemplateTextParameter[];
}

export interface MetaTemplatePayload {
  name: string;
  language: {
    code: typeof TEMPLATE_LOCALE;
  };
  components: MetaTemplateComponent[];
}

export interface InteractiveReplyButton {
  type: 'reply';
  reply: {
    id: string;
    title: string;
  };
}

export interface InteractiveListRow {
  id: string;
  title: string;
  description?: string;
}

export interface InteractiveListSection {
  title: string;
  rows: InteractiveListRow[];
}

/**
 * Formats an E.164 phone number into a masked display string, e.g. `+919876512345` -> `+91-98XXX-12345`.
 */
export function formatMaskedPhone(e164: string): string {
  const digits = e164.replace(/[^\d]/g, '');
  if (digits.length < 7) {
    return e164;
  }

  // Common 2-digit country code + 10-digit national number (e.g. +91-98XXX-12345)
  if (digits.length === 12) {
    const cc = digits.slice(0, 2);
    const prefix = digits.slice(2, 4);
    const suffix = digits.slice(-5);
    return `+${cc}-${prefix}XXX-${suffix}`;
  }

  // US/CA 1-digit country code + 10-digit national number (e.g. +1-41XXX-56789)
  if (digits.length === 11 && digits.startsWith('1')) {
    const prefix = digits.slice(1, 3);
    const suffix = digits.slice(-5);
    return `+1-${prefix}XXX-${suffix}`;
  }

  const ccLen = Math.max(1, digits.length - 10);
  const cc = digits.slice(0, ccLen);
  const prefix = digits.slice(ccLen, ccLen + 2);
  const suffix = digits.slice(-5);
  return `+${cc}-${prefix}XXX-${suffix}`;
}

/**
 * Builds a `https://wa.me/<digits>?text=<encoded>` deep link.
 */
export function buildWaMeLink(recipientE164: string, plaintext: string): string {
  const digitsOnly = recipientE164.replace(/[^\d]/g, '');
  return `https://wa.me/${digitsOnly}?text=${encodeURIComponent(plaintext)}`;
}

/**
 * Builds the trailing URL suffix (`{BobE164NoPlus}?text={URLEncodedPlaintext}`)
 * for Meta v22.0 `https://wa.me/{{1}}` URL buttons.
 */
export function buildWaMeUrlSuffix(recipientE164: string, plaintext: string): string {
  const digitsOnly = recipientE164.replace(/[^\d]/g, '');
  return `${digitsOnly}?text=${encodeURIComponent(plaintext)}`;
}

/**
 * 1. `hybrid_notify_alice_v1` (UTILITY, en_US):
 * 3 body params (`{{1}}` recipient, `{{2}}` message text, `{{3}}` clock time)
 * + 2 quick replies (`✏️ Edit Message`, `❌ Cancel Schedule`).
 */
export function buildHybridNotifyAliceTemplate(params: {
  recipient: string;
  messageText: string;
  clockTime: string;
  jobId: string;
}): MetaTemplatePayload {
  return {
    name: 'hybrid_notify_alice_v1',
    language: { code: TEMPLATE_LOCALE },
    components: [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: params.recipient },
          { type: 'text', text: params.messageText },
          { type: 'text', text: params.clockTime }
        ]
      },
      {
        type: 'button',
        sub_type: 'quick_reply',
        index: '0',
        parameters: [{ type: 'text', text: `EDIT_MESSAGE:${params.jobId}` }]
      },
      {
        type: 'button',
        sub_type: 'quick_reply',
        index: '1',
        parameters: [{ type: 'text', text: `CANCEL_SCHEDULE:${params.jobId}` }]
      }
    ]
  };
}

/**
 * 2. `hybrid_dispatch_card_v1` (UTILITY, en_US):
 * 2 body params (`{{1}}` recipient, `{{2}}` clock time)
 * + single trailing URL button `https://wa.me/{{1}}` (`{BobE164NoPlus}?text={URLEncodedPlaintext}`)
 * + quick reply `✅ I Sent It`.
 */
export function buildHybridDispatchCardTemplate(params: {
  recipient: string;
  clockTime: string;
  recipientE164: string;
  plaintext: string;
  jobId: string;
}): MetaTemplatePayload {
  return {
    name: 'hybrid_dispatch_card_v1',
    language: { code: TEMPLATE_LOCALE },
    components: [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: params.recipient },
          { type: 'text', text: params.clockTime }
        ]
      },
      {
        type: 'button',
        sub_type: 'url',
        index: '0',
        parameters: [{ type: 'text', text: buildWaMeUrlSuffix(params.recipientE164, params.plaintext) }]
      },
      {
        type: 'button',
        sub_type: 'quick_reply',
        index: '1',
        parameters: [{ type: 'text', text: `SENT_VIA_PERSONAL:${params.jobId}` }]
      }
    ]
  };
}

/**
 * 3. `hybrid_escalation_v1` (UTILITY, en_US):
 * 2 body params (`{{1}}` recipient, `{{2}}` clock time)
 * + single trailing URL button `https://wa.me/{{1}}`
 * + 2 quick replies (`🤖 Send via Bot Now`, `✅ Already Sent`).
 */
export function buildHybridEscalationTemplate(params: {
  recipient: string;
  clockTime: string;
  recipientE164: string;
  plaintext: string;
  jobId: string;
}): MetaTemplatePayload {
  return {
    name: 'hybrid_escalation_v1',
    language: { code: TEMPLATE_LOCALE },
    components: [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: params.recipient },
          { type: 'text', text: params.clockTime }
        ]
      },
      {
        type: 'button',
        sub_type: 'url',
        index: '0',
        parameters: [{ type: 'text', text: buildWaMeUrlSuffix(params.recipientE164, params.plaintext) }]
      },
      {
        type: 'button',
        sub_type: 'quick_reply',
        index: '1',
        parameters: [{ type: 'text', text: `SEND_VIA_BOT_NOW:${params.jobId}` }]
      },
      {
        type: 'button',
        sub_type: 'quick_reply',
        index: '2',
        parameters: [{ type: 'text', text: `SENT_VIA_PERSONAL:${params.jobId}` }]
      }
    ]
  };
}

/**
 * 4. `scheduled_relay_v1` (UTILITY, en_US):
 * 3 body params (`{{1}}` `Name (Masked Phone)`, `{{2}}` plaintext <= 500 chars, `{{3}}` sender first name)
 * + `[🛑 STOP / Opt-Out]` quick reply footer.
 */
export function buildScheduledRelayTemplate(params: {
  senderName: string;
  senderE164: string;
  plaintext: string;
  senderFirstName: string;
  jobId: string;
}): MetaTemplatePayload {
  if (params.plaintext.length === 0 || params.plaintext.length > MAX_PLAINTEXT_MESSAGE_LENGTH) {
    throw new Error(
      `scheduled_relay_v1 plaintext must be between 1 and ${MAX_PLAINTEXT_MESSAGE_LENGTH} characters (got ${params.plaintext.length})`
    );
  }

  const senderDisplay = `${params.senderName} (${formatMaskedPhone(params.senderE164)})`;

  return {
    name: 'scheduled_relay_v1',
    language: { code: TEMPLATE_LOCALE },
    components: [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: senderDisplay },
          { type: 'text', text: params.plaintext },
          { type: 'text', text: params.senderFirstName }
        ]
      },
      {
        type: 'button',
        sub_type: 'quick_reply',
        index: '0',
        parameters: [{ type: 'text', text: `OPT_OUT:${params.jobId}` }]
      }
    ]
  };
}

/**
 * 5. `scheduled_cancelled_v1` (UTILITY, en_US):
 * 2 body params (`{{1}}` recipient, `{{2}}` scheduled time).
 */
export function buildScheduledCancelledTemplate(params: {
  recipient: string;
  scheduledTime: string;
}): MetaTemplatePayload {
  return {
    name: 'scheduled_cancelled_v1',
    language: { code: TEMPLATE_LOCALE },
    components: [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: params.recipient },
          { type: 'text', text: params.scheduledTime }
        ]
      }
    ]
  };
}

/**
 * Interactive session buttons: Confirmation card (`TOGGLE_FALLBACK_OFF:<uuid>`, `CANCEL_JOB:<uuid>`).
 */
export function buildConfirmationButtons(jobId: string): InteractiveReplyButton[] {
  return [
    {
      type: 'reply',
      reply: {
        id: `TOGGLE_FALLBACK_OFF:${jobId}`,
        title: '🔕 No Bot Fallback'
      }
    },
    {
      type: 'reply',
      reply: {
        id: `CANCEL_JOB:${jobId}`,
        title: '❌ Cancel'
      }
    }
  ];
}

/**
 * Interactive session buttons: Collision disambiguation (`1️⃣ ...`, `2️⃣ ...`, `3️⃣ Both`).
 */
export function buildCollisionDisambiguationButtons(params: {
  firstLabel: string;
  firstId: string;
  secondLabel: string;
  secondId: string;
  bothId: string;
}): InteractiveReplyButton[] {
  return [
    {
      type: 'reply',
      reply: {
        id: params.firstId,
        title: `1️⃣ ${params.firstLabel}`.slice(0, 20)
      }
    },
    {
      type: 'reply',
      reply: {
        id: params.secondId,
        title: `2️⃣ ${params.secondLabel}`.slice(0, 20)
      }
    },
    {
      type: 'reply',
      reply: {
        id: params.bothId,
        title: '3️⃣ Both'
      }
    }
  ];
}

/**
 * Interactive session list sections for stateless Tier-1 disambiguation
 * (`UNSUB_PAIR:<senderPhoneHash>` rows + `UNSUB_ALL`).
 */
export function buildTier1UnsubscribeListSections(
  candidates: Array<{ senderPhoneHash: string; senderName: string; maskedPhone: string }>
): InteractiveListSection[] {
  const rows: InteractiveListRow[] = candidates.slice(0, 9).map((c) => ({
    id: `UNSUB_PAIR:${c.senderPhoneHash}`,
    title: c.senderName.slice(0, 24),
    description: c.maskedPhone.slice(0, 72)
  }));

  rows.push({
    id: 'UNSUB_ALL',
    title: 'Unsubscribe All',
    description: 'Stop scheduled messages from all senders globally'
  });

  return [
    {
      title: 'Select sender to block',
      rows
    }
  ];
}
