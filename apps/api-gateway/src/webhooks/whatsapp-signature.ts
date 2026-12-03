import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Verifies Meta's `X-Hub-Signature-256` HMAC-SHA256 webhook signature using
 * constant-time comparison (`crypto.timingSafeEqual`).
 */
export function verifyMetaSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  appSecret: string,
): boolean {
  if (!signatureHeader || !appSecret) {
    return false;
  }

  const prefix = 'sha256=';
  if (!signatureHeader.startsWith(prefix)) {
    return false;
  }

  const receivedHex = signatureHeader.slice(prefix.length).trim();
  if (receivedHex.length !== 64 || !/^[0-9a-fA-F]+$/.test(receivedHex)) {
    return false;
  }

  const expectedHex = createHmac('sha256', appSecret)
    .update(rawBody)
    .digest('hex');

  const receivedBuf = Buffer.from(receivedHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  if (receivedBuf.length !== expectedBuf.length) {
    return false;
  }

  return timingSafeEqual(receivedBuf, expectedBuf);
}

/**
 * Checks whether a Meta webhook Unix timestamp (in seconds) is within the
 * allowed replay window (`maxAgeSeconds`, default 300s = 5 minutes).
 */
export function isTimestampWithinReplayWindow(
  unixSeconds: number | string,
  nowMs: number = Date.now(),
  maxAgeSeconds = 300,
): boolean {
  const ts = typeof unixSeconds === 'string' ? Number(unixSeconds) : unixSeconds;
  if (!Number.isFinite(ts) || ts <= 0) {
    return false;
  }

  const nowSeconds = Math.floor(nowMs / 1000);
  const delta = nowSeconds - ts;
  // Reject messages older than maxAgeSeconds or > 60s in the future (clock skew)
  return delta <= maxAgeSeconds && delta >= -60;
}
