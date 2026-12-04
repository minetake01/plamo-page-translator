export const MIN_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 16;
export const DEFAULT_CONCURRENCY = 2;

/**
 * Normalizes a user- or storage-supplied concurrency to a usable worker count.
 * Unusable values fall back to the default; everything else is floored and clamped.
 */
export function clampConcurrency(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_CONCURRENCY;
  return Math.max(MIN_CONCURRENCY, Math.min(MAX_CONCURRENCY, Math.floor(numeric)));
}
