import type { SiteProfile, ViewportClass } from './types';

const TAGS = [
  'div', 'span', 'p', 'a', 'ul', 'ol', 'li', 'section', 'article', 'main',
  'header', 'footer', 'nav', 'aside', 'h1', 'h2', 'h3', 'table', 'tr', 'td',
  'form', 'button', 'pre', 'code', 'blockquote',
];

const ROLES = ['main', 'navigation', 'banner', 'contentinfo', 'complementary', 'search', 'tablist'];
const SKIP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'canvas']);

export interface Signature {
  hash: string;
  features: number[];
}

export function hashString(value: string): string {
  let hash = 2_166_136_261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function skeletonSignature(document: Document): Signature {
  const parts: string[] = [];
  const counts = new Map<string, number>();
  let total = 0;

  const visit = (element: Element, depth: number): void => {
    if (total >= 500 || depth > 8) return;
    if (SKIP.has(element.localName)) return;
    total += 1;
    const role = element.getAttribute('role') ?? '';
    const classes = Array.from(element.classList)
      .filter((name) => /^[A-Za-z][\w-]{0,24}$/.test(name))
      .filter((name) => !/^(css|sc|jsx|emotion|svelte)-/.test(name))
      .sort()
      .slice(0, 3);
    parts.push(`${element.localName}|${role}|${classes.join('.')}|${depth}`);
    counts.set(element.localName, (counts.get(element.localName) ?? 0) + 1);
    if (role) counts.set(`@${role}`, (counts.get(`@${role}`) ?? 0) + 1);
    for (const child of Array.from(element.children)) visit(child, depth + 1);
  };

  if (document.body) visit(document.body, 0);
  const features = [
    ...TAGS.map((tag) => counts.get(tag) ?? 0),
    ...ROLES.map((role) => counts.get(`@${role}`) ?? 0),
  ].map((value) => value / Math.max(1, total));
  return { hash: hashString(parts.join('\n')), features };
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function pathPattern(url: string): string {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/').filter(Boolean).map((segment) => {
      if (/^\d+$/.test(segment)) return '*';
      if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(segment)) return '*';
      if (/^\d{4}-\d{2}(-\d{2})?$/.test(segment)) return '*';
      if (segment.length > 48 && /[-_]/.test(segment)) return '*';
      return segment;
    });
    return `/${segments.join('/')}`;
  } catch {
    return url;
  }
}

export function viewportClass(): ViewportClass {
  return window.innerWidth < 900 ? 'narrow' : 'wide';
}

export interface ProfileQuery {
  origin: string;
  path: string;
  hash: string;
  features: number[];
  viewport: ViewportClass;
}

export interface ProfileMatchResult {
  exact: SiteProfile | null;
  fallbacks: SiteProfile[];
}

export function parentPathPattern(path: string): string {
  const segments = path.split('/').filter(Boolean);
  if (segments.length === 0) return '/';
  if (segments.length === 1) return '/*';
  return `/${[...segments.slice(0, -1), '*'].join('/')}`;
}

export function matchProfiles(profiles: SiteProfile[], query: ProfileQuery): ProfileMatchResult {
  const sameScope = profiles.filter(
    (profile) => profile.origin === query.origin && profile.viewportClass === query.viewport,
  );
  // Tier 1: same pathPattern (exact hash first, then cosine >= 0.82).
  const samePath = sameScope.filter((profile) => profile.pathPattern === query.path);
  const exactHashSamePath = samePath.find((profile) => profile.skeletonHash === query.hash);
  if (exactHashSamePath) return { exact: exactHashSamePath, fallbacks: [] };

  let bestSamePath: SiteProfile | undefined;
  let bestSamePathScore = 0;
  for (const candidate of samePath) {
    const value = cosine(candidate.features, query.features);
    if (value > bestSamePathScore) {
      bestSamePathScore = value;
      bestSamePath = candidate;
    }
  }
  if (bestSamePath && bestSamePathScore >= 0.82) {
    return { exact: bestSamePath, fallbacks: [] };
  }

  // Fallback tiers (verified by DOM rule resolution rate on the caller side):
  // Tier 2: identical DOM skeleton hash on another path in the same origin & viewport.
  // Tier 3: sibling path under the same parent directory with high structural similarity (>= 0.92) and rules.
  const fallbacks: SiteProfile[] = [];
  const seen = new Set<string>();
  for (const candidate of sameScope) {
    if (candidate.skeletonHash === query.hash && !seen.has(candidate.id)) {
      fallbacks.push(candidate);
      seen.add(candidate.id);
      if (fallbacks.length >= 3) return { exact: null, fallbacks };
    }
  }

  const queryParent = parentPathPattern(query.path);
  const scoredSiblings = sameScope
    .filter((candidate) =>
      !seen.has(candidate.id) &&
      candidate.regions.length > 0 &&
      parentPathPattern(candidate.pathPattern) === queryParent,
    )
    .map((candidate) => ({ candidate, score: cosine(candidate.features, query.features) }))
    .filter((entry) => entry.score >= 0.92)
    .sort((a, b) => b.score - a.score);

  for (const { candidate } of scoredSiblings) {
    fallbacks.push(candidate);
    if (fallbacks.length >= 3) break;
  }

  return { exact: null, fallbacks };
}

export function bestProfile(profiles: SiteProfile[], query: ProfileQuery): SiteProfile | undefined {
  return matchProfiles(profiles, query).exact ?? undefined;
}
