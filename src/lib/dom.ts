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

const readableLengths = new WeakMap<Element, { generation: number; length: number }>();
/** Scan passes reuse the measured lengths; the DOM changes between passes. */
let readableGeneration = 0;

function resetReadableLengths(): void {
  readableGeneration += 1;
}

/** Visible text length, used to tell a chrome region from the page that carries the article. */
function readableTextLength(element: Element): number {
  const cached = readableLengths.get(element);
  if (cached && cached.generation === readableGeneration) return cached.length;
  let total = 0;
  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      total += (node as Text).data.replace(/\s+/g, ' ').trim().length;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const child = node as Element;
    if (PROTECTED_TAGS.has(child.localName) || child.hasAttribute('hidden')) return;
    const style = getComputedStyleSafe(child);
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return;
    for (const grandchild of Array.from(child.childNodes)) visit(grandchild);
  };
  for (const child of Array.from(element.childNodes)) visit(child);
  readableLengths.set(element, { generation: readableGeneration, length: total });
  return total;
}

/**
 * Class names mark chrome, but a layout modifier such as `new-page sidebar` also sits on the
 * wrapper that carries the article, and `<body class="navigation-with-keyboard">` is an
 * accessibility mode. Chrome is a minority of the readable text; a region holding most of it
 * is the page, not a sidebar.
 */
const CHROME_TEXT_SHARE_MAX = 0.4;

function isChromeClass(element: Element): boolean {
  if (!classTokens(element).some((token) => UI_TOKENS.has(token))) return false;
  const document = element.ownerDocument;
  if (element === document.body || element === document.documentElement) return false;
  const body = document.body;
  if (!body) return false;
  const share = readableTextLength(element) / Math.max(1, readableTextLength(body));
  return share < CHROME_TEXT_SHARE_MAX;
}

export function isStructuralSkip(element: Element): boolean {
  if (element.localName === 'header' || element.localName === 'footer') {
    return !element.closest('article, main, [role="main"]');
  }
  if (element.matches(STRUCTURAL_SKIP_SELECTOR)) return true;
  if (element.hasAttribute('hidden')) return true;
  return isChromeClass(element);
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
  resetReadableLengths();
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

function itemSignature(element: Element): string {
  const classes = Array.from(element.classList)
    .filter((name) => SELECTOR_CLASS.test(name))
    .filter((name) => !SELECTOR_UNSTABLE_CLASS.test(name))
    .sort()
    .slice(0, 2);
  return `${element.localName}${classes.map((name) => `.${name}`).join('')}`;
}

const LIST_TAGS = new Set(['ul', 'ol', 'dl', 'menu']);
const MAX_CARD_TEXT = 300;
const TABLE_STRUCTURE_TAGS = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'colgroup']);

/**
 * The children of `container` that repeat one shape, such as list items or cards. Table
 * rows are left to `tableColumns`, which also understands cell spans.
 */
export function repeatedItems(container: Element): Element[] {
  if (TABLE_STRUCTURE_TAGS.has(container.localName)) return [];
  const children = Array.from(container.children);
  const groups = new Map<string, Element[]>();
  for (const child of children) {
    const signature = itemSignature(child);
    groups.set(signature, [...(groups.get(signature) ?? []), child]);
  }
  let items: Element[] = [];
  for (const group of groups.values()) {
    if (group.length > items.length) items = group;
  }
  const isList = LIST_TAGS.has(container.localName);
  if (items.length < (isList ? 2 : 3) || items.length < children.length * 0.6) return [];
  // Outside a list, only short items such as cards or rows repeat; the sections of an
  // article share a tag too, but they are prose, not parts to tell apart.
  if (!isList) {
    const average = items.reduce((total, item) => total + blockText(item).length, 0) / items.length;
    if (average > MAX_CARD_TEXT) return [];
  }
  return items;
}

export interface RepeatedScope {
  target: RegionTarget;
  /** Elements the target resolves to on this page. */
  elements: Element[];
}

/**
 * The same part in every item of the nearest repeated structure around `element`; the
 * element itself when it is an item. Positions inside an item are kept, so "the date of
 * each entry" does not also take the title.
 */
export function repeatedPartScope(element: Element): RepeatedScope | null {
  const document = element.ownerDocument;
  const path: string[] = [];
  for (let item: Element | null = element; item && item !== document.body; item = item.parentElement) {
    const container: Element | null = item.parentElement;
    if (!container) return null;
    if (repeatedItems(container).includes(item)) {
      const selector = [`${stableSelector(container)} > ${itemSignature(item)}`, ...path].join(' > ');
      const elements = Array.from(document.querySelectorAll(selector));
      return elements.length >= 2 ? { target: { kind: 'selector', selector }, elements } : null;
    }
    path.unshift(selectorPart(item));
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
  try {
    const rect = element.getBoundingClientRect();
    return [rect.left, rect.top, rect.width, rect.height];
  } catch {
    return [0, 0, 0, 0];
  }
}

function densityStats(elements: Element[]): { text: string; linkDensity: number; codeDensity: number } {
  let textLength = 0;
  let linkText = 0;
  let codeText = 0;
  for (const element of elements) {
    textLength += blockText(element).length;
    linkText += Array.from(element.querySelectorAll('a')).reduce((total, link) => total + (link.textContent ?? '').length, 0);
    codeText += Array.from(element.querySelectorAll('code, pre, kbd, samp, var')).reduce((total, code) => total + (code.textContent ?? '').length, 0);
  }
  const total = Math.max(1, textLength);
  const text = elements.map(blockText).filter(Boolean).join(' | ');
  return { text, linkDensity: linkText / total, codeDensity: codeText / total };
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

const MAX_PART_DEPTH = 3;

/**
 * Splits list items into the parts they share. A part present in at least half of the
 * items becomes its own region; a single shared part is entered, since splitting it
 * would only repeat the item.
 */
function listParts(container: Element, items: Element[]): RepeatedPart[] {
  const itemSelector = `${stableSelector(container)} > ${itemSignature(items[0]!)}`;
  const describe = (path: string): string =>
    `${path ? `part "${path}" of ` : ''}each of ${items.length} repeated <${items[0]!.localName}> items in <${container.localName}>`;
  const split = (aligned: Element[], path: string[], depth: number): RepeatedPart[] => {
    // Text that sits directly in an item belongs to no part, so splitting would hide it.
    if (aligned.some(hasOwnText)) return [];
    const groups = new Map<string, Element[]>();
    for (const element of aligned) {
      for (const child of Array.from(element.children)) {
        if (isExcludedElement(child) || blockText(child) === '') continue;
        const key = selectorPart(child);
        groups.set(key, [...(groups.get(key) ?? []), child]);
      }
    }
    const shared = Array.from(groups.entries()).filter(([, elements]) => elements.length * 2 >= items.length);
    if (shared.length === 1 && depth < MAX_PART_DEPTH) {
      const [key, elements] = shared[0]!;
      return split(elements, [...path, key], depth + 1);
    }
    if (shared.length < 2) return [];
    return shared.map(([key, elements]) => {
      const partPath = [...path, key];
      return {
        target: { kind: 'selector', selector: [itemSelector, ...partPath].join(' > ') },
        occurrences: elements,
        repeat: describe(partPath.join(' > ')),
      };
    });
  };
  return split(items, [], 0);
}

function tableParts(table: Element): RepeatedPart[] {
  const { rows, columns } = tableColumns(table);
  const selector = stableSelector(table);
  const filled = columns
    .map((cells, column) => ({ cells, column }))
    .filter(({ cells }) => cells.some((cell) => blockText(cell) !== ''));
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

/** The parts of `element` that may each need their own action, or none when it is uniform. */
function repeatedParts(element: Element): RepeatedPart[] {
  if (element.localName === 'table') return tableParts(element);
  const items = repeatedItems(element);
  return items.length > 0 ? listParts(element, items) : [];
}

/** Each repeated occurrence gets its own outline, but a long list only shows its first ones. */
const MAX_OUTLINED_OCCURRENCES = 8;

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

/**
 * Regions worth a judgement call: the boundaries where the inherited action changes, or
 * where a structural decision such as "this is navigation" is about to be applied. A list
 * or table whose items have several parts is split into one region per part (a column,
 * the date of every entry), since each part can need a different action; the container
 * itself is not asked, so the outlines never overlap.
 */
export function collectRegions(document: Document, index: RuleIndex, limit = 30): RegionInfo[] {
  const regions: RegionInfo[] = [];
  if (!document.body) return regions;
  resetReadableLengths();
  const push = (
    elements: Element[],
    target: RegionTarget,
    action: RegionAction,
    repeat?: string,
  ): void => {
    if (regions.length >= limit) return;
    const first = elements[0]!;
    const stats = densityStats(elements);
    regions.push({
      id: `r${regions.length}`,
      target,
      tag: first.localName,
      role: first.getAttribute('role') ?? undefined,
      level: 0,
      boxes: elements.slice(0, MAX_OUTLINED_OCCURRENCES).map(boxOf),
      repeat,
      text: stats.text.slice(0, 80),
      linkDensity: stats.linkDensity,
      codeDensity: stats.codeDensity,
      action,
      confidence: elements.every((element) => index.rules.has(element)) ? 0.9 : 0.6,
      mixed: stats.linkDensity > 0.2 && stats.linkDensity < 0.6,
    });
  };
  const visit = (element: Element, inherited: RegionAction): void => {
    if (regions.length >= limit) return;
    if (isExcludedElement(element)) return;
    const action = effectiveAction(element, index);
    if (action === 'skip') return;
    const parts = repeatedParts(element);
    if (parts.length > 0) {
      for (const part of parts) {
        const partAction = majorityAction(part.occurrences, index);
        if (partAction !== 'skip') push(part.occurrences, part.target, partAction, part.repeat);
      }
      return;
    }
    if (action !== inherited) push([element], { kind: 'selector', selector: stableSelector(element) }, action);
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

/**
 * The regions the on-page preview outlines: every place where the page switches between
 * translated and left alone, including the areas that are left alone. `collectRegions`
 * only reports the regions that still need a decision, so it drops skipped chrome; a
 * preview has to show that chrome. A region whose text is entirely inside a skipped
 * subtree is reported as skipped as well, because switching it on means forcing that text
 * into translation.
 */
export function collectPreviewRegions(document: Document, index: RuleIndex, limit = 60): RegionInfo[] {
  const regions: RegionInfo[] = [];
  if (!document.body) return regions;
  resetReadableLengths();
  const push = (elements: Element[], target: RegionTarget, action: RegionAction, repeat?: string): void => {
    if (regions.length >= limit) return;
    const first = elements[0]!;
    const stats = densityStats(elements);
    if (stats.text.trim() === '') return;
    const enabled = action !== 'skip' &&
      elements.some((element) => translatableText(element, index).trim() !== '');
    regions.push({
      id: `r${regions.length}`,
      target,
      tag: first.localName,
      role: first.getAttribute('role') ?? undefined,
      level: 0,
      boxes: elements.slice(0, MAX_OUTLINED_OCCURRENCES).map(boxOf),
      repeat,
      text: stats.text.slice(0, 80),
      linkDensity: stats.linkDensity,
      codeDensity: stats.codeDensity,
      action: enabled ? 'translate' : 'skip',
      confidence: elements.every((element) => index.rules.has(element)) ? 0.9 : 0.6,
      mixed: stats.linkDensity > 0.2 && stats.linkDensity < 0.6,
    });
  };
  const visit = (element: Element, inherited: RegionAction): void => {
    if (regions.length >= limit) return;
    if (isExcludedElement(element)) return;
    const action = effectiveAction(element, index);
    if (action === 'skip') {
      if (inherited !== 'skip') push([element], { kind: 'selector', selector: stableSelector(element) }, 'skip');
      // A manual translate rule inside a skipped area has to stay reachable, so follow the
      // forced path down instead of dropping the subtree.
      for (const child of Array.from(element.children)) {
        if (index.forced.has(child) || index.forcedPaths.has(child)) visit(child, 'skip');
      }
      return;
    }
    const parts = repeatedParts(element);
    if (parts.length > 0) {
      for (const part of parts) {
        push(part.occurrences, part.target, majorityAction(part.occurrences, index), part.repeat);
      }
      return;
    }
    // The page defaults to translating what no rule mentions, so a top-level wrapper with
    // no opinion of its own is a translated region too; below it, only changes of action
    // are regions.
    const isTopLevel = element.parentElement === document.body;
    if (action !== inherited || (isTopLevel && action === 'descend')) {
      push([element], { kind: 'selector', selector: stableSelector(element) }, action);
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
