import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, mergeSettings, shouldAutoTranslate, sitePolicyFor } from './settings';
import type { Settings } from './types';

const settingsWith = (overrides: Partial<Settings>): Settings =>
  mergeSettings({ ...DEFAULT_SETTINGS, ...overrides });

describe('mergeSettings', () => {
  it('keeps only valid per-site policies', () => {
    const merged = mergeSettings({
      sitePolicies: {
        'https://a.example': 'always',
        'https://b.example': 'never',
        'https://c.example': 'sometimes',
        'https://d.example': 1,
      },
    });
    expect(merged.sitePolicies).toEqual({
      'https://a.example': 'always',
      'https://b.example': 'never',
    });
  });

  it('ignores a malformed site policy store', () => {
    expect(mergeSettings({ sitePolicies: ['https://a.example'] }).sitePolicies).toEqual({});
    expect(mergeSettings({ sitePolicies: null }).sitePolicies).toEqual({});
  });
});

describe('concurrency setting', () => {
  it('keeps values up to 16 and clamps larger ones', () => {
    expect(mergeSettings({ concurrency: 16 }).concurrency).toBe(16);
    expect(mergeSettings({ concurrency: 20 }).concurrency).toBe(16);
    expect(mergeSettings({ concurrency: 0 }).concurrency).toBe(1);
    expect(mergeSettings({ concurrency: undefined }).concurrency).toBe(2);
  });
});

describe('shouldAutoTranslate', () => {
  const origin = 'https://example.com';

  it('follows the global setting without a site policy', () => {
    expect(shouldAutoTranslate(settingsWith({ autoTranslate: true }), origin)).toBe(true);
    expect(shouldAutoTranslate(settingsWith({ autoTranslate: false }), origin)).toBe(false);
  });

  it('translates a site marked always even when the global setting is off', () => {
    expect(shouldAutoTranslate(
      settingsWith({ autoTranslate: false, sitePolicies: { [origin]: 'always' } }),
      origin,
    )).toBe(true);
  });

  it('does not translate a site marked never even when the global setting is on', () => {
    expect(shouldAutoTranslate(
      settingsWith({ autoTranslate: true, sitePolicies: { [origin]: 'never' } }),
      origin,
    )).toBe(false);
  });

  it('keeps policies scoped to their origin', () => {
    const settings = settingsWith({ autoTranslate: true, sitePolicies: { [origin]: 'never' } });
    expect(sitePolicyFor(settings, 'https://other.example')).toBeUndefined();
    expect(shouldAutoTranslate(settings, 'https://other.example')).toBe(true);
  });
});
