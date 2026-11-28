import type { Box, RegionAction, RegionInfo, RegionRule, RegionTarget } from './types';

/**
 * Elements that are never translated and never descended into. An inline one is kept
 * in place as a protected slot; a block one ends the surrounding inline run.
 */
const PROTECTED_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'title',
  'textarea', 'select', 'option', 'optgroup', 'canvas', 'svg', 'math', 'iframe',
  'object', 'embed', 'video', 'audio', 'input',
  'code', 'pre', 'kbd', 'samp', 'var', 'ruby', 'rt', 'rp',
]);

const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'body', 'button', 'caption', 'dd', 'div',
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

const LAYOUT_SKIP_SELECTOR = [
  'nav', 'aside',
  '[role="navigation"]', '[role="contentinfo"]', '[role="complementary"]',
  '[role="banner"]', '[role="search"]', '[role="tablist"]',
  '[role="menu"]', '[role="menubar"]', '[role="toolbar"]',
].join(',');

const STRUCTURAL_SKIP_SELECTOR = [
  LAYOUT_SKIP_SELECTOR,
  '[role="tab"]',
  'time', '[datetime]',
  '[aria-hidden="true"]',
].join(',');

const STRUCTURAL_TRANSLATE_SELECTOR = 'main, article, [role="main"], [itemprop="articleBody"]';

/** Class/ID tokens that mark page-level layout chrome. */
const LAYOUT_UI_TOKENS = new Set([
  'breadcrumb', 'breadcrumbs', 'pagination', 'paginate', 'pager',
  'toc', 'table-of-contents', 'cookie', 'consent', 'advert', 'ad', 'ads',
  'sponsor', 'sponsored', 'promo', 'related', 'recommended', 'recommend',
  'sidebar', 'share', 'sharing', 'social', 'toolbar', 'tablist',
  'menu', 'nav', 'navigation',
]);

/** Class/ID tokens that mark chrome or inline UI metadata rather than content. */
const UI_TOKENS = new Set([
  ...LAYOUT_UI_TOKENS,
  'filename', 'file-name', 'filepath', 'file-path', 'path', 'byline', 'author',
  'date', 'timestamp',
]);

export function pageOptOut(document: Document): boolean {
  if (document.documentElement.translate === false) return true;
  const meta = document.querySelector('meta[name="google" i]');
  if (!meta) return false;
  const value = (meta.getAttribute('content') ?? meta.getAttribute('value') ?? '').trim().toLowerCase();
  return value === 'notranslate';
}

let scanDepth = 0;
let styleCache: WeakMap<Element, CSSStyleDeclaration | null> | null = null;
let excludedAncestorCache: WeakMap<Element, boolean> | null = null;
let excludedCache: WeakMap<Element, boolean> | null = null;

function withScanCache<T>(fn: () => T): T {
  const isOutermost = scanDepth === 0;
  scanDepth += 1;
  if (isOutermost) {
    styleCache = new WeakMap();
    excludedAncestorCache = new WeakMap();
    excludedCache = new WeakMap();
    resetReadableLengths();
  }
  try {
    return fn();
  } finally {
    scanDepth -= 1;
    if (scanDepth === 0) {
      styleCache = null;
      excludedAncestorCache = null;
      excludedCache = null;
    }
  }
}

function getComputedStyleSafe(element: Element): CSSStyleDeclaration | null {
  if (styleCache) {
    const cached = styleCache.get(element);
    if (cached !== undefined) return cached;
  }
  let style: CSSStyleDeclaration | null = null;
  try {
    style = element.ownerDocument.defaultView?.getComputedStyle(element) ?? null;
  } catch {
    style = null;
  }
  styleCache?.set(element, style);
  return style;
}

const BLOCK_DISPLAY = /^(block|list-item|table|table-row-group|table-header-group|table-footer-group|table-row|table-cell|table-caption|flow-root|flex|grid)$/;

export function isBlockElement(element: Element): boolean {
  if (BLOCK_TAGS.has(element.localName)) return true;
  const style = getComputedStyleSafe(element);
  if (!style) return false;
  return BLOCK_DISPLAY.test(style.display);
}

function hasExcludedSelectorAncestor(element: Element): boolean {
  if (!excludedAncestorCache) return Boolean(element.closest(EXCLUDED_SELECTOR));
  const cached = excludedAncestorCache.get(element);
  if (cached !== undefined) return cached;
  const matched = element.matches(EXCLUDED_SELECTOR)
    || (element.parentElement ? hasExcludedSelectorAncestor(element.parentElement) : false);
  excludedAncestorCache.set(element, matched);
  return matched;
}

/** An element whose subtree must not be translated. */
export function isExcludedElement(element: Element): boolean {
  if (excludedCache) {
    const cached = excludedCache.get(element);
    if (cached !== undefined) return cached;
  }
  const excluded = computeExcludedElement(element);
  excludedCache?.set(element, excluded);
  return excluded;
}

function computeExcludedElement(element: Element): boolean {
  if (PROTECTED_TAGS.has(element.localName)) return true;
  if (hasExcludedSelectorAncestor(element)) return true;
  if ((element as HTMLElement).translate === false) return true;
  if (element.hasAttribute('hidden')) return true;
  const style = getComputedStyleSafe(element);
  if (style && (style.display === 'none' || style.visibility === 'hidden')) return true;
  return false;
}

const TOKEN_SPLIT = /[\s_-]+/;

function addTokens(tokens: Set<string>, raw: string): void {
  const lower = raw.toLowerCase();
  tokens.add(lower);
  for (const part of lower.split(TOKEN_SPLIT)) {
    if (part) tokens.add(part);
  }
}

function nameTokens(element: Element): string[] {
  const tokens = new Set<string>();
  for (const name of Array.from(element.classList)) addTokens(tokens, name);
  const id = element.getAttribute('id');
  if (id) addTokens(tokens, id);
  return Array.from(tokens);
}

const readableTexts = new WeakMap<Element, { generation: number; text: string }>();
const blockDescendants = new WeakMap<Element, { generation: number; value: boolean }>();
/** Scan passes reuse the measured text; the DOM changes between passes. */
let readableGeneration = 0;

function resetReadableLengths(): void {
  readableGeneration += 1;
}

/** Whether `element` contains a visible block descendant inside an inline or `display: contents` wrapper. */
function hasBlockDescendant(element: Element): boolean {
  const cached = blockDescendants.get(element);
  if (cached && cached.generation === readableGeneration) return cached.value;
  let found = false;
  for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
    if (child.hasAttribute('hidden')) continue;
    const style = getComputedStyleSafe(child);
    if (style && (style.display === 'none' || style.visibility === 'hidden')) continue;
    if (isBlockElement(child)) {
      found = true;
      break;
    }
    if (PROTECTED_TAGS.has(child.localName)) continue;
    if (hasBlockDescendant(child)) {
      found = true;
      break;
    }
  }
  blockDescendants.set(element, { generation: readableGeneration, value: found });
  return found;
}

/** Visible readable text (excluding protected tags like `<script>`, `<style>`, `<code>`), used for density and chrome detection. */
function readableText(element: Element): string {
  const cached = readableTexts.get(element);
  if (cached && cached.generation === readableGeneration) return cached.text;
  const parts: string[] = [];
  for (let child = element.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === Node.TEXT_NODE) {
      const chunk = (child as Text).data.replace(/\s+/g, ' ').trim();
      if (chunk) parts.push(chunk);
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const childElement = child as Element;
    if (PROTECTED_TAGS.has(childElement.localName) || childElement.hasAttribute('hidden')) continue;
    const style = getComputedStyleSafe(childElement);
    if (style && (style.display === 'none' || style.visibility === 'hidden')) continue;
    const chunk = readableText(childElement);
    if (chunk) parts.push(chunk);
  }
  const text = parts.join(' ');
  readableTexts.set(element, { generation: readableGeneration, text });
  return text;
}

/** Visible text length, used to tell a chrome region from the page that carries the article. */
function readableTextLength(element: Element): number {
  return readableText(element).length;
}

/**
 * Class names and IDs mark chrome, but a layout modifier such as `new-page sidebar` also sits on
 * the wrapper that carries the article, and `<body class="navigation-with-keyboard">` is an
 * accessibility mode. Chrome is a minority of the readable text; a region holding most of it
 * is the page, not a sidebar.
 */
const CHROME_TEXT_SHARE_MAX = 0.4;

function isChromeClass(element: Element, tokenSet: Set<string> = UI_TOKENS): boolean {
  if (!nameTokens(element).some((token) => tokenSet.has(token))) return false;
  const document = element.ownerDocument;
  if (element === document.body || element === document.documentElement) return false;
  const body = document.body;
  if (!body) return false;
  const share = readableTextLength(element) / Math.max(1, readableTextLength(body));
  return share < CHROME_TEXT_SHARE_MAX;
}

/** Site-level layout chrome that forms an atomic skip region boundary. */
function isLayoutSkip(element: Element): boolean {
  if (element.localName === 'header' || element.localName === 'footer') {
    return !element.closest('article, main, [role="main"]');
  }
  if (element.matches(LAYOUT_SKIP_SELECTOR)) return true;
  return isChromeClass(element, LAYOUT_UI_TOKENS);
}

export function isStructuralSkip(element: Element): boolean {
  if (element.localName === 'header' || element.localName === 'footer') {
    return !element.closest('article, main, [role="main"]');
  }
  if (element.matches(STRUCTURAL_SKIP_SELECTOR)) return true;
  if (element.hasAttribute('hidden')) return true;
  return isChromeClass(element, UI_TOKENS);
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
  ruleActionCache?: WeakMap<Element, RegionAction | null>;
  skipCache?: WeakMap<Element, boolean>;
  translateCache?: WeakMap<Element, boolean>;
  effectiveCache?: WeakMap<Element, RegionAction>;
}

export function targetKey(target: RegionTarget): string {
  return target.kind === 'selector'
    ? `selector:${target.selector}`
    : `column:${target.table}:${target.column}`;
}

function ownRows(table: Element): Element[] {
  return Array.from(table.querySelectorAll('tr')).filter((row) => row.closest('table') === table);
}

function spanAttribute(cell: Element, name: 'colspan' | 'rowspan', rest: number): number {
  const value = Number.parseInt(cell.getAttribute(name) ?? '1', 10);
  if (name === 'rowspan' && value === 0) return rest;
  return Number.isFinite(value) && value > 0 ? value : 1;
}

export interface TableColumns {
  rows: number;
  /** `columns[c]` holds the cells that occupy column c and no other column. */
  columns: Element[][];
}

/**
 * Lays the cells of a table out on its grid. A cell spanning several columns belongs to
 * none of them: a rule for one column must not reach a header that also covers others.
 */
export function tableColumns(table: Element): TableColumns {
  const rows = ownRows(table);
  const occupied = rows.map(() => new Set<number>());
  const columns: Element[][] = [];
  rows.forEach((row, rowIndex) => {
    let column = 0;
    for (const cell of Array.from(row.children)) {
      if (cell.localName !== 'td' && cell.localName !== 'th') continue;
      while (occupied[rowIndex]?.has(column)) column += 1;
      const colspan = spanAttribute(cell, 'colspan', 1);
      const rowspan = spanAttribute(cell, 'rowspan', rows.length - rowIndex);
      for (let r = rowIndex; r < Math.min(rows.length, rowIndex + rowspan); r += 1) {
        for (let c = column; c < column + colspan; c += 1) occupied[r]?.add(c);
      }
      for (let c = columns.length; c < column + colspan; c += 1) columns.push([]);
      if (colspan === 1) columns[column]?.push(cell);
      column += colspan;
    }
  });
  return { rows: rows.length, columns };
}

export function resolveTarget(document: Document, target: RegionTarget): Element[] {
  if (target.kind === 'selector') return Array.from(document.querySelectorAll(target.selector));
  return Array.from(document.querySelectorAll(target.table))
    .filter((element) => element.localName === 'table')
    .flatMap((table) => tableColumns(table).columns[target.column] ?? []);
}

/** Share of saved rules that resolve to at least one element in `document`. */
export function ruleResolutionRate(document: Document, rules: RegionRule[]): number {
  if (rules.length === 0) return 1;
  let resolved = 0;
  for (const rule of rules) {
    try {
      if (resolveTarget(document, rule.target).length > 0) resolved += 1;
    } catch {
      // Unresolvable selector counts as a miss.
    }
  }
  return resolved / rules.length;
}

/**
 * Indexes the profile rules by element. The nearest ancestor with a rule decides, so a
 * manual `skip` inside a heuristic `translate` region still wins.
 */
export function buildRuleIndex(document: Document, rules: RegionRule[]): RuleIndex {
  const index: RuleIndex = {
    rules: new Map(),
    forced: new Set(),
    forcedPaths: new Set(),
    ruleActionCache: new WeakMap(),
    skipCache: new WeakMap(),
    translateCache: new WeakMap(),
    effectiveCache: new WeakMap(),
  };
  if (rules.length === 0) return index;
  const priority = { heuristic: 0, gemini: 1, manual: 2 } as const;
  const ordered = [...rules].sort(
    (a, b) => (priority[a.source] ?? 0) - (priority[b.source] ?? 0),
  );
  for (const rule of ordered) {
    let elements: Element[];
    try {
      elements = resolveTarget(document, rule.target);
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

function nearestRuleAction(element: Element, index: RuleIndex): RegionAction | null {
  const cache = index.ruleActionCache;
  if (cache) {
    const cached = cache.get(element);
    if (cached !== undefined) return cached;
  }
  const ownRule = index.rules.get(element);
  const action = ownRule
    ? ownRule.action
    : element.parentElement
      ? nearestRuleAction(element.parentElement, index)
      : null;
  cache?.set(element, action);
  return action;
}

function hasStructuralSkipAncestor(element: Element, index: RuleIndex): boolean {
  const cache = index.skipCache;
  if (cache) {
    const cached = cache.get(element);
    if (cached !== undefined) return cached;
  }
  const value = isStructuralSkip(element)
    || (element.parentElement ? hasStructuralSkipAncestor(element.parentElement, index) : false);
  cache?.set(element, value);
  return value;
}

function hasStructuralTranslateAncestor(element: Element, index: RuleIndex): boolean {
  const cache = index.translateCache;
  if (cache) {
    const cached = cache.get(element);
    if (cached !== undefined) return cached;
  }
  const value = isStructuralTranslate(element)
    || (element.parentElement ? hasStructuralTranslateAncestor(element.parentElement, index) : false);
  cache?.set(element, value);
  return value;
}

/**
 * Resolves the action for an element: the nearest profile rule wins, then structural
 * skip, then structural translate, then `descend`.
 */
export function effectiveAction(element: Element, index: RuleIndex): RegionAction {
  const cached = index.effectiveCache?.get(element);
  if (cached !== undefined) return cached;
  const action: RegionAction =
    nearestRuleAction(element, index) ??
    (hasStructuralSkipAncestor(element, index)
      ? 'skip'
      : hasStructuralTranslateAncestor(element, index)
        ? 'translate'
        : 'descend');
  index.effectiveCache?.set(element, action);
  return action;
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
  let out = '';
  for (let child = element.firstChild; child; child = child.nextSibling) {
    out += translatableText(child, index);
  }
  return out;
}

function pushUnits(
  parent: Element,
  nodes: Node[],
  index: RuleIndex,
  emit: (unit: TextUnit) => boolean,
): boolean {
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
  const flush = (): boolean => {
    if (current.length > 0) {
      let raw = '';
      for (const node of current) raw += translatableText(node, index);
      const text = raw.replace(/\s+/g, ' ').trim();
      if (text !== '' && !emit({ parent, nodes: current, text })) return false;
    }
    current = [];
    chars = 0;
    slots = 0;
    return true;
  };
  for (const node of expanded) {
    const size = measure(node);
    if (size.chars === 0) {
      current.push(node);
      continue;
    }
    if (chars > 0 && (chars + size.chars > MAX_UNIT_CHARS || slots + size.slots > MAX_UNIT_SLOTS)) {
      if (!flush()) return false;
    }
    current.push(node);
    chars += size.chars;
    slots += size.slots;
  }
  return flush();
}

export interface UnitScanOptions {
  /** Nodes this extension inserted; runs stop at them so translated text is never re-sent. */
  isOwn?: (node: Node) => boolean;
  /** Prebuilt rule index to reuse across multiple root scans. */
  index?: RuleIndex;
}

function visit(
  element: Element,
  index: RuleIndex,
  isOwn: (node: Node) => boolean,
  emit: (unit: TextUnit) => boolean,
): boolean {
  if (isExcludedElement(element)) return true;
  const skipSelf = effectiveAction(element, index) === 'skip';
  if (skipSelf && !index.forced.has(element) && !index.forcedPaths.has(element)) return true;
  let run: Node[] = [];
  const flush = (): boolean => {
    if (run.length > 0 && !pushUnits(element, run, index, emit)) return false;
    run = [];
    return true;
  };
  for (let child = element.firstChild; child; child = child.nextSibling) {
    if (isOwn(child)) {
      if (!flush()) return false;
      continue;
    }
    if (child.nodeType === Node.TEXT_NODE) {
      if (!skipSelf) run.push(child);
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const childElement = child as Element;
    if (isBlockElement(childElement) || hasBlockDescendant(childElement)) {
      if (!flush()) return false;
      if (!visit(childElement, index, isOwn, emit)) return false;
      continue;
    }
    // Inline elements stay in the run; excluded ones become protected slots during
    // serialization, so the surrounding sentence keeps its context.
    if (skipSelf && !index.forced.has(childElement) && !index.forcedPaths.has(childElement)) continue;
    run.push(childElement);
  }
  return flush();
}

export function findTranslatableUnits(
  document: Document,
  rules: RegionRule[] = [],
  options: UnitScanOptions = {},
): TextUnit[] {
  const units: TextUnit[] = [];
  if (!document.body) return units;
  withScanCache(() => {
    const isOwn = options.isOwn ?? (() => false);
    const index = options.index ?? buildRuleIndex(document, rules);
    visit(document.body, index, isOwn, (unit) => {
      units.push(unit);
      return true;
    });
  });
  return units;
}

function hasBlockedAncestor(element: Element, body: Element, index: RuleIndex): boolean {
  for (let current = element.parentElement; current; current = current.parentElement) {
    if (isExcludedElement(current)) return true;
    if (effectiveAction(current, index) === 'skip' && !index.forced.has(current) && !index.forcedPaths.has(current)) {
      return true;
    }
    if (current === body) break;
  }
  return false;
}

/**
 * Scans only the given mutated elements (promoted to their enclosing block containers
 * and deduplicated so overlapping subtrees are visited once).
 */
export function findTranslatableUnitsInRoots(
  document: Document,
  roots: Iterable<Element>,
  rulesOrIndex: RegionRule[] | RuleIndex = [],
  options: UnitScanOptions = {},
): TextUnit[] {
  const units: TextUnit[] = [];
  const body = document.body;
  if (!body) return units;
  withScanCache(() => {
    const isOwn = options.isOwn ?? (() => false);
    const index = options.index ?? (Array.isArray(rulesOrIndex) ? buildRuleIndex(document, rulesOrIndex) : rulesOrIndex);
    const candidates = new Set<Element>();
    for (const candidate of roots) {
      if (!candidate.isConnected) continue;
      if (candidate !== body && !body.contains(candidate)) continue;
      let root: Element = candidate;
      while (root !== body && !isBlockElement(root) && root.parentElement) {
        root = root.parentElement;
      }
      candidates.add(root);
    }
    if (candidates.size === 0) return;

    const topRoots: Element[] = [];
    for (const root of candidates) {
      let nested = false;
      if (candidates.size > 1) {
        for (let current = root.parentElement; current; current = current.parentElement) {
          if (candidates.has(current)) {
            nested = true;
            break;
          }
          if (current === body) break;
        }
      }
      if (!nested) topRoots.push(root);
    }

    for (const root of topRoots) {
      if (hasBlockedAncestor(root, body, index)) continue;
      visit(root, index, isOwn, (unit) => {
        units.push(unit);
        return true;
      });
    }
  });
  return units;
}

/** Returns true as soon as at least one translatable unit matching `predicate` is found. */
export function hasTranslatableUnits(
  document: Document,
  rules: RegionRule[] = [],
  options: UnitScanOptions = {},
  predicate?: (unit: TextUnit) => boolean,
): boolean {
  if (!document.body) return false;
  let found = false;
  withScanCache(() => {
    const isOwn = options.isOwn ?? (() => false);
    const index = options.index ?? buildRuleIndex(document, rules);
    visit(document.body, index, isOwn, (unit) => {
      if (!predicate || predicate(unit)) {
        found = true;
        return false;
      }
      return true;
    });
  });
  return found;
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
const SELECTOR_UNSTABLE_CLASS = /^(css|sc|jsx|emotion|svelte|styled)-|__(?=[A-Za-z0-9_-]*[A-Z0-9])[A-Za-z0-9_-]{5,}$|_(?=[A-Za-z0-9_]*[A-Z0-9])[A-Za-z0-9_]{4,}$|-(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z0-9])[A-Za-z0-9]{4,8}$/;
const SELECTOR_ID = /^[A-Za-z][\w-]{0,48}$/;
const DYNAMIC_ID = /\d{5,}/;

function stableId(element: Element): string | null {
  const id = element.getAttribute('id');
  return id && SELECTOR_ID.test(id) && !DYNAMIC_ID.test(id) ? id : null;
}

function stableClasses(element: Element): string[] {
  return Array.from(element.classList).filter(
    (name) => SELECTOR_CLASS.test(name) && !SELECTOR_UNSTABLE_CLASS.test(name),
  );
}

function selectorPart(element: Element): string {
  const classes = stableClasses(element).slice(0, 2);
  let sameTag = 1;
  for (let prev = element.previousElementSibling; prev; prev = prev.previousElementSibling) {
    if (prev.localName === element.localName) sameTag += 1;
  }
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
  const id = stableId(element);
  if (id) return `#${id}`;
  const document = element.ownerDocument;
  const parts: string[] = [];
  let current: Element | null = element;
  while (current && current !== document.body && current !== document.documentElement) {
    const currentId = stableId(current);
    if (currentId) {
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

export interface PageContext {
  title: string;
  description: string;
  h1: string;
}

export function buildPageContext(document: Document): PageContext {
  return {
    title: document.title,
    description: document.querySelector('meta[name="description"]')?.getAttribute('content') ?? '',
    h1: document.querySelector('h1')?.textContent ?? '',
  };
}

export function contextFor(element: Element, pageContext?: PageContext): string {
  const shared = pageContext ?? buildPageContext(element.ownerDocument);
  const section = element.closest('section, article, main');
  const nearestHeading = section?.querySelector('h1, h2, h3')?.textContent ?? '';
  const previous = element.previousElementSibling?.textContent ?? '';
  const next = element.nextElementSibling?.textContent ?? '';
  const text = blockText(element);
  const parts = [
    shared.title,
    shared.description,
    shared.h1,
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

function itemSignature(element: Element): string {
  const classes = stableClasses(element).sort().slice(0, 2);
  return `${element.localName}${classes.map((name) => `.${name}`).join('')}`;
}

function getRectSafe(element: Element): DOMRect | null {
  try {
    return element.getBoundingClientRect();
  } catch {
    return null;
  }
}

function hasLayoutMetrics(document: Document): boolean {
  const rect = document.body ? getRectSafe(document.body) : null;
  return Boolean(rect && (rect.width > 0 || rect.height > 0));
}

/** Inline or `display: contents` wrappers around block elements generate no box of their own. */
function isBoxlessWrapper(element: Element): boolean {
  const style = getComputedStyleSafe(element);
  if (style?.display === 'contents') return true;
  return (!style || style.display === 'inline' || style.display === '')
    && !BLOCK_TAGS.has(element.localName)
    && hasBlockDescendant(element);
}

function isInvisibleBox(element: Element, hasLayout: boolean): boolean {
  if (!hasLayout) return false;
  const style = getComputedStyleSafe(element);
  if (style?.display === 'contents') return false;
  if (style?.opacity === '0') return true;
  if (isBoxlessWrapper(element)) return false;
  const rect = getRectSafe(element);
  return !rect || rect.width <= 2 || rect.height <= 2;
}

function isBlockLayout(element: Element): boolean {
  const style = getComputedStyleSafe(element);
  if (style) {
    if (style.display === 'contents') return true;
    if (/^inline/.test(style.display)) return hasBlockDescendant(element);
    if (BLOCK_DISPLAY.test(style.display)) return true;
  }
  return BLOCK_TAGS.has(element.localName) || hasBlockDescendant(element);
}

function meaningfulChildren(element: Element, hasLayout: boolean): Element[] {
  const children: Element[] = [];
  for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
    if (isExcludedElement(child) || isInvisibleBox(child, hasLayout)) continue;
    if (readableTextLength(child) === 0) continue;
    children.push(child);
  }
  return children;
}

/** Semantic children with transparent boxless wrappers flattened for region partitioning. */
function layoutChildren(element: Element, hasLayout: boolean, index?: RuleIndex): Element[] {
  const children: Element[] = [];
  for (const child of meaningfulChildren(element, hasLayout)) {
    if (
      isBoxlessWrapper(child) &&
      !hasOwnText(child) &&
      !index?.rules.has(child) &&
      !isLayoutSkip(child) &&
      !isStructuralTranslate(child)
    ) {
      children.push(...layoutChildren(child, hasLayout, index));
    } else {
      children.push(child);
    }
  }
  return children;
}

const LIST_TAGS = new Set(['ul', 'ol', 'dl', 'menu']);
const MAX_CARD_TEXT = 400;
const TABLE_STRUCTURE_TAGS = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'colgroup']);

function commonTagGroup(children: Element[], isList: boolean): { items: Element[]; signature: string } | null {
  const byTag = new Map<string, Element[]>();
  for (const child of children) {
    if (!isList && !isBlockLayout(child)) continue;
    let list = byTag.get(child.localName);
    if (!list) {
      list = [];
      byTag.set(child.localName, list);
    }
    list.push(child);
  }
  let tag = '';
  let group: Element[] = [];
  for (const [candidateTag, candidate] of byTag) {
    if (candidate.length > group.length) {
      tag = candidateTag;
      group = candidate;
    }
  }
  if (group.length < (isList ? 2 : 3) || group.length < children.length * 0.6) return null;
  const classFreq = new Map<string, number>();
  for (const child of group) {
    for (const cls of new Set(stableClasses(child))) {
      classFreq.set(cls, (classFreq.get(cls) ?? 0) + 1);
    }
  }
  const commonClasses = Array.from(classFreq.entries())
    .filter(([, count]) => count * 5 >= group.length * 4)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 2)
    .map(([cls]) => cls)
    .sort();
  if (commonClasses.length === 0) {
    // Without shared classes across 80% of the tag group, fall back to exact signature grouping.
    const sigGroups = new Map<string, Element[]>();
    for (const child of group) {
      const sig = itemSignature(child);
      let members = sigGroups.get(sig);
      if (!members) {
        members = [];
        sigGroups.set(sig, members);
      }
      members.push(child);
    }
    let bestSig = '';
    let bestItems: Element[] = [];
    for (const [sig, members] of sigGroups) {
      if (members.length > bestItems.length) {
        bestSig = sig;
        bestItems = members;
      }
    }
    if (bestItems.length < (isList ? 2 : 3) || bestItems.length < children.length * 0.6) return null;
    return { items: bestItems, signature: bestSig };
  }
  const matched = group.filter((child) => {
    const classes = new Set(stableClasses(child));
    return commonClasses.every((cls) => classes.has(cls));
  });
  if (matched.length < (isList ? 2 : 3) || matched.length < children.length * 0.6) return null;
  return { items: matched, signature: `${tag}${commonClasses.map((cls) => `.${cls}`).join('')}` };
}

/**
 * The children of `container` that repeat one shape, such as list items or cards. Table
 * rows are left to `tableColumns`, which also understands cell spans.
 */
export function repeatedItems(container: Element, hasLayout = hasLayoutMetrics(container.ownerDocument)): Element[] {
  if (TABLE_STRUCTURE_TAGS.has(container.localName)) return [];
  const children = meaningfulChildren(container, hasLayout);
  const isList = LIST_TAGS.has(container.localName);
  const found = commonTagGroup(children, isList);
  if (!found) return [];
  const { items } = found;
  // Outside a list, only short block items such as cards or rows repeat; the sections of an
  // article share a tag too, and single-row horizontal badge strips are atomic metadata.
  if (!isList) {
    const average = items.reduce((total, item) => total + readableTextLength(item), 0) / items.length;
    if (average > MAX_CARD_TEXT) return [];
    if (hasLayout) {
      const rects = items.map((item) => getRectSafe(item)).filter((rect): rect is DOMRect => rect !== null);
      if (rects.length > 0) {
        const maxHeight = Math.max(...rects.map((rect) => rect.height));
        const minTop = Math.min(...rects.map((rect) => rect.top));
        const maxTop = Math.max(...rects.map((rect) => rect.top));
        if (maxHeight <= 36 && maxTop - minTop <= 12) return [];
      }
    }
  }
  return items;
}

export interface RepeatedScope {
  target: RegionTarget;
  /** Elements the target resolves to on this page. */
  elements: Element[];
}

function uniqueSiblingKey(item: Element, aligned: Element[], hasLayout: boolean): string {
  let maxSigCount = 0;
  let maxTagCount = 0;
  const sig = itemSignature(item);
  for (const siblingItem of aligned) {
    let sigCount = 0;
    let tagCount = 0;
    for (const child of meaningfulChildren(siblingItem, hasLayout)) {
      if (itemSignature(child) === sig) sigCount += 1;
      if (child.localName === item.localName) tagCount += 1;
    }
    if (sigCount > maxSigCount) maxSigCount = sigCount;
    if (tagCount > maxTagCount) maxTagCount = tagCount;
  }
  return maxSigCount === 1 && (sig.includes('.') || maxTagCount === 1) ? sig : selectorPart(item);
}

/**
 * The same part in every item of the nearest repeated structure around `element`; the
 * element itself when it is an item. Positions inside an item are kept when siblings repeat,
 * while unique classed/tagged parts avoid fragile `:nth-of-type` shifts.
 */
export function repeatedPartScope(element: Element): RepeatedScope | null {
  const document = element.ownerDocument;
  const hasLayout = hasLayoutMetrics(document);
  const steps: Array<{ item: Element }> = [];
  for (let item: Element | null = element; item && item !== document.body; item = item.parentElement) {
    const container: Element | null = item.parentElement;
    if (!container) return null;
    const items = repeatedItems(container, hasLayout);
    if (items.includes(item)) {
      const group = commonTagGroup(meaningfulChildren(container, hasLayout), LIST_TAGS.has(container.localName));
      const itemSel = group ? group.signature : itemSignature(item);
      let aligned = items;
      const path: string[] = [];
      for (const step of steps) {
        const key = uniqueSiblingKey(step.item, aligned, hasLayout);
        path.push(key);
        const keySig = key.includes(':nth-of-type(') ? '' : key;
        aligned = aligned.flatMap((parent) =>
          meaningfulChildren(parent, hasLayout).filter((child) =>
            keySig ? itemSignature(child) === keySig : selectorPart(child) === key,
          ),
        );
      }
      const selector = [`${stableSelector(container)} > ${itemSel}`, ...path].join(' > ');
      const elements = Array.from(document.querySelectorAll(selector));
      return elements.length >= 2 ? { target: { kind: 'selector', selector }, elements } : null;
    }
    steps.unshift({ item });
  }
  return null;
}

/** The table column of the cell around `element`; none for a cell that spans columns. */
export function columnScope(element: Element): RepeatedScope | null {
  const cell = element.closest('td, th');
  const table = cell?.closest('table');
  if (!cell || !table) return null;
  const { columns } = tableColumns(table);
  const column = columns.findIndex((cells) => cells.includes(cell));
  if (column < 0) return null;
  return {
    target: { kind: 'column', table: stableSelector(table), column },
    elements: columns[column] ?? [],
  };
}

export interface PickerScope extends RepeatedScope {
  id: 'element' | 'repeated' | 'column';
  label: string;
}

/** What a picked element can stand for: itself, the same part of every item, or its column. */
export function pickerScopes(element: Element): PickerScope[] {
  const scopes: PickerScope[] = [
    { id: 'element', label: 'この要素', target: { kind: 'selector', selector: stableSelector(element) }, elements: [element] },
  ];
  const repeated = repeatedPartScope(element);
  if (repeated) scopes.push({ ...repeated, id: 'repeated', label: `各項目の同じ部分（${repeated.elements.length} 件）` });
  const column = columnScope(element);
  if (column) scopes.push({ ...column, id: 'column', label: `この列（${column.elements.length} セル）` });
  return scopes;
}

function boxOf(element: Element): Box {
  const rect = getRectSafe(element);
  if (!rect) return [0, 0, 0, 0];
  return [rect.left, rect.top, rect.width, rect.height];
}

function densityStats(elements: Element[]): { text: string; textLength: number; linkDensity: number; codeDensity: number } {
  let textLength = 0;
  let linkText = 0;
  let codeText = 0;
  const texts: string[] = [];
  for (const element of elements) {
    const text = readableText(element);
    if (text) texts.push(text);
    textLength += text.length;
    for (const link of Array.from(element.querySelectorAll('a'))) {
      if (!isExcludedElement(link)) linkText += readableTextLength(link);
    }
    for (const code of Array.from(element.querySelectorAll('code, pre, kbd, samp, var'))) {
      codeText += blockText(code).length;
    }
  }
  const total = Math.max(1, textLength);
  return {
    text: texts.join(' | '),
    textLength,
    linkDensity: Math.min(1, linkText / total),
    codeDensity: Math.min(1, codeText / total),
  };
}

function hasOwnText(element: Element): boolean {
  return Array.from(element.childNodes).some(
    (node) => node.nodeType === Node.TEXT_NODE && (node as Text).data.trim() !== '',
  );
}

/** A part of a repeated structure, with every occurrence of it on this page. */
interface RepeatedPart {
  target: RegionTarget;
  occurrences: Element[];
  repeat: string;
}

interface RepeatedStructureResult {
  items: Element[];
  parts: RepeatedPart[];
  rest: Element[];
}

const MAX_PART_DEPTH = 3;

/**
 * Splits list items into the parts they share. Unique-signature parts avoid fragile
 * `:nth-of-type` indices when optional siblings are absent, and a single shared wrapper
 * is entered up to `MAX_PART_DEPTH`. Parts are verified to resolve to disjoint elements.
 */
function listParts(
  container: Element,
  items: Element[],
  itemSig: string,
  rest: Element[],
  hasLayout: boolean,
): RepeatedPart[] {
  const restExclusions = rest
    .filter((sibling) => sibling.localName === items[0]!.localName && !itemSig.includes('.'))
    .flatMap((sibling) => stableClasses(sibling).slice(0, 1))
    .filter(Boolean);
  const notRest = restExclusions.map((cls) => `:not(.${cls})`).join('');
  const itemSelector = `${stableSelector(container)} > ${itemSig}${notRest}`;
  const describe = (path: string): string =>
    `${path ? `part "${path}" of ` : ''}each of ${items.length} repeated <${items[0]!.localName}> items in <${container.localName}>`;
  const split = (aligned: Element[], path: string[], depth: number): RepeatedPart[] => {
    // Text that sits directly in an item belongs to no part, so splitting would hide it.
    if (aligned.some(hasOwnText)) return [];
    const visChildrenPerItem = aligned.map((element) => meaningfulChildren(element, hasLayout));
    const sigCountsMax = new Map<string, number>();
    const tagCountsMax = new Map<string, number>();
    for (const kids of visChildrenPerItem) {
      const localSig = new Map<string, number>();
      const localTag = new Map<string, number>();
      for (const child of kids) {
        const sig = itemSignature(child);
        localSig.set(sig, (localSig.get(sig) ?? 0) + 1);
        localTag.set(child.localName, (localTag.get(child.localName) ?? 0) + 1);
      }
      for (const [sig, count] of localSig) {
        sigCountsMax.set(sig, Math.max(sigCountsMax.get(sig) ?? 0, count));
      }
      for (const [tag, count] of localTag) {
        tagCountsMax.set(tag, Math.max(tagCountsMax.get(tag) ?? 0, count));
      }
    }
    const keyOf = (child: Element): string => {
      const sig = itemSignature(child);
      if ((sigCountsMax.get(sig) ?? 0) === 1 && (sig.includes('.') || (tagCountsMax.get(child.localName) ?? 0) === 1)) {
        return sig;
      }
      return selectorPart(child);
    };
    const groups = new Map<string, Element[]>();
    for (const kids of visChildrenPerItem) {
      for (const child of kids) {
        const key = keyOf(child);
        let list = groups.get(key);
        if (!list) {
          list = [];
          groups.set(key, list);
        }
        list.push(child);
      }
    }
    const coreShared = Array.from(groups.entries()).filter(
      ([, elements]) => elements.length >= 2 && elements.length * 2 >= items.length,
    );
    if (coreShared.length === 1 && depth < MAX_PART_DEPTH) {
      const [key, elements] = coreShared[0]!;
      return split(elements, [...path, key], depth + 1);
    }
    const shared = Array.from(groups.entries()).filter(([key, elements]) => {
      if (elements.length < 2) return false;
      if (elements.length * 2 >= items.length) return true;
      return !key.includes(':nth-of-type(') && key.includes('.') && elements.length >= Math.max(3, Math.ceil(items.length * 0.25));
    });
    const multiPartItems = visChildrenPerItem.filter((kids) => kids.length >= 2).length;
    if (shared.length < 2 || multiPartItems * 2 < aligned.length) return [];
    const totalItemText = aligned.reduce((total, element) => total + readableTextLength(element), 0);
    const coveredText = shared.reduce(
      (total, [, elements]) => total + elements.reduce((sum, element) => sum + readableTextLength(element), 0),
      0,
    );
    if (totalItemText > 0 && coveredText / totalItemText < 0.75) return [];

    // Qualify any unclassed `:nth-of-type` part so it cannot match classed sibling parts
    // when earlier optional siblings are omitted in some items.
    const classedByTag = new Map<string, string[]>();
    for (const [key, elements] of shared) {
      const first = elements[0]!;
      const classes = stableClasses(first);
      if (classes.length > 0 && key.includes('.')) {
        let list = classedByTag.get(first.localName);
        if (!list) {
          list = [];
          classedByTag.set(first.localName, list);
        }
        list.push(classes[0]!);
      }
    }
    const parts = shared.map(([key, elements]) => {
      let partKey = key;
      const first = elements[0]!;
      if (!key.includes('.') && key.includes(':nth-of-type(')) {
        const exclude = Array.from(new Set(classedByTag.get(first.localName) ?? []));
        if (exclude.length > 0) partKey = `${key}${exclude.map((cls) => `:not(.${cls})`).join('')}`;
      }
      const partPath = [...path, partKey];
      const selector = [itemSelector, ...partPath].join(' > ');
      let resolved: Element[];
      try {
        resolved = Array.from(container.ownerDocument.querySelectorAll(selector));
      } catch {
        resolved = elements;
      }
      return {
        target: { kind: 'selector' as const, selector },
        occurrences: resolved.length > 0 ? resolved : elements,
        repeat: describe(partPath.join(' > ')),
      };
    });

    // Reject if any two parts still overlap or touch a non-matching sibling.
    const seen = new Set<Element>();
    for (const part of parts) {
      for (const el of part.occurrences) {
        if (seen.has(el) || rest.some((sibling) => sibling === el || sibling.contains(el))) return [];
        seen.add(el);
      }
    }
    return parts;
  };
  return split(items, [], 0);
}

function tableParts(table: Element): RepeatedPart[] {
  const { rows, columns } = tableColumns(table);
  if (rows < 2) return [];
  const selector = stableSelector(table);
  const filled = columns
    .map((cells, column) => ({ cells, column }))
    .filter(({ cells }) => cells.filter((cell) => readableTextLength(cell) > 0).length >= 2);
  if (filled.length < 2) return [];
  return filled.map(({ cells, column }) => {
    const header = cells.find((cell) => cell.localName === 'th');
    return {
      target: { kind: 'column', table: selector, column },
      occurrences: cells,
      repeat: `column ${column + 1} of ${columns.length} in a table with ${rows} rows${header ? `, headed "${blockText(header).slice(0, 40)}"` : ''}`,
    };
  });
}

/** The parts of `element` that may each need their own action, plus any non-matching siblings. */
function repeatedStructure(element: Element, hasLayout: boolean): RepeatedStructureResult | null {
  if (element.localName === 'table') {
    const parts = tableParts(element);
    return parts.length > 0 ? { items: [], parts, rest: [] } : null;
  }
  const children = meaningfulChildren(element, hasLayout);
  const found = commonTagGroup(children, LIST_TAGS.has(element.localName));
  if (!found) return null;
  const { items, signature } = found;
  if (!LIST_TAGS.has(element.localName)) {
    const average = items.reduce((total, item) => total + readableTextLength(item), 0) / items.length;
    if (average > MAX_CARD_TEXT) return null;
    if (hasLayout) {
      const rects = items.map((item) => getRectSafe(item)).filter((rect): rect is DOMRect => rect !== null);
      if (rects.length > 0) {
        const maxHeight = Math.max(...rects.map((rect) => rect.height));
        const minTop = Math.min(...rects.map((rect) => rect.top));
        const maxTop = Math.max(...rects.map((rect) => rect.top));
        if (maxHeight <= 36 && maxTop - minTop <= 12) return null;
      }
    }
  }
  const itemSet = new Set(items);
  const rest = children.filter((child) => !itemSet.has(child));
  const parts = listParts(element, items, signature, rest, hasLayout);
  if (parts.length === 0) return null;
  return { items, parts, rest };
}

/** Each repeated occurrence gets its own outline, but a long list only shows its first ones. */
const MAX_OUTLINED_OCCURRENCES = 8;
const PROSE_CHILD_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'ul', 'ol', 'dl', 'figure', 'hr']);
const LEAF_PROSE_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote']);

function majorityAction(elements: Element[], index: RuleIndex): RegionAction {
  const counts = new Map<RegionAction, number>();
  for (const element of elements) {
    const action = effectiveAction(element, index);
    counts.set(action, (counts.get(action) ?? 0) + 1);
  }
  let best: RegionAction = 'descend';
  let bestCount = 0;
  for (const [action, count] of counts) {
    if (count > bestCount) {
      best = action;
      bestCount = count;
    }
  }
  return best;
}

function isInteractiveForm(element: Element): boolean {
  if (element.localName !== 'form') return false;
  if (element.getAttribute('role') === 'search') return true;
  return Boolean(element.querySelector('input:not([type="hidden"]):not([type="submit"]), select, textarea'));
}

function isProseContainer(
  element: Element,
  hasLayout: boolean,
  index?: RuleIndex,
  repeatedFn: (el: Element) => RepeatedStructureResult | null = (el) => repeatedStructure(el, hasLayout),
): boolean {
  const kids = layoutChildren(element, hasLayout, index);
  if (kids.length === 0) return true;
  const total = Math.max(1, readableTextLength(element));
  let proseCount = 0;
  let proseLen = 0;
  let sectionCount = 0;
  for (const child of kids) {
    if (PROSE_CHILD_TAGS.has(child.localName)) {
      if (LIST_TAGS.has(child.localName) && repeatedFn(child)) continue;
      proseCount += 1;
      proseLen += readableTextLength(child);
    } else if (child.localName === 'section') {
      sectionCount += 1;
    }
  }
  if (proseCount >= 2 && proseLen / total >= 0.5) return true;
  if (sectionCount >= 2 && sectionCount >= kids.length * 0.6 && total >= 400) return true;
  return false;
}

function isRepeatingStream(element: Element, hasLayout: boolean): boolean {
  const kids = meaningfulChildren(element, hasLayout);
  if (kids.length < 3) return false;
  const counts = new Map<string, number>();
  for (const child of kids) {
    const sig = itemSignature(child);
    counts.set(sig, (counts.get(sig) ?? 0) + 1);
  }
  let bestSig = '';
  let bestCount = 0;
  for (const [sig, count] of counts) {
    if (count > bestCount) {
      bestSig = sig;
      bestCount = count;
    }
  }
  if (bestCount < 3 || bestCount < kids.length * 0.6) return false;
  return bestSig.includes('.') || bestSig === 'li' || bestSig === 'article' || bestSig === 'dd';
}

function hasMultiColumnLayout(kids: Element[], hasLayout: boolean): boolean {
  if (!hasLayout || kids.length < 2) return false;
  const rects = kids
    .map((child) => getRectSafe(child))
    .filter((rect): rect is DOMRect => rect !== null && rect.width > 0 && rect.height > 0);
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i]!;
      const b = rects[j]!;
      const hGap = Math.max(a.left, b.left) - Math.min(a.right, b.right);
      const vOverlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      const minHeight = Math.min(a.height, b.height);
      if (hGap >= -8 && vOverlap >= Math.min(120, minHeight * 0.4)) {
        if (Math.max(a.height, b.height) >= 200 && minHeight >= 120 && Math.min(a.width, b.width) >= 150) {
          return true;
        }
      }
    }
  }
  return false;
}

function hasHeterogeneousChildren(element: Element, kids: Element[], bodyLength: number): boolean {
  if (kids.length < 2) return false;
  const stats = kids.map((child) => ({ child, ...densityStats([child]) }));
  const hasProse = stats.some((stat) => stat.textLength >= 150 && stat.linkDensity < 0.35);
  const hasChrome = stats.some((stat) => isInteractiveForm(stat.child) || (stat.linkDensity >= 0.55 && stat.textLength >= 10));
  if (hasProse && hasChrome) return true;
  const allContainers = kids.every((child) => !PROSE_CHILD_TAGS.has(child.localName));
  if (allContainers && readableTextLength(element) / Math.max(1, bodyLength) >= 0.5) {
    const largeKids = stats.filter((stat) => stat.textLength >= 100 || stat.linkDensity >= 0.5);
    if (
      largeKids.length >= 2 &&
      (hasChrome || stats.some((stat) => stat.child.matches('header,footer,nav,aside,main,article') || isInteractiveForm(stat.child)))
    ) {
      return true;
    }
  }
  return false;
}

interface PartitionEntry {
  info: RegionInfo;
  elements: Element[];
}

function buildRuleAncestors(index: RuleIndex): Set<Element> {
  const ancestors = new Set<Element>();
  for (const element of index.rules.keys()) {
    for (let current = element.parentElement; current; current = current.parentElement) {
      ancestors.add(current);
    }
  }
  return ancestors;
}

function regionConfidence(
  elements: Element[],
  action: RegionAction,
  index: RuleIndex,
  stats: { textLength: number; linkDensity: number },
): number {
  if (elements.every((element) => index.rules.has(element))) return 0.95;
  if (action === 'skip') {
    const first = elements[0]!;
    const unambiguousLandmark =
      first.matches(LAYOUT_SKIP_SELECTOR) ||
      ((first.localName === 'header' || first.localName === 'footer') && !first.closest('article, main, [role="main"]'));
    if (unambiguousLandmark) return 0.9;
    if (isChromeClass(first, LAYOUT_UI_TOKENS) && (stats.textLength < 400 || stats.linkDensity >= 0.45)) return 0.9;
  }
  return 0.6;
}

function selectOutlineBoxes(elements: Element[], hasLayout: boolean): Box[] {
  if (!hasLayout) return elements.slice(0, MAX_OUTLINED_OCCURRENCES).map(boxOf);
  const visible = elements.filter((element) => {
    const rect = getRectSafe(element);
    return Boolean(rect && rect.width > 1 && rect.height > 1);
  });
  const chosen = visible.length > 0 ? visible : elements;
  return chosen.slice(0, MAX_OUTLINED_OCCURRENCES).map(boxOf);
}

function partitionRegionEntries(document: Document, index: RuleIndex, limit: number): PartitionEntry[] {
  return withScanCache(() => {
    const entries: PartitionEntry[] = [];
    if (!document.body) return entries;
    const hasLayout = hasLayoutMetrics(document);
    const bodyLength = Math.max(1, readableTextLength(document.body));
    const ruleAncestors = buildRuleAncestors(index);
    const boundaryCache = new WeakMap<Element, boolean>();
    const repeatedCache = new WeakMap<Element, RepeatedStructureResult | null>();

    const cachedRepeated = (element: Element): RepeatedStructureResult | null => {
      const cached = repeatedCache.get(element);
      if (cached !== undefined) return cached;
      const value = repeatedStructure(element, hasLayout);
      repeatedCache.set(element, value);
      return value;
    };

    const hasRuleInSubtree = (element: Element): boolean =>
      index.rules.has(element) || ruleAncestors.has(element);

    const makeEntry = (
      elements: Element[],
      target: RegionTarget,
      action: RegionAction,
      level: number,
      repeat?: string,
      overrideConfidence?: number,
    ): PartitionEntry | null => {
      const stats = densityStats(elements);
      if (stats.text.trim() === '' || !/\p{L}/u.test(stats.text)) return null;
      const first = elements[0]!;
      return {
        elements,
        info: {
          id: '',
          target,
          tag: first.localName,
          role: first.getAttribute('role') ?? undefined,
          level,
          boxes: selectOutlineBoxes(elements, hasLayout),
          repeat,
          text: stats.text.slice(0, 80),
          linkDensity: stats.linkDensity,
          codeDensity: stats.codeDensity,
          action,
          confidence: overrideConfidence ?? regionConfidence(elements, action, index, stats),
          mixed: stats.linkDensity > 0.2 && stats.linkDensity < 0.6,
        },
      };
    };

    const collectRuleExceptions = (root: Element, rootAction: RegionAction): PartitionEntry[] => {
      if (!ruleAncestors.has(root)) return [];
      const exceptions: PartitionEntry[] = [];
      const walk = (node: Element, inherited: RegionAction): void => {
        for (const child of Array.from(node.children)) {
          if (isExcludedElement(child) || isInvisibleBox(child, hasLayout)) continue;
          if (!hasRuleInSubtree(child)) continue;
          const rule = index.rules.get(child);
          if (rule) {
            const nextAction = effectiveAction(child, index);
            if (nextAction !== inherited) {
              const entry = makeEntry([child], { kind: 'selector', selector: stableSelector(child) }, nextAction, 1);
              if (entry) exceptions.push(entry);
            }
            walk(child, nextAction);
          } else {
            walk(child, inherited);
          }
        }
      };
      walk(root, rootAction);
      return exceptions;
    };

    const containsBoundary = (element: Element): boolean => {
      const cached = boundaryCache.get(element);
      if (cached !== undefined) return cached;
      let result = false;
      const selfLen = Math.max(1, readableTextLength(element));
      const proseSelf = isProseContainer(element, hasLayout, undefined, cachedRepeated);
      const check = (node: Element, depth: number): void => {
        if (result || depth > 14) return;
        for (let child = node.firstElementChild; child; child = child.nextElementSibling) {
          if (isExcludedElement(child) || isInvisibleBox(child, hasLayout) || readableTextLength(child) === 0) continue;
          if (index.rules.has(child)) {
            result = true;
            return;
          }
          if (isLayoutSkip(child)) {
            const rect = getRectSafe(child);
            if (!hasLayout || (rect && rect.width >= 30 && rect.height >= 20)) {
              result = true;
              return;
            }
          }
          if (isStructuralTranslate(child)) {
            result = true;
            return;
          }
          if (isInteractiveForm(child) && readableTextLength(child) >= 10) {
            result = true;
            return;
          }
          if (cachedRepeated(child)) {
            const share = readableTextLength(child) / selfLen;
            if (!proseSelf || share >= 0.35) {
              result = true;
              return;
            }
          }
          check(child, depth + 1);
        }
      };
      check(element, 0);
      boundaryCache.set(element, result);
      return result;
    };

    const collect = (element: Element, branchDepth: number): PartitionEntry[] => {
      if (entries.length >= limit) return [];
      if (isExcludedElement(element) || isInvisibleBox(element, hasLayout)) return [];
      if (readableTextLength(element) === 0) return [];

      // 1. Explicit rule stops descent; nested overrides surface as level-1 exceptions.
      const explicit = index.rules.get(element);
      if (explicit) {
        const action = effectiveAction(element, index);
        const entry = makeEntry([element], { kind: 'selector', selector: stableSelector(element) }, action, 0);
        return [...(entry ? [entry] : []), ...collectRuleExceptions(element, action)];
      }

      // 2. Site-level skip landmark forms an atomic region; forced overrides inside surface at level 1.
      if (isLayoutSkip(element)) {
        const entry = makeEntry([element], { kind: 'selector', selector: stableSelector(element) }, 'skip', 0);
        return [...(entry ? [entry] : []), ...collectRuleExceptions(element, 'skip')];
      }

      // 3. Boxless wrappers (`display: contents` or inline wrappers around blocks) introduce no box of their own.
      if (isBoxlessWrapper(element) && !hasOwnText(element)) {
        return layoutChildren(element, hasLayout, index).flatMap((child) => collect(child, branchDepth));
      }

      // 4. Repeated structure (table columns or card/list shared parts) + non-matching siblings in DOM order.
      const repeated = cachedRepeated(element);
      if (repeated) {
        const out: PartitionEntry[] = [];
        if (repeated.parts.length > 0 && repeated.items.length === 0) {
          // Table parts
          for (const part of repeated.parts) {
            const action = majorityAction(part.occurrences, index);
            const entry = makeEntry(part.occurrences, part.target, action, 0, part.repeat);
            if (entry) out.push(entry);
          }
          return out;
        }
        const restSet = new Set(repeated.rest);
        let emittedParts = false;
        for (const child of meaningfulChildren(element, hasLayout)) {
          if (restSet.has(child)) {
            out.push(...collect(child, branchDepth + 1));
            continue;
          }
          if (!emittedParts) {
            emittedParts = true;
            for (const part of repeated.parts) {
              const action = majorityAction(part.occurrences, index);
              const entry = makeEntry(part.occurrences, part.target, action, 0, part.repeat);
              if (entry) out.push(entry);
            }
          }
        }
        return out;
      }

      const kids = layoutChildren(element, hasLayout, index);
      const own = hasOwnText(element);

      // 5. Single-child transparent block wrapper -> unwrap without deepening layout branch count,
      //    unless a content landmark wraps a single prose leaf (keep `article`/`main` over `p`).
      if (
        !own &&
        kids.length === 1 &&
        isBlockLayout(kids[0]!) &&
        !(isStructuralTranslate(element) && LEAF_PROSE_TAGS.has(kids[0]!.localName))
      ) {
        return collect(kids[0]!, branchDepth);
      }

      // 6. Scalable stream guard: repeating classed items without uniform parts stay one region.
      if (isRepeatingStream(element, hasLayout) && !hasRuleInSubtree(element)) {
        const action = effectiveAction(element, index);
        const entry = makeEntry([element], { kind: 'selector', selector: stableSelector(element) }, action, 0);
        return entry ? [entry] : [];
      }

      // 7. Split only on semantic/layout/heterogeneity boundaries, never exploding prose.
      const prose = isProseContainer(element, hasLayout, index, cachedRepeated);
      const proseLeaves = kids.filter((child) => PROSE_CHILD_TAGS.has(child.localName)).length;
      if (prose && proseLeaves > 6) {
        const action = effectiveAction(element, index);
        const out: PartitionEntry[] = [];
        const entry = makeEntry([element], { kind: 'selector', selector: stableSelector(element) }, action, 0);
        if (entry) out.push(entry);
        for (const child of kids) {
          if (isLayoutSkip(child) && !index.rules.has(child)) {
            const skipEntry = makeEntry([child], { kind: 'selector', selector: stableSelector(child) }, 'skip', 1);
            if (skipEntry) out.push(skipEntry);
          }
        }
        out.push(...collectRuleExceptions(element, action));
        return out;
      }

      const shouldSplit =
        branchDepth < 10 &&
        !own &&
        kids.length >= 2 &&
        (
          (!prose && containsBoundary(element)) ||
          (prose && kids.some((child) => isLayoutSkip(child) || isStructuralTranslate(child))) ||
          (!prose && repeatedItems(element, hasLayout).length === 0 && hasMultiColumnLayout(kids, hasLayout)) ||
          (!prose && hasHeterogeneousChildren(element, kids, bodyLength))
        );

      if (shouldSplit) {
        const childrenEntries = kids.flatMap((child) => collect(child, branchDepth + 1));
        if (
          childrenEntries.length >= 2 &&
          childrenEntries.every((entry) => entry.info.level === 0 && entry.info.action === 'skip') &&
          !index.forcedPaths.has(element) &&
          !hasRuleInSubtree(element)
        ) {
          const merged = makeEntry([element], { kind: 'selector', selector: stableSelector(element) }, 'skip', 0, undefined, 0.9);
          if (merged) return [merged];
        }
        return childrenEntries;
      }

      // 8. Stop at semantic leaf region + any nested rule exceptions.
      const action = effectiveAction(element, index);
      const entry = makeEntry([element], { kind: 'selector', selector: stableSelector(element) }, action, 0);
      return [...(entry ? [entry] : []), ...collectRuleExceptions(element, action)];
    };

    for (const child of layoutChildren(document.body, hasLayout, index)) {
      entries.push(...collect(child, 0));
      if (entries.length >= limit) break;
    }
    return entries.slice(0, limit);
  });
}

/**
 * Non-overlapping semantic region partitioning used by both Gemini decision collection and
 * the on-page region editor.
 */
export function partitionRegions(document: Document, index: RuleIndex, limit = 60): RegionInfo[] {
  return partitionRegionEntries(document, index, limit).map((entry, idx) => ({
    ...entry.info,
    id: `r${idx}`,
  }));
}

/**
 * Regions worth a judgement call: non-overlapping semantic regions excluding high-confidence
 * structural chrome (`skip` with confidence >= 0.85) and level-1 manual exceptions.
 */
export function collectRegions(document: Document, index: RuleIndex, limit = 30): RegionInfo[] {
  return partitionRegionEntries(document, index, limit * 2)
    .map((entry) => entry.info)
    .filter((region) => region.level === 0 && !(region.action === 'skip' && region.confidence >= 0.85))
    .slice(0, limit)
    .map((region, idx) => ({ ...region, id: `r${idx}` }));
}

export function needsDecision(region: RegionInfo): boolean {
  return region.confidence < 0.85 || region.mixed || region.action === 'descend';
}

/**
 * The regions the on-page preview outlines: the unified semantic partition with each region's
 * effective enabled/skip state resolved against the current rules and translatable text.
 */
export function collectPreviewRegions(document: Document, index: RuleIndex, limit = 60): RegionInfo[] {
  return withScanCache(() =>
    partitionRegionEntries(document, index, limit)
      .map((entry, idx) => {
        const enabled = entry.info.action !== 'skip' &&
          entry.elements.some((element) => translatableText(element, index).trim() !== '');
        return {
          ...entry.info,
          id: `r${idx}`,
          action: enabled ? 'translate' as const : 'skip' as const,
        };
      }),
  );
}
