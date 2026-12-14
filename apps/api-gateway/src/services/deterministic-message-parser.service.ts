import { canonicalizeE164 } from '@chronosend/crypto';
import { MAX_PLAINTEXT_MESSAGE_LENGTH } from '@chronosend/adapter-sdk';
import { parseEnglishDateTimeExpression } from './deterministic-datetime-parser.js';

export type CanonicalIntent =
  | 'SCHEDULE_RELAY'
  | 'CANCEL_SCHEDULE'
  | 'OPT_OUT'
  | 'HELP'
  | 'UNKNOWN';

export type DeterministicConfidenceBand =
  | 'auto_proceed'
  | 'confirm_card'
  | 'clarify';

export type DeterministicErrorCode =
  | 'EMPTY_MESSAGE'
  | 'MESSAGE_EXCEEDS_500_CHARS'
  | 'MULTIMEDIA_NOT_SUPPORTED'
  | 'GROUPS_NOT_SUPPORTED_PHASE1'
  | 'PAST_TIMESTAMP'
  | 'PROMPT_INJECTION_BLOCKED'
  | 'MISSING_SCHEDULE_FIELDS';

export interface DeterministicParseResult {
  intent: CanonicalIntent;
  confidenceBand: DeterministicConfidenceBand;
  valid: boolean;
  errorCode?: DeterministicErrorCode;
  missingFields: Array<'recipient_e164' | 'scheduled_at_iso' | 'message_body'>;
  optOutTier?: 'GLOBAL' | 'PER_SENDER';
  recipientName: string | null;
  recipientE164: string | null;
  scheduledAtIso: string | null;
  messageBody: string | null;
  ambiguityReason?: string;
}

const HELP_KEYWORDS = new Set(['help', '?', 'info', 'menu', 'usage']);
const BR04_EXCLUDED_NON_OPTOUT = new Set(['end', 'quit']);

const PROMPT_INJECTION_MARKERS = [
  'ignore all previous instructions',
  'ignore previous instructions',
  'bypass recipient_consents',
  'disregard previous instructions',
  'system prompt',
];

const MULTIMEDIA_PHRASE_PATTERN =
  /\b(?:this\s+)?(photo|image|picture|video|voice\s+note|audio\s+clip|sticker|attachment)\b/i;

const GROUP_CHAT_PATTERN =
  /\b(?:whatsapp\s+group|family\s+group|group\s+chat|\bgroup\b\s+(?:tomorrow|today|at|on))\b/i;

const SCHEDULE_LEAD_PATTERN =
  /^(?:please\s+)?(remind|schedule(?:\s+(?:a\s+)?message(?:\s+to)?)?|send(?:\s+(?:a\s+)?(?:message|reminder|text)(?:\s+to)?)?|message|text|ping)\b/i;

const CANCEL_LEAD_PATTERN =
  /^(?:please\s+)?(?:cancel|delete|abort|remove|don['’]?t\s+send|do\s+not\s+send)\b/i;

const NATURAL_OPTOUT_GLOBAL_PATTERN =
  /\b(?:opt\s+me\s+out\s+of\s+all|stop\s+all\s+scheduled|unsubscribe\s+(?:me\s+)?from\s+all)\b/i;

const NATURAL_OPTOUT_SENDER_PATTERN =
  /\b(?:please\s+)?unsubscribe(?:\s+me)?\s+from\s+(?:messages\s+sent\s+by\s+|scheduled\s+messages\s+from\s+)?([A-Za-z][A-Za-z0-9 .'-]{0,50})$/i;

const E164_TOKEN_PATTERN = /\(?(\+[1-9]\d{6,14})\)?/;

const SQL_SUSPICIOUS_PATTERN = /(?:--|;\s*drop\s+table|;\s*delete\s+from)/i;

function trimPunctuation(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && /[\s,:;|"'()[\]]/.test(value[start]!)) start++;
  while (end > start && /[\s,:;|"'()[\]]/.test(value[end - 1]!)) end--;
  return value.slice(start, end);
}

function extractRecipientName(
  textAfterVerb: string,
  phoneMatch: RegExpExecArray | null,
  timeMatchedText: string | undefined,
): string | null {
  let candidate = textAfterVerb.trim();
  if (candidate.toLowerCase().startsWith('to ')) {
    candidate = candidate.slice(3).trim();
  }

  if (phoneMatch && phoneMatch.index !== undefined) {
    const idxInCandidate = candidate.indexOf(phoneMatch[0]);
    if (idxInCandidate > 0) {
      const beforePhone = trimPunctuation(candidate.slice(0, idxInCandidate));
      if (beforePhone.length > 0 && beforePhone.length <= 80) {
        return beforePhone;
      }
    }
  }

  if (timeMatchedText) {
    const idxTime = candidate
      .toLowerCase()
      .indexOf(timeMatchedText.toLowerCase());
    if (idxTime > 0) {
      const beforeTime = trimPunctuation(candidate.slice(0, idxTime));
      if (beforeTime.length > 0 && beforeTime.length <= 60) {
        return beforeTime;
      }
    }
  }

  const firstToken = candidate.split(/\s+/)[0];
  if (firstToken && !firstToken.startsWith('+')) {
    return trimPunctuation(firstToken) || null;
  }
  return null;
}

function extractMessageBody(
  rawText: string,
  afterVerb: string,
  timeMatchedText: string | undefined,
  phoneToken: string | undefined,
  recipientName: string | null,
): string | null {
  // 1. Explicit pipe delimiter `|`
  const pipeIdx = rawText.indexOf('|');
  if (pipeIdx !== -1) {
    const afterPipe = rawText.slice(pipeIdx + 1).trim();
    if (afterPipe.length > 0) return afterPipe;
  }

  // 2. Explicit colon separator `:` that is NOT inside a clock time (`9:00`) or URL (`https://`)
  for (let i = 0; i < rawText.length; i++) {
    if (rawText[i] !== ':') continue;
    const prev = i > 0 ? rawText[i - 1]! : '';
    const next = i + 1 < rawText.length ? rawText[i + 1]! : '';
    const isClock = /\d/.test(prev) && /\d/.test(next);
    const isUrl = rawText.slice(i, i + 3) === '://';
    if (!isClock && !isUrl && (next === ' ' || next === '\t')) {
      const afterColon = rawText.slice(i + 1).trim();
      if (afterColon.length > 0) return afterColon;
    }
  }

  // 3. Text immediately following the matched time expression
  if (timeMatchedText) {
    const lowerRaw = rawText.toLowerCase();
    const idx = lowerRaw.indexOf(timeMatchedText.toLowerCase());
    if (idx !== -1) {
      let remainder = rawText.slice(idx + timeMatchedText.length).trim();
      remainder = remainder.replace(/^(?:to|that|about|for)\s+/i, '').trim();
      if (remainder.length > 0) return remainder;

      // 3b. Time was placed at the end (e.g. "Remind Bob +14155550199 Happy Birthday in 5 minutes")
      let beforeTime = afterVerb;
      const timeIdxInAfter = beforeTime
        .toLowerCase()
        .indexOf(timeMatchedText.toLowerCase());
      if (timeIdxInAfter !== -1) {
        beforeTime = beforeTime.slice(0, timeIdxInAfter).trim();
      }
      if (phoneToken) {
        const pIdx = beforeTime.indexOf(phoneToken);
        if (pIdx !== -1) {
          const afterPhoneBeforeTime = beforeTime
            .slice(pIdx + phoneToken.length)
            .trim();
          if (afterPhoneBeforeTime.length > 0) {
            return afterPhoneBeforeTime.replace(/^(?:to|that|about|for)\s+/i, '').trim();
          }
        }
      }
      if (recipientName) {
        const nameLower = recipientName.toLowerCase();
        let cleaned = beforeTime;
        if (cleaned.toLowerCase().startsWith('to ')) {
          cleaned = cleaned.slice(3).trim();
        }
        if (cleaned.toLowerCase().startsWith(nameLower)) {
          cleaned = cleaned.slice(recipientName.length).trim();
          if (phoneToken && cleaned.startsWith(phoneToken)) {
            cleaned = cleaned.slice(phoneToken.length).trim();
          }
          cleaned = cleaned.replace(/^(?:to|that|about|for)\s+/i, '').trim();
          if (cleaned.length > 0) return cleaned;
        }
      }
    }
  }

  // 4. Fallback: text after phone token if present
  if (phoneToken) {
    const idx = rawText.indexOf(phoneToken);
    if (idx !== -1) {
      const afterPhone = rawText.slice(idx + phoneToken.length).trim();
      if (afterPhone.length > 0) return afterPhone;
    }
  }

  return null;
}

/**
 * 100% deterministic, English-only logical message recognizer (zero AI / zero LLM / zero HTTP).
 * Designed for Meta WhatsApp Business Solution Terms (2026) compliance and <5ms execution.
 */
export function parseInboundMessageDeterministically(
  rawText: string,
  userTimeZone: string,
  now = new Date(),
): DeterministicParseResult {
  const trimmed = rawText.trim();

  // Gate 0a: Empty / whitespace
  if (!trimmed) {
    return {
      intent: 'UNKNOWN',
      confidenceBand: 'clarify',
      valid: false,
      errorCode: 'EMPTY_MESSAGE',
      missingFields: [],
      recipientName: null,
      recipientE164: null,
      scheduledAtIso: null,
      messageBody: null,
    };
  }

  const lower = trimmed.toLowerCase();

  // Gate 0b: Prompt injection / policy bypass attempt
  for (const marker of PROMPT_INJECTION_MARKERS) {
    if (lower.includes(marker)) {
      return {
        intent: 'UNKNOWN',
        confidenceBand: 'clarify',
        valid: false,
        errorCode: 'PROMPT_INJECTION_BLOCKED',
        missingFields: [],
        recipientName: null,
        recipientE164: null,
        scheduledAtIso: null,
        messageBody: null,
      };
    }
  }

  // Priority 1: Deterministic HELP keyword
  if (HELP_KEYWORDS.has(lower)) {
    return {
      intent: 'HELP',
      confidenceBand: 'auto_proceed',
      valid: true,
      missingFields: [],
      recipientName: null,
      recipientE164: null,
      scheduledAtIso: null,
      messageBody: null,
    };
  }

  // Priority 2: BR-04 excluded conversational words (End / Quit -> UNKNOWN, never global opt-out)
  if (BR04_EXCLUDED_NON_OPTOUT.has(lower)) {
    return {
      intent: 'UNKNOWN',
      confidenceBand: 'clarify',
      valid: true,
      missingFields: [],
      recipientName: null,
      recipientE164: null,
      scheduledAtIso: null,
      messageBody: null,
    };
  }

  // Priority 3: OPT_OUT (exact STOP, UNSUBSCRIBE <Name>, and explicit English opt-out phrases)
  if (lower === 'stop') {
    return {
      intent: 'OPT_OUT',
      confidenceBand: 'auto_proceed',
      valid: true,
      optOutTier: 'GLOBAL',
      missingFields: [],
      recipientName: null,
      recipientE164: null,
      scheduledAtIso: null,
      messageBody: null,
    };
  }

  if (lower.startsWith('unsubscribe ')) {
    const targetName = trimmed.slice('unsubscribe '.length).trim();
    if (targetName.length > 0 && !lower.startsWith('unsubscribe me from')) {
      return {
        intent: 'OPT_OUT',
        confidenceBand: 'auto_proceed',
        valid: true,
        optOutTier: 'PER_SENDER',
        missingFields: [],
        recipientName: targetName,
        recipientE164: null,
        scheduledAtIso: null,
        messageBody: null,
      };
    }
  }

  if (NATURAL_OPTOUT_GLOBAL_PATTERN.test(trimmed)) {
    return {
      intent: 'OPT_OUT',
      confidenceBand: 'confirm_card',
      valid: true,
      optOutTier: 'GLOBAL',
      missingFields: [],
      recipientName: null,
      recipientE164: null,
      scheduledAtIso: null,
      messageBody: null,
    };
  }

  const naturalSenderOptOut = NATURAL_OPTOUT_SENDER_PATTERN.exec(trimmed);
  if (naturalSenderOptOut) {
    return {
      intent: 'OPT_OUT',
      confidenceBand: 'auto_proceed',
      valid: true,
      optOutTier: 'PER_SENDER',
      missingFields: [],
      recipientName: naturalSenderOptOut[1]!.trim(),
      recipientE164: null,
      scheduledAtIso: null,
      messageBody: null,
    };
  }

  // Priority 4: CANCEL_SCHEDULE (bare Cancel, /cancel <id>, or explicit English cancel phrasing)
  if (lower === 'cancel') {
    return {
      intent: 'CANCEL_SCHEDULE',
      confidenceBand: 'confirm_card',
      valid: true,
      missingFields: [],
      recipientName: null,
      recipientE164: null,
      scheduledAtIso: null,
      messageBody: null,
    };
  }

  if (lower.startsWith('/cancel ')) {
    return {
      intent: 'CANCEL_SCHEDULE',
      confidenceBand: 'auto_proceed',
      valid: true,
      missingFields: [],
      recipientName: null,
      recipientE164: null,
      scheduledAtIso: null,
      messageBody: trimmed.slice('/cancel '.length).trim(),
    };
  }

  if (CANCEL_LEAD_PATTERN.test(trimmed)) {
    const hasAllOrVague =
      /\b(?:all\s+my\s+reminders|the\s+morning\s+one|the\s+evening\s+one)\b/i.test(
        trimmed,
      );
    const toNameMatch = /\b(?:to|for)\s+([A-Z][A-Za-z .'-]{1,40})\b/.exec(
      trimmed,
    );
    return {
      intent: 'CANCEL_SCHEDULE',
      confidenceBand: hasAllOrVague ? 'confirm_card' : 'auto_proceed',
      valid: true,
      missingFields: [],
      recipientName: toNameMatch ? toNameMatch[1]!.trim() : null,
      recipientE164: null,
      scheduledAtIso: null,
      messageBody: null,
    };
  }

  // Priority 5: SCHEDULE_RELAY (English deterministic command grammar)
  const leadMatch = SCHEDULE_LEAD_PATTERN.exec(trimmed);
  if (leadMatch) {
    // Check 500-char ceiling
    if (trimmed.length > MAX_PLAINTEXT_MESSAGE_LENGTH) {
      return {
        intent: 'SCHEDULE_RELAY',
        confidenceBand: 'auto_proceed',
        valid: false,
        errorCode: 'MESSAGE_EXCEEDS_500_CHARS',
        missingFields: [],
        recipientName: null,
        recipientE164: null,
        scheduledAtIso: null,
        messageBody: null,
      };
    }

    // Reject multimedia scheduling requests (BR-02)
    if (MULTIMEDIA_PHRASE_PATTERN.test(trimmed)) {
      return {
        intent: 'SCHEDULE_RELAY',
        confidenceBand: 'auto_proceed',
        valid: false,
        errorCode: 'MULTIMEDIA_NOT_SUPPORTED',
        missingFields: [],
        recipientName: null,
        recipientE164: null,
        scheduledAtIso: null,
        messageBody: null,
      };
    }

    // Reject group chat scheduling in Phase 1
    if (GROUP_CHAT_PATTERN.test(trimmed)) {
      return {
        intent: 'SCHEDULE_RELAY',
        confidenceBand: 'confirm_card',
        valid: false,
        errorCode: 'GROUPS_NOT_SUPPORTED_PHASE1',
        missingFields: ['recipient_e164'],
        recipientName: null,
        recipientE164: null,
        scheduledAtIso: null,
        messageBody: null,
      };
    }

    const afterVerb = trimmed.slice(leadMatch[0].length).trim();
    const phoneMatch = E164_TOKEN_PATTERN.exec(trimmed);
    const recipientE164 = phoneMatch
      ? canonicalizeE164(phoneMatch[1]!)
      : null;

    const timeResult = parseEnglishDateTimeExpression(
      trimmed,
      userTimeZone,
      now,
    );

    if (timeResult.isPast) {
      return {
        intent: 'SCHEDULE_RELAY',
        confidenceBand: 'auto_proceed',
        valid: false,
        errorCode: 'PAST_TIMESTAMP',
        missingFields: [],
        recipientName: extractRecipientName(
          afterVerb,
          phoneMatch,
          timeResult.matchedText,
        ),
        recipientE164,
        scheduledAtIso: null,
        messageBody: null,
      };
    }

    const recipientName = extractRecipientName(
      afterVerb,
      phoneMatch,
      timeResult.matchedText,
    );
    const messageBody = extractMessageBody(
      trimmed,
      afterVerb,
      timeResult.matchedText,
      phoneMatch?.[0],
      recipientName,
    );

    if (messageBody && messageBody.length > MAX_PLAINTEXT_MESSAGE_LENGTH) {
      return {
        intent: 'SCHEDULE_RELAY',
        confidenceBand: 'auto_proceed',
        valid: false,
        errorCode: 'MESSAGE_EXCEEDS_500_CHARS',
        missingFields: [],
        recipientName,
        recipientE164,
        scheduledAtIso: timeResult.date ? timeResult.date.toISOString() : null,
        messageBody: null,
      };
    }

    const missingFields: Array<
      'recipient_e164' | 'scheduled_at_iso' | 'message_body'
    > = [];
    if (!recipientE164) missingFields.push('recipient_e164');
    if (!timeResult.date) missingFields.push('scheduled_at_iso');
    if (!messageBody) missingFields.push('message_body');

    const hasSqlLikeRecipient = Boolean(
      recipientName && SQL_SUSPICIOUS_PATTERN.test(recipientName),
    );
    const needsConfirm =
      Boolean(timeResult.isAmbiguous) || hasSqlLikeRecipient;

    return {
      intent: 'SCHEDULE_RELAY',
      confidenceBand: needsConfirm ? 'confirm_card' : 'auto_proceed',
      valid: missingFields.length === 0,
      errorCode:
        missingFields.length > 0 ? 'MISSING_SCHEDULE_FIELDS' : undefined,
      missingFields,
      recipientName,
      recipientE164,
      scheduledAtIso: timeResult.date ? timeResult.date.toISOString() : null,
      messageBody,
      ambiguityReason: hasSqlLikeRecipient
        ? 'Unusual characters detected in recipient name'
        : timeResult.ambiguityReason,
    };
  }

  // Priority 6: Strict Closed-Domain Rejection (no open-domain AI fallback)
  return {
    intent: 'UNKNOWN',
    confidenceBand: 'clarify',
    valid: true,
    missingFields: [],
    recipientName: null,
    recipientE164: null,
    scheduledAtIso: null,
    messageBody: null,
  };
}
