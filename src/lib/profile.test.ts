import { describe, expect, it } from 'vitest';
import { matchProfiles, parentPathPattern } from './profile';
import type { SiteProfile } from './types';

function makeProfile(overrides: Partial<SiteProfile> = {}): SiteProfile {
  return {
    id: 'p1',
    origin: 'https://example.com',
    pathPattern: '/article.html',
    viewportClass: 'wide',
    skeletonHash: 'hash-a',
    features: [0.5, 0.2, 0.1],
    regions: [
      { target: { kind: 'selector', selector: 'main' }, action: 'translate', source: 'gemini', confidence: 0.9, scope: 'profile' },
    ],
    createdAt: 1,
    updatedAt: 1,
    hits: 0,
    ...overrides,
  };
}

describe('parentPathPattern', () => {
  it('replaces the final segment with a wildcard', () => {
    expect(parentPathPattern('/')).toBe('/');
    expect(parentPathPattern('/article.html')).toBe('/*');
    expect(parentPathPattern('/wiki/Rust')).toBe('/wiki/*');
    expect(parentPathPattern('/docs/api/v2')).toBe('/docs/api/*');
  });
});

describe('matchProfiles', () => {
  it('returns Tier 1 exact match on same path without fallbacks', () => {
    const p = makeProfile();
    const result = matchProfiles([p], {
      origin: 'https://example.com',
      path: '/article.html',
      hash: 'hash-a',
      features: [0.5, 0.2, 0.1],
      viewport: 'wide',
    });
    expect(result.exact).toBe(p);
    expect(result.fallbacks).toEqual([]);
  });

  it('returns Tier 2 fallback when skeletonHash matches on another path', () => {
    const p = makeProfile({ id: 'p-article', pathPattern: '/article.html', skeletonHash: 'same-hash' });
    const result = matchProfiles([p], {
      origin: 'https://example.com',
      path: '/article2.html',
      hash: 'same-hash',
      features: [0.1, 0.9, 0.0],
      viewport: 'wide',
    });
    expect(result.exact).toBeNull();
    expect(result.fallbacks).toEqual([p]);
  });

  it('returns Tier 3 fallback for sibling paths with high cosine similarity and rules', () => {
    const p = makeProfile({ id: 'p-wiki', pathPattern: '/wiki/Alpha', skeletonHash: 'h1', features: [0.8, 0.6, 0.0] });
    const result = matchProfiles([p], {
      origin: 'https://example.com',
      path: '/wiki/Beta',
      hash: 'h2',
      features: [0.81, 0.59, 0.0],
      viewport: 'wide',
    });
    expect(result.exact).toBeNull();
    expect(result.fallbacks).toEqual([p]);
  });

  it('rejects Tier 3 candidates without rules, from different directories, or with low cosine', () => {
    const emptyRules = makeProfile({ id: 'empty', pathPattern: '/wiki/Empty', regions: [] });
    const otherDir = makeProfile({ id: 'other', pathPattern: '/blog/Post' });
    const lowCosine = makeProfile({ id: 'low', pathPattern: '/wiki/Low', features: [0.1, 0.1, 0.9] });

    const result = matchProfiles([emptyRules, otherDir, lowCosine], {
      origin: 'https://example.com',
      path: '/wiki/Target',
      hash: 'different',
      features: [0.8, 0.6, 0.0],
      viewport: 'wide',
    });
    expect(result).toEqual({ exact: null, fallbacks: [] });
  });
});
