/**
 * Proactive memory hygiene utilities for Model C v4.4 HYBRID (EPIC-13 / EP13-T1).
 * Ensures plaintext buffers and single-use DEKs are overwritten with 0x00
 * immediately after cryptographic operations complete.
 */

/**
 * Overwrites every byte of a Buffer or Uint8Array with 0x00 in place.
 * Safely no-ops on null or undefined inputs.
 */
export function zeroizeBuffer(buf: Buffer | Uint8Array | null | undefined): void {
  if (!buf || buf.byteLength === 0) return;
  buf.fill(0);
}

/**
 * Executes an async or sync callback with a sensitive Buffer and guarantees
 * the buffer is zeroized in a `finally` block regardless of success or error.
 */
export async function withZeroizedBuffer<T>(
  buf: Buffer,
  fn: (sensitive: Buffer) => T | Promise<T>
): Promise<T> {
  try {
    return await fn(buf);
  } finally {
    zeroizeBuffer(buf);
  }
}
