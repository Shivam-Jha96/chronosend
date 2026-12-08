import {
  countActive24hSchedules,
  countDistinctRecipientsForContentHash1h,
} from '@chronosend/database';

export type DbPool = Parameters<typeof countActive24hSchedules>[0];

export interface ValidationResult {
  allowed: boolean;
  reason?: 'NON_TEXT_MEDIA' | 'EMPTY_TEXT' | 'TEXT_TOO_LONG';
  errorMessage?: string;
}

export interface QuotaCheckInput {
  userId: string;
  monthlyScheduledCount: number;
  monthlyQuotaPeriod?: string;
  contentSha256?: string;
  onSpamDetected?: (userId: string) => Promise<void> | void;
}

export interface QuotaCheckResult {
  allowed: boolean;
  reason?:
    | 'DAILY_24H_LIMIT_EXCEEDED'
    | 'MONTHLY_LIMIT_EXCEEDED'
    | 'SPAM_FINGERPRINT_DETECTED';
  errorMessage?: string;
}

const MAX_TEXT_CHARS = 500;
const MAX_ACTIVE_24H_SCHEDULES = 5;
const MAX_MONTHLY_SCHEDULES = 20;
const MAX_DISTINCT_RECIPIENTS_1H = 3;

/**
 * Enforces plain-text only (`messageType === 'text'`) and `1 <= text.length <= 500` UTF-8 chars.
 * Rejects all multimedia, voice notes, documents, stickers, GIFs, vCards, and locations.
 */
export function validatePlainTextAndMedia(
  messageType: string,
  text?: string,
): ValidationResult {
  if (messageType !== 'text') {
    return {
      allowed: false,
      reason: 'NON_TEXT_MEDIA',
      errorMessage:
        'Only plain-text messages are supported. Media, voice notes, documents, stickers, GIFs, vCards, and locations are not permitted.',
    };
  }

  const trimmed = (text ?? '').trim();
  if (trimmed.length < 1) {
    return {
      allowed: false,
      reason: 'EMPTY_TEXT',
      errorMessage: 'Message text cannot be empty.',
    };
  }

  const charCount = Array.from(trimmed).length;
  if (charCount > MAX_TEXT_CHARS) {
    return {
      allowed: false,
      reason: 'TEXT_TOO_LONG',
      errorMessage: `Message exceeds the ${MAX_TEXT_CHARS}-character limit (${charCount} characters).`,
    };
  }

  return { allowed: true };
}

/**
 * Enforces sender quotas (max 5 active 24h schedules, max 20 monthly schedules)
 * and content_sha256 spam fingerprint (> 3 distinct recipients in 1h flags spam & suspends Bot Relay).
 */
export async function checkSenderQuotasAndSpam(
  pool: DbPool,
  input: QuotaCheckInput,
): Promise<QuotaCheckResult> {
  if (input.monthlyScheduledCount >= MAX_MONTHLY_SCHEDULES) {
    return {
      allowed: false,
      reason: 'MONTHLY_LIMIT_EXCEEDED',
      errorMessage: `Monthly schedule limit (${MAX_MONTHLY_SCHEDULES}) reached.`,
    };
  }

  const active24h = await countActive24hSchedules(pool, input.userId);
  if (active24h >= MAX_ACTIVE_24H_SCHEDULES) {
    return {
      allowed: false,
      reason: 'DAILY_24H_LIMIT_EXCEEDED',
      errorMessage: `Active 24-hour schedule limit (${MAX_ACTIVE_24H_SCHEDULES}) reached.`,
    };
  }

  if (input.contentSha256) {
    const distinctRecipients = await countDistinctRecipientsForContentHash1h(
      pool,
      input.userId,
      input.contentSha256,
    );
    if (distinctRecipients > MAX_DISTINCT_RECIPIENTS_1H) {
      await input.onSpamDetected?.(input.userId);
      return {
        allowed: false,
        reason: 'SPAM_FINGERPRINT_DETECTED',
        errorMessage:
          'Identical message sent to too many recipients in 1 hour. Bot Relay has been suspended.',
      };
    }
  }

  return { allowed: true };
}
