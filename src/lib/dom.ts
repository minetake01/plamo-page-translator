import type { RegionAction, RegionInfo, RegionRule } from './types';

/**
 * Elements that are never translated and never descended into. An inline one is kept
 * in place as a protected slot; a block one ends the surrounding inline run.
 */
const PROTECTED_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'title',
  'textarea', 'select', 'option', 'optgroup', 'canvas', 'svg', 'math', 'iframe',
  'object', 'embed', 'video', 'audio', 'input', 'button',
  'code', 'pre', 'kbd', 'samp', 'var', 'ruby', 'rt', 'rp',
]);

const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'body', 'caption', 'dd', 'div',
  'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2',
  'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
  'section', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
]);

const EXCLUDED_SELECTOR = [
  '[data-plamo-own]',
  '[translate="no"]',
  '.notranslate',
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
].join(',');

const STRUCTURAL_SKIP_SELECTOR = [
  'nav', 'aside',
  '[role="navigation"]', '[role="contentinfo"]', '[role="complementary"]',
  '[role="banner"]', '[role="search"]', '[role="tablist"]', '[role="tab"]',
  '[role="menu"]', '[role="menubar"]', '[role="toolbar"]',
  'time', '[datetime]',
  '[aria-hidden="true"]',
].join(',');

const STRUCTURAL_TRANSLATE_SELECTOR = 'main, article, [role="main"], [itemprop="articleBody"]';

/** Class-name tokens that mark chrome rather than content. */
const UI_TOKENS = new Set([
  'filename', 'file-name', 'filepath', 'file-path', 'path', 'byline', 'author',
  'date', 'timestamp', 'breadcrumb', 'breadcrumbs', 'pagination', 'pager',
  'toc', 'table-of-contents', 'cookie', 'consent', 'advert', 'ad', 'ads',
  'sponsor', 'sponsored', 'promo', 'related', 'recommended', 'recommend',
  'sidebar', 'share', 'sharing', 'social', 'toolbar', 'tabs', 'tablist',
  'menu', 'nav', 'navigation',
]);

export function pageOptOut(document: Document): boolean {
  if (document.documentElement.translate === false) return true;
  const meta = document.querySelector('meta[name="google" i]');
  if (!meta) return false;
  const value = (meta.getAttribute('content') ?? meta.getAttribute('value') ?? '').trim().toLowerCase();
  return value === 'notranslate';
}

function getComputedStyleSafe(element: Element): CSSStyleDeclaration | null {
  try {
    return element.ownerDocument.defaultView?.getComputedStyle(element) ?? null;
  } catch {
    return null;
  }
}

export function isBlockElement(element: Element): boolean {
  if (BLOCK_TAGS.has(element.localName)) return true;
  const style = getComputedStyleSafe(element);
  if (!style) return false;
  return /^(block|list-item|table-cell|table-caption|flow-root|flex|grid)$/.test(style.display);
}

/** An element whose subtree must not be translated. */
export function isExcludedElement(element: Element): boolean {
  if (PROTECTED_TAGS.has(element.localName)) return true;
  if (element.closest(EXCLUDED_SELECTOR)) return true;
  if ((element as HTMLElement).translate === false) return true;
  if (element.hasAttribute('hidden')) return true;
  const style = getComputedStyleSafe(element);
  if (style && (style.display === 'none' || style.visibility === 'hidden')) return true;
  return false;
}

const TOKEN_SPLIT = /[\s_-]+/;

function classTokens(element: Element): string[] {
  const tokens = new Set<string>();
  for (const name of Array.from(element.classList)) {
    const lower = name.toLowerCase();
    tokens.add(lower);
    for (const part of lower.split(TOKEN_SPLIT)) {
      if (part) tokens.add(part);
    }
  }
  return Array.from(tokens);
}

function isStructuralSkip(element: Element): boolean {
  if (element.localName === 'header' || element.localName === 'footer') {
    return !element.closest('article, main, [role="main"]');
  }
  if (element.matches(STRUCTURAL_SKIP_SELECTOR)) return true;
  if (element.hasAttribute('hidden')) return true;
  return classTokens(element).some((token) => UI_TOKENS.has(token));
}

function isStructuralTranslate(element: Element): boolean {
  return element.matches(STRUCTURAL_TRANSLATE_SELECTOR);
}

export interface RuleIndex {
  rules: Map<Element, RegionRule>;
  /** Elements that were explicitly asked to be translated. */
  forced: Set<Element>;
  /** Ancestors of forced elements; a skip region still has to be entered to reach them. */
  forcedPaths: Set<Element>;
}

/**
 * Indexes the profile rules by element. The nearest ancestor with a rule decides, so a
 * manual `skip` inside a heuristic `translate` region still wins.
 */
export function buildRuleIndex(document: Document, rules: RegionRule[]): RuleIndex {
  const priority = { heuristic: 0, gemini: 1, manual: 2 } as const;
  const index: RuleIndex = { rules: new Map(), forced: new Set(), forcedPaths: new Set() };
  const ordered = [...rules].sort(
    (a, b) => (priority[a.source] ?? 0) - (priority[b.source] ?? 0),
  );
  for (const rule of ordered) {
    let elements: Element[];
    try {
      elements = Array.from(document.querySelectorAll(rule.selector));
    } catch {
      continue;
    }
    for (const element of elements) {
      index.rules.set(element, rule);
      if (rule.action !== 'translate') continue;
      index.forced.add(element);
      for (let current = element.parentElement; current; current = current.parentElement) {
        index.forcedPaths.add(current);
      }
    }
  }
  return index;
}

/**
 * Resolves the action for an element: the nearest profile rule wins, then structural
 * skip, then structural translate, then `descend`.
 */
export function effectiveAction(element: Element, index: RuleIndex): RegionAction {
  for (let current: Element | null = element; current; current = current.parentElement) {
    const rule = index.rules.get(current);
    if (rule) return rule.action;
  }
  for (let current: Element | null = element; current; current = current.parentElement) {
    if (isStructuralSkip(current)) return 'skip';
  }
  for (let current: Element | null = element; current; current = current.parentElement) {
    if (isStructuralTranslate(current)) return 'translate';
  }
  return 'descend';
}

export function blockText(element: Element): string {
  return (element.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/** A contiguous run of inline content that is translated as one request. */
export interface TextUnit {
  parent: Element;
  nodes: Node[];
  text: string;
}

const MAX_UNIT_CHARS = 900;
const MAX_UNIT_SLOTS = 20;
const SENTENCE_END = /[.!?。！？]/;

function normalizedText(node: Node): string {
  return (node.textContent ?? '').replace(/\s+/g, ' ');
}

function measure(node: Node): { chars: number; slots: number } {
  if (node.nodeType === Node.TEXT_NODE) {
    return { chars: Math.ceil(normalizedText(node).length * 1.15), slots: 0 };
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return { chars: 0, slots: 0 };
  let chars = 4;
  let slots = 1;
  for (const child of Array.from(node.childNodes)) {
    const inner = measure(child);
    chars += inner.chars;
    slots += inner.slots;
  }
  return { chars, slots };
}

function sentenceCut(text: string, max: number): number {
  let cut = 0;
  for (let i = 12; i < Math.min(text.length, max); i += 1) {
    if (SENTENCE_END.test(text[i] ?? '') && (text[i + 1] ?? ' ') === ' ') cut = i + 1;
  }
  if (cut > 0) return cut;
  const space = text.lastIndexOf(' ', max);
  return space > 12 ? space : max;
}

function splitLongTextNode(node: Text, max: number): Text[] {
  const pieces: Text[] = [];
  let current = node;
  while (current.data.length > max) {
    const cut = sentenceCut(current.data, max);
    const rest = current.splitText(cut);
    pieces.push(current);
    current = rest;
  }
  pieces.push(current);
  return pieces;
}

/** Text the model is allowed to change; protected slots and skipped subtrees are left out. */
function translatableText(node: Node, index: RuleIndex): string {
  if (node.nodeType === Node.TEXT_NODE) return (node as Text).data.replace(/\s+/g, ' ');
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const element = node as Element;
  if (isExcludedElement(element)) return '';
  if (effectiveAction(element, index) === 'skip' && !index.forcedPaths.has(element)) return '';
  return Array.from(element.childNodes).map((child) => translatableText(child, index)).join('');
}

function pushUnits(parent: Element, nodes: Node[], units: TextUnit[], index: RuleIndex): void {
  const expanded: Node[] = [];
  for (const node of nodes) {
    if (node.nodeType === Node.TEXT_NODE && (node as Text).data.length > MAX_UNIT_CHARS) {
      expanded.push(...splitLongTextNode(node as Text, MAX_UNIT_CHARS));
    } else {
      expanded.push(node);
    }
  }

  let current: Node[] = [];
  let chars = 0;
  let slots = 0;
  const flush = (): void => {
    if (current.length > 0) {
      const text = current.map((node) => translatableText(node, index)).join('').replace(/\s+/g, ' ').trim();
      if (text !== '') units.push({ parent, nodes: current, text });
    }
    current = [];
    chars = 0;
    slots = 0;
  };
  for (const node of expanded) {
    const size = measure(node);
    if (size.chars === 0) {
      current.push(node);
      continue;
    }
    if (chars > 0 && (chars + size.chars > MAX_UNIT_CHARS || slots + size.slots > MAX_UNIT_SLOTS)) flush();
    current.push(node);
    chars += size.chars;
    slots += size.slots;
  }
  flush();
}

export interface UnitScanOptions {
  /** Nodes this extension inserted; runs stop at them so translated text is never re-sent. */
  isOwn?: (node: Node) => boolean;
}

function visit(element: Element, index: RuleIndex, units: TextUnit[], isOwn: (node: Node) => boolean): void {
  if (isExcludedElement(element)) return;
  const skipSelf = effectiveAction(element, index) === 'skip';
  if (skipSelf && !index.forced.has(element) && !index.forcedPaths.has(element)) return;
  let run: Node[] = [];
  const flush = (): void => {
    if (run.length > 0) pushUnits(element, run, units, index);
    run = [];
  };
  for (const child of Array.from(element.childNodes)) {
    if (isOwn(child)) {
      flush();
      continue;
    }
    if (child.nodeType === Node.TEXT_NODE) {
      if (!skipSelf) run.push(child);
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const childElement = child as Element;
    if (isBlockElement(childElement)) {
      flush();
      visit(childElement, index, units, isOwn);
      continue;
    }
    // Inline elements stay in the run; excluded ones become protected slots during
    // serialization, so the surrounding sentence keeps its context.
    if (skipSelf && !index.forced.has(childElement) && !index.forcedPaths.has(childElement)) continue;
    run.push(childElement);
  }
  flush();
}

export function findTranslatableUnits(
  document: Document,
  rules: RegionRule[] = [],
  options: UnitScanOptions = {},
): TextUnit[] {
  const units: TextUnit[] = [];
  if (!document.body) return units;
  const isOwn = options.isOwn ?? (() => false);
  visit(document.body, buildRuleIndex(document, rules), units, isOwn);
  return units;
}

/**
 * The readable content root, used for the language sample. Candidates inside chrome are
 * ignored, and a candidate has to carry most of the page text to be preferred.
 */
export function pageScope(document: Document): Element {
  const body = document.body;
  if (!body) return document.documentElement;
  const bodyLength = blockText(body).length;
  if (bodyLength === 0) return body;
  let best: Element | null = null;
  let bestScore = 0;
  for (const element of Array.from(document.querySelectorAll(STRUCTURAL_TRANSLATE_SELECTOR))) {
    if (element.closest('nav, aside, header, footer, [role="navigation"], [role="banner"], [role="complementary"], [role="contentinfo"]')) continue;
    const text = blockText(element);
    if (text.length < 40) continue;
    const linkText = Array.from(element.querySelectorAll('a')).reduce((total, link) => total + (link.textContent ?? '').length, 0);
    const linkDensity = Math.min(1, linkText / Math.max(1, text.length));
    const score = text.length * (1 - linkDensity);
    if (score > bestScore) {
      bestScore = score;
      best = element;
    }
  }
  if (!best) return body;
  return blockText(best).length >= bodyLength * 0.4 ? best : body;
}

const SELECTOR_CLASS = /^[A-Za-z][\w-]{0,24}$/;
const SELECTOR_UNSTABLE_CLASS = /^(css|sc|jsx|emotion|svelte|styled)-/;
const SELECTOR_ID = /^[A-Za-z][\w-]{0,48}$/;

function selectorPart(element: Element): string {
  const classes = Array.from(element.classList)
    .filter((name) => SELECTOR_CLASS.test(name))
    .filter((name) => !SELECTOR_UNSTABLE_CLASS.test(name))
    .slice(0, 2);
  const parent: Element | null = element.parentElement;
  const sameTag = parent
    ? Array.from(parent.children).filter((child: Element) => child.localName === element.localName).indexOf(element) + 1
    : 1;
  return `${element.localName}${classes.map((name) => `.${name}`).join('')}:nth-of-type(${sameTag})`;
}

function matchesExactlyOne(document: Document, selector: string): boolean {
  try {
    return document.querySelectorAll(selector).length === 1;
  } catch {
    return false;
  }
}

/**
 * The shortest selector that matches exactly one element, so a saved rule cannot land on
 * a different element on the next page. Falls back to the full path when nothing is unique.
 */
export function stableSelector(element: Element): string {
  const id = element.getAttribute('id');
  if (id && SELECTOR_ID.test(id)) return `#${id}`;
  const document = element.ownerDocument;
  const parts: string[] = [];
  let current: Element | null = element;
  while (current && current !== document.body && current !== document.documentElement) {
    const currentId = current.getAttribute('id');
    if (currentId && SELECTOR_ID.test(currentId)) {
      parts.unshift(`#${currentId}`);
      return parts.join(' > ');
    }
    parts.unshift(selectorPart(current));
    const selector = parts.join(' > ');
    if (matchesExactlyOne(document, selector)) return selector;
    current = current.parentElement;
  }
  return parts.join(' > ');
}

export function contextFor(element: Element): string {
  const document = element.ownerDocument;
  const section = element.closest('section, article, main');
  const nearestHeading = section?.querySelector('h1, h2, h3')?.textContent ?? '';
  const previous = element.previousElementSibling?.textContent ?? '';
  const next = element.nextElementSibling?.textContent ?? '';
  const text = blockText(element);
  const parts = [
    document.title,
    document.querySelector('meta[name="description"]')?.getAttribute('content') ?? '',
    document.querySelector('h1')?.textContent ?? '',
    nearestHeading,
  ];
  if (text.length < 80) {
    parts.push(previous.slice(0, 120), next.slice(0, 120));
  }
  return parts
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' / ')
    .slice(0, 300);
}

function densityStats(element: Element): { box: [number, number, number, number]; linkDensity: number; codeDensity: number } {
  let rect: DOMRect | undefined;
  try {
    rect = element.getBoundingClientRect();
  } catch {
    rect = undefined;
  }
  const text = blockText(element);
  const linkText = Array.from(element.querySelectorAll('a')).reduce((total, link) => total + (link.textContent ?? '').length, 0);
  const codeText = Array.from(element.querySelectorAll('code, pre, kbd, samp, var')).reduce((total, code) => total + (code.textContent ?? '').length, 0);
  const total = Math.max(1, text.length);
  return {
    box: rect ? [rect.left, rect.top, rect.width, rect.height] : [0, 0, 0, 0],
    linkDensity: linkText / total,
    codeDensity: codeText / total,
  };
}

/**
 * Regions worth a judgement call: the boundaries where the inherited action changes, or
 * where a structural decision such as "this is navigation" is about to be applied.
 */
export function collectRegions(document: Document, index: RuleIndex, limit = 30): RegionInfo[] {
  const regions: RegionInfo[] = [];
  if (!document.body) return regions;
  const visit = (element: Element, inherited: RegionAction): void => {
    if (regions.length >= limit) return;
    if (isExcludedElement(element)) return;
    const action = effectiveAction(element, index);
    if (action === 'skip') return;
    const boundary = action !== inherited;
    if (boundary) {
      const stats = densityStats(element);
      regions.push({
        id: `r${regions.length}`,
        selector: stableSelector(element),
        tag: element.localName,
        role: element.getAttribute('role') ?? undefined,
        level: 0,
        box: stats.box,
        text: blockText(element).slice(0, 80),
        linkDensity: stats.linkDensity,
        codeDensity: stats.codeDensity,
        action,
        confidence: index.rules.has(element) ? 0.9 : 0.6,
        mixed: stats.linkDensity > 0.2 && stats.linkDensity < 0.6,
      });
    }
    const nextInherited = action === 'descend' ? inherited : action;
    for (const child of Array.from(element.children)) {
      if (isBlockElement(child)) visit(child, nextInherited);
    }
  };
  for (const child of Array.from(document.body.children)) {
    if (isBlockElement(child)) visit(child, 'descend');
  }
  return regions;
}

export function needsDecision(region: RegionInfo): boolean {
  return region.confidence < 0.85 || region.mixed || region.action === 'descend';
}
