import crypto from 'node:crypto';

/**
 * High-entropy E.164 Phone Blind Indexing & Content Fingerprinting (EPIC-13 / FR-SEC-02).
 *
 * Security Invariant (BR-05):
 * - Phone blind indexes MUST be full 64-character lowercase hex HMAC-SHA256 digests
 *   (truncated 32-hex digests are permanently retired in v4.4).
 * - Human names MUST NEVER be blind-indexed (zero name hashes in DB).
 */

const E164_STRICT_REGEX = /^\+[1-9]\d{6,14}$/;
const MIN_PEPPER_LENGTH = 32;

/**
 * Canonicalizes and strictly validates an E.164 international phone number.
 * Strips surrounding whitespace, spaces, hyphens, and parentheses before validating.
 */
export function canonicalizeE164(input: string): string {
  if (typeof input !== 'string') {
    throw new Error('E.164 phone number must be a string');
  }
  const normalized = input.trim().replace(/[\s\-()]/g, '');
  if (!E164_STRICT_REGEX.test(normalized)) {
    throw new Error('Invalid E.164 phone number format (expected +<country><subscriber>, 7-15 digits)');
  }
  return normalized;
}

/**
 * Computes a deterministic full 64-hex lowercase HMAC-SHA256 blind index for an E.164 phone number.
 */
export function computePhoneBlindIndex(e164: string, pepper: string): string {
  if (typeof pepper !== 'string' || pepper.length < MIN_PEPPER_LENGTH) {
    throw new Error(`PHONE_PEPPER must be at least ${MIN_PEPPER_LENGTH} characters long`);
  }
  const canonical = canonicalizeE164(e164);
  return crypto.createHmac('sha256', pepper).update(canonical, 'utf8').digest('hex');
}

/**
 * Computes a SHA-256 hex digest of plaintext message content for Tier-2 (90-day)
 * spam/abuse fingerprinting (`scheduled_messages.content_sha256`).
 */
export function computeContentSha256(plaintext: string): string {
  return crypto.createHash('sha256').update(plaintext, 'utf8').digest('hex');
}
