import {
  countActive24hSchedules,
  countDistinctRecipientsForContentHash1h,
  getUserSubscriptionTier,
  type SubscriptionTier,
} from '@chronosend/database';

export type DbPool = Parameters<typeof countActive24hSchedules>[0];

export interface TierQuotaLimit {
  maxActive24h: number;
  maxMonthly: number;
  maxDistinctRecipients1h: number;
}

export const TIER_QUOTA_LIMITS: Record<SubscriptionTier, TierQuotaLimit> = {
  FREE: {
    maxActive24h: 5,
    maxMonthly: 20,
    maxDistinctRecipients1h: 3,
  },
  PRO: {
    maxActive24h: 100,
    maxMonthly: 1500,
    maxDistinctRecipients1h: 50,
  },
  BUSINESS: {
    maxActive24h: 1000,
    maxMonthly: 25000,
    maxDistinctRecipients1h: 500,
  },
};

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
  tier?: SubscriptionTier;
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

async function resolveUserTier(
  pool: DbPool,
  userId: string,
  explicitTier?: SubscriptionTier,
): Promise<SubscriptionTier> {
  if (explicitTier) return explicitTier;
  try {
    if (typeof getUserSubscriptionTier === 'function') {
      const tier = await getUserSubscriptionTier(pool, userId);
      if (tier === 'PRO' || tier === 'BUSINESS' || tier === 'FREE') {
        return tier;
      }
    }
  } catch {
    // Gracefully fall back to FREE when subscription table/mock is absent
  }
  return 'FREE';
}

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
  const tier = await resolveUserTier(pool, input.userId, input.tier);
  const limits = TIER_QUOTA_LIMITS[tier];

  if (input.monthlyScheduledCount >= limits.maxMonthly) {
    return {
      allowed: false,
      reason: 'MONTHLY_LIMIT_EXCEEDED',
      errorMessage: `Monthly schedule limit (${limits.maxMonthly}) reached for ${tier} tier.`,
    };
  }

  const active24h = await countActive24hSchedules(pool, input.userId);
  if (active24h >= limits.maxActive24h) {
    return {
      allowed: false,
      reason: 'DAILY_24H_LIMIT_EXCEEDED',
      errorMessage: `Active 24-hour schedule limit (${limits.maxActive24h}) reached for ${tier} tier.`,
    };
  }

  if (input.contentSha256) {
    const distinctRecipients = await countDistinctRecipientsForContentHash1h(
      pool,
      input.userId,
      input.contentSha256,
    );
    if (distinctRecipients > limits.maxDistinctRecipients1h) {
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
