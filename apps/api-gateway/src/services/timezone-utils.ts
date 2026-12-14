const VALID_TZ_CACHE = new Set<string>(['UTC']);

export function isValidIanaTimeZone(zone: string): boolean {
  const trimmed = zone.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (VALID_TZ_CACHE.has(trimmed)) return true;
  if (trimmed !== 'UTC' && !trimmed.includes('/')) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    if (VALID_TZ_CACHE.size < 256) {
      VALID_TZ_CACHE.add(trimmed);
    }
    return true;
  } catch {
    return false;
  }
}
