import { describe, expect, it } from 'vitest';
import { clampConcurrency, DEFAULT_CONCURRENCY, MAX_CONCURRENCY } from './concurrency';

describe('clampConcurrency', () => {
  it('allows values up to the 16-worker maximum', () => {
    expect(clampConcurrency(1)).toBe(1);
    expect(clampConcurrency(8)).toBe(8);
    expect(clampConcurrency(16)).toBe(16);
    expect(MAX_CONCURRENCY).toBe(16);
  });

  it('clamps values outside the supported range', () => {
    expect(clampConcurrency(0)).toBe(1);
    expect(clampConcurrency(-3)).toBe(1);
    expect(clampConcurrency(17)).toBe(16);
    expect(clampConcurrency(1_000)).toBe(16);
  });

  it('falls back to the default for unusable values', () => {
    expect(clampConcurrency(Number.NaN)).toBe(DEFAULT_CONCURRENCY);
    expect(clampConcurrency(undefined)).toBe(DEFAULT_CONCURRENCY);
    expect(clampConcurrency('many')).toBe(DEFAULT_CONCURRENCY);
  });

  it('floors fractional values', () => {
    expect(clampConcurrency(3.9)).toBe(3);
    expect(clampConcurrency(15.99)).toBe(15);
  });
});
