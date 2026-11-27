import {
  buildRuleIndex,
  collectRegions,
  contextFor,
  effectiveAction,
  findTranslatableUnits,
  isExcludedElement,
  isStructuralSkip,
  needsDecision,
  pageOptOut,
  pageScope,
  pickerScopes,
  stableSelector,
  type PickerScope,
  type RuleIndex,
  type TextUnit,
} from '../lib/dom';
import { applyMarkdown, restoreMarkdown, serializeInline, type MarkdownState } from '../lib/markdown';
import { send } from '../lib/messages';
import { blockSourceLang, isLikelyTargetBlock, normalizeLanguage, refinePageLanguage } from '../lib/languages';
import { pathPattern, skeletonSignature, viewportClass } from '../lib/profile';
import { shouldAutoTranslate, sitePolicyFor, STORAGE_KEY } from '../lib/settings';
import type { RegionAction, RegionInfo, RegionRule, Settings, SiteProfile, Status } from '../lib/types';

let settings: Settings | undefined;
let status: Status = { state: 'idle', translated: 0, total: 0 };
let profile: SiteProfile | null = null;
let pageLang = '';
let failedUnits = 0;
let geminiCalls = 0;
let geminiRegions = 0;

/** What the user asked for. Only an explicit translate request clears `original`. */
let intent: 'auto' | 'original' = 'auto';
/** Bumped by a restore so that in-flight requests stop applying. */
let generation = 0;
let running = false;
let rerun = false;
let rerunForce = false;

let applied: MarkdownState[] = [];
const ownNodes = new Set<Node>();
let observer: MutationObserver | null = null;
let observerTimer: number | undefined;
let lastUrl = currentUrl();
let picker: (() => void) | null = null;

/** The document address ignoring a fragment, which only moves the viewport. */
function currentUrl(): string {
  const url = new URL(location.href);
  url.hash = '';
  return url.href;
}

function setStatus(next: Status): void {
  status = next;
  if (settings?.testMode) {
    document.documentElement.dataset.plamoState = next.state;
    document.documentElement.dataset.plamoStats = JSON.stringify({
      units: next.total,
      translated: next.translated,
      skipped: Math.max(0, next.total - next.translated - failedUnits),
      failed: failedUnits,
      profileHit: Boolean(profile),
      pageLang,
      geminiCalls,
      geminiRegions,
      geminiQuestions: geminiRegions,
      geminiTokens: 0,
      message: next.message ?? '',
    });
  }
}

/** The language sample ignores translated nodes and page chrome, so re-runs see the source. */
function sampleText(): string {
  const scope = pageScope(document);
  const parts: string[] = [];
  const visit = (node: Node): void => {
    if (ownNodes.has(node)) return;
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push((node as Text).data);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    if (isExcludedElement(node as Element) || isStructuralSkip(node as Element)) return;
    for (const child of Array.from(node.childNodes)) visit(child);
  };
  visit(scope);
  return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 2_000);
}

async function ensurePageLanguage(): Promise<string> {
  if (pageLang) return pageLang;
  const sample = sampleText();
  if (sample === '') return '';
  let detected = await send<{ lang?: string; reliable: boolean }>({ type: 'lang:detect', text: sample });
  if ((!detected.lang || !detected.reliable) && settings?.geminiEnabled && settings.geminiApiKey) {
    try {
      const gemini = await send<{ lang?: string; confidence: number }>({ type: 'gemini:detect', text: sample });
      if (gemini.lang && gemini.confidence >= 0.65) detected = { lang: gemini.lang, reliable: true };
    } catch {
      // Keep the local detection.
    }
  }
  pageLang = refinePageLanguage(detected.lang, sample);
  return pageLang;
}

function targetLanguage(): string {
  return normalizeLanguage(settings?.targetLang) ?? settings?.targetLang ?? 'ja';
}

function matchProfile(): Promise<SiteProfile | null> {
  if (profile) return Promise.resolve(profile);
  const signature = skeletonSignature(document);
  return send<SiteProfile | null>({
    type: 'profile:match',
    query: {
      origin: location.origin,
      path: pathPattern(location.href),
      hash: signature.hash,
      features: signature.features,
      viewport: viewportClass(),
    },
  }).then((match) => {
    profile = match;
    return match;
  });
}

async function classifyWithGemini(regions: RegionInfo[]): Promise<{ regions: RegionInfo[]; answered: Set<string> }> {
  const answered = new Set<string>();
  if (!settings?.geminiEnabled || !settings.geminiApiKey) return { regions, answered };
  const decision = regions.filter(needsDecision).slice(0, 30);
  if (decision.length === 0) return { regions, answered };
  let image: string | undefined;
  if (settings.geminiScreenshot) {
    image = await captureFullPage(decision).catch(() => undefined);
  }
  geminiCalls += 1;
  geminiRegions += decision.length;
  const answers = await send<Record<string, { action: RegionAction; confidence: number }>>({
    type: 'gemini:classify',
    image,
    page: { title: document.title, url: location.href, lang: pageLang },
    regions: decision,
    pageLang,
    targetLang: targetLanguage(),
  });
  const merged = regions.map((region) => {
    const answer = answers[region.id];
    if (!answer || answer.confidence < 0.65) return region;
    answered.add(region.id);
    return { ...region, action: answer.action, confidence: answer.confidence };
  });
  return { regions: merged, answered };
}

async function learnProfile(): Promise<SiteProfile | null> {
  if (profile) return profile;
  const signature = skeletonSignature(document);
  const regions = collectRegions(document, buildRuleIndex(document, []));
  const decided = await classifyWithGemini(regions);
  const rules: RegionRule[] = decided.regions
    .filter((region) => decided.answered.has(region.id) && region.action !== 'descend')
    .map((region) => ({
      target: region.target,
      // labels_only is not rendered yet; skipping is safer than changing a tab bar.
      action: region.action === 'labels_only' ? 'skip' : region.action,
      source: 'gemini' as const,
      confidence: region.confidence,
      scope: 'profile' as const,
    }));
  profile = await send<SiteProfile>({
    type: 'profile:save',
    profile: {
      origin: location.origin,
      pathPattern: pathPattern(location.href),
      viewportClass: viewportClass(),
      skeletonHash: signature.hash,
      features: signature.features,
      pageLang,
      regions: rules,
    },
  });
  return profile;
}

function isOwn(node: Node): boolean {
  return ownNodes.has(node);
}

function markOwn(nodes: Node[]): void {
  for (const node of nodes) {
    ownNodes.add(node);
    if (node.nodeType === Node.ELEMENT_NODE) markOwn(Array.from(node.childNodes));
  }
}

function unmarkOwn(nodes: Node[]): void {
  for (const node of nodes) {
    ownNodes.delete(node);
    if (node.nodeType === Node.ELEMENT_NODE) unmarkOwn(Array.from(node.childNodes));
  }
}

function shouldTranslateUnit(unit: TextUnit, target: string): boolean {
  const text = unit.text;
  if (text.length < (settings?.shortTextMin ?? 2)) return false;
  if (!/\p{L}/u.test(text)) return false;
  if (isLikelyTargetBlock(text, target, pageLang)) return false;
  return true;
}

function protectedPredicate(index: RuleIndex): (element: Element) => boolean {
  return (element) => isExcludedElement(element) ||
    (effectiveAction(element, index) === 'skip' && !index.forcedPaths.has(element));
}

async function translateUnit(unit: TextUnit, index: RuleIndex, target: string, runGeneration: number): Promise<boolean> {
  const serialized = serializeInline(unit.nodes, { isProtected: protectedPredicate(index) });
  if (!serialized.ok || serialized.markdown.trim() === '') return false;
  const response = await send<{ text: string }>({
    type: 'translate',
    request: {
      text: serialized.markdown,
      context: contextFor(unit.parent),
      sourceLang: blockSourceLang(unit.text, pageLang),
      targetLang: target,
      form: target === 'ja' ? settings?.form : undefined,
    },
  });
  if (runGeneration !== generation) return false;
  const first = unit.nodes[0];
  if (!first || first.parentNode !== unit.parent) return false;
  const state = applyMarkdown(unit.parent, unit.nodes, response.text, serialized, {
    targetLang: target,
    changeLang: settings?.langChange ?? true,
  });
  if (!state) return false;
  applied.push(state);
  ownNodes.add(state.anchor);
  markOwn(state.inserted);
  markOwn(unit.nodes);
  return true;
}

async function translatePass(): Promise<void> {
  if (!settings) return;
  const target = targetLanguage();
  const rules = profile?.regions ?? [];
  const index = buildRuleIndex(document, rules);
  const units = findTranslatableUnits(document, rules, { isOwn })
    .filter((unit) => shouldTranslateUnit(unit, target));
  failedUnits = 0;
  if (units.length === 0) {
    if (applied.length === 0) {
      const pageIsTarget = Boolean(pageLang) && pageLang === target;
      setStatus({
        state: pageIsTarget ? 'already-target' : 'idle',
        translated: 0,
        total: 0,
        message: pageIsTarget ? 'このページは翻訳先の言語です' : '翻訳できるテキストがありません',
      });
    } else {
      setStatus({ state: 'done', translated: applied.length, total: applied.length });
    }
    return;
  }

  let done = 0;
  let cursor = 0;
  const runGeneration = generation;
  setStatus({ state: 'translating', translated: 0, total: units.length });
  const workers = Array.from({ length: Math.max(1, Math.min(4, settings.concurrency)) }, async () => {
    for (;;) {
      const queueIndex = cursor;
      cursor += 1;
      if (queueIndex >= units.length) return;
      if (runGeneration !== generation || intent === 'original') return;
      const unit = units[queueIndex];
      if (!unit) return;
      let ok = false;
      try {
        ok = await translateUnit(unit, index, target, runGeneration);
      } catch {
        ok = false;
      }
      if (ok) done += 1;
      else failedUnits += 1;
      if (runGeneration !== generation) return;
      setStatus({
        state: 'translating',
        translated: done,
        total: units.length,
        message: failedUnits > 0 ? `${failedUnits} 件を翻訳できませんでした` : undefined,
      });
    }
  });
  await Promise.all(workers);
  if (runGeneration !== generation) return;
  setStatus({
    state: 'done',
    translated: done,
    total: units.length,
    message: failedUnits > 0 ? `${failedUnits} 件を翻訳できませんでした` : undefined,
  });
}

async function start(force = false): Promise<void> {
  if (intent === 'original' && !force) return;
  if (running) {
    rerun = true;
    rerunForce = rerunForce || force;
    return;
  }
  running = true;
  try {
    settings = await send<Settings>({ type: 'settings:get' });
    if (!force && !shouldAutoTranslate(settings, location.origin)) {
      setStatus({
        state: 'idle',
        translated: 0,
        total: 0,
        message: sitePolicyFor(settings, location.origin) === 'never' ? 'このサイトは翻訳しない設定です' : '自動翻訳はオフです',
      });
      return;
    }
    if (!force && pageOptOut(document)) {
      setStatus({ state: 'idle', translated: 0, total: 0, message: 'このページは翻訳しない設定です' });
      return;
    }
    await ensurePageLanguage();
    if (!profile) {
      const matched = await matchProfile();
      if (!matched && findTranslatableUnits(document, [], { isOwn }).length > 0) await learnProfile();
    }
    if (intent === 'original') return;
    await translatePass();
    startObserver();
  } catch (error) {
    setStatus({ state: 'error', translated: 0, total: 0, message: error instanceof Error ? error.message : String(error) });
  } finally {
    running = false;
    if (rerun) {
      rerun = false;
      const nextForce = rerunForce;
      rerunForce = false;
      void start(nextForce);
    }
  }
}

function restoreAll(): void {
  intent = 'original';
  generation += 1;
  stopObserver();
  for (let index = applied.length - 1; index >= 0; index -= 1) {
    const state = applied[index];
    if (!state) continue;
    if (state.parent.isConnected) restoreMarkdown(state);
    unmarkOwn(state.originalNodes);
    unmarkOwn(state.inserted);
  }
  applied = [];
  failedUnits = 0;
  setStatus({ state: 'idle', translated: 0, total: 0 });
}

function translateNow(): void {
  intent = 'auto';
  void start(true);
}

function isOwnRecord(record: MutationRecord): boolean {
  // We never rewrite text in place, so a character change is always the page's.
  if (record.type === 'characterData') return false;
  if (record.type === 'attributes') return ownNodes.has(record.target);
  const nodes = [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)];
  return nodes.length > 0 && nodes.every((node) => ownNodes.has(node));
}

function schedulePass(delay = 600): void {
  if (observerTimer !== undefined) window.clearTimeout(observerTimer);
  observerTimer = window.setTimeout(() => {
    observerTimer = undefined;
    void start(false);
  }, delay);
}

function startObserver(): void {
  if (observer || !document.body) return;
  observer = new MutationObserver((records) => {
    if (intent === 'original') return;
    if (records.some((record) => !isOwnRecord(record))) schedulePass();
  });
  // Panels and menus are revealed by attributes (a class, `hidden`, `aria-hidden`), not by
  // inserted nodes, and a revealed block would otherwise keep its source language.
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'open'],
  });
}

function stopObserver(): void {
  observer?.disconnect();
  observer = null;
  if (observerTimer !== undefined) {
    window.clearTimeout(observerTimer);
    observerTimer = undefined;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function loadImage(src: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = src;
  await image.decode();
  return image;
}

async function captureFullPage(regions: RegionInfo[]): Promise<string | undefined> {
  const viewportHeight = Math.max(400, window.innerHeight);
  const pageHeight = Math.max(viewportHeight, document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0);
  const fullHeight = Math.min(12_000, pageHeight);
  const startY = window.scrollY;
  const fixed = Array.from(document.querySelectorAll<HTMLElement>('*')).filter((element) => {
    const style = getComputedStyle(element);
    return style.position === 'fixed' || style.position === 'sticky';
  });
  const originalVisibility = fixed.map((element) => element.style.visibility);
  const shots: Array<{ image: string; y: number }> = [];
  try {
    let y = 0;
    for (;;) {
      window.scrollTo(0, y);
      await delay(140);
      const actualY = window.scrollY;
      const shot = await send<{ image: string }>({ type: 'capture:visible' });
      shots.push({ image: shot.image, y: actualY });
      if (shots.length === 1) fixed.forEach((element) => { element.style.visibility = 'hidden'; });
      if (actualY + viewportHeight >= fullHeight - 1 || shots.length >= 40) break;
      const next = actualY + viewportHeight - 80;
      if (next <= actualY) break;
      y = next;
    }
  } finally {
    fixed.forEach((element, index) => { element.style.visibility = originalVisibility[index] ?? ''; });
    window.scrollTo(0, startY);
  }
  if (shots.length === 0) return undefined;

  const images = await Promise.all(shots.map((shot) => loadImage(shot.image)));
  const first = images[0];
  if (!first) return undefined;
  const scale = first.width / Math.max(1, window.innerWidth);
  const canvasHeight = Math.max(...images.map((image, index) => (shots[index]?.y ?? 0) * scale + image.height));
  const canvas = document.createElement('canvas');
  canvas.width = first.width;
  canvas.height = Math.max(1, Math.min(12_000, canvasHeight));
  const context = canvas.getContext('2d');
  if (!context) return undefined;
  images.forEach((image, index) => {
    const top = (shots[index]?.y ?? 0) * scale;
    context.drawImage(image, 0, top, image.width, image.height);
  });

  context.lineWidth = Math.max(2, Math.round(2 * scale));
  context.strokeStyle = '#e11d48';
  context.font = `${Math.round(16 * scale)}px Segoe UI, Arial`;
  context.textBaseline = 'top';
  for (const region of regions) {
    // Every occurrence of a repeated part carries the same label, so a column or "the
    // date of each entry" reads as one region. The label sits inside the top-right corner:
    // adjacent cells leave no room outside the box, and text starts at the left.
    const label = region.id.toUpperCase();
    const labelWidth = context.measureText(label).width + 8 * scale;
    for (const [x, top, width, boxHeight] of region.boxes) {
      const pageTop = (top + startY) * scale;
      const right = (x + width) * scale;
      context.strokeRect(x * scale, pageTop, width * scale, boxHeight * scale);
      context.fillStyle = '#e11d48';
      context.fillRect(right - labelWidth, pageTop, labelWidth, 22 * scale);
      context.fillStyle = '#fff';
      context.fillText(label, right - labelWidth + 4 * scale, pageTop + 3 * scale);
    }
  }

  const maxWidth = 1_280;
  const maxHeight = 6_000;
  const ratio = Math.min(1, maxWidth / canvas.width, maxHeight / canvas.height);
  if (ratio < 1) {
    const scaled = document.createElement('canvas');
    scaled.width = Math.max(1, Math.round(canvas.width * ratio));
    scaled.height = Math.max(1, Math.round(canvas.height * ratio));
    scaled.getContext('2d')?.drawImage(canvas, 0, 0, scaled.width, scaled.height);
    return scaled.toDataURL('image/jpeg', 0.82);
  }
  return canvas.toDataURL('image/jpeg', 0.82);
}

function startPicker(): void {
  if (picker) return;
  const host = document.createElement('div');
  host.dataset.plamoOwn = 'true';
  host.setAttribute('translate', 'no');
  host.className = 'notranslate';
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      #outline{position:fixed;border:3px solid #e11d48;background:rgba(225,29,72,.08);display:none;pointer-events:none}
      #tag{position:fixed;background:#e11d48;color:#fff;font:600 12px/1.4 Segoe UI,Arial;padding:3px 7px;border-radius:3px;display:none;pointer-events:none;max-width:60vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .scope{position:fixed;border:2px dashed #e11d48;background:rgba(225,29,72,.12);pointer-events:none}
      #bar{position:fixed;display:none;flex-direction:column;gap:6px;background:#111827;padding:6px;border-radius:8px;pointer-events:auto;box-shadow:0 8px 30px rgba(0,0,0,.35)}
      .row{display:flex;gap:6px}
      button{border:0;border-radius:5px;padding:7px 10px;font:600 12px Segoe UI,Arial;cursor:pointer;background:#e5e7eb;color:#111827}
      button.primary{background:#e11d48;color:#fff}button.ghost{background:#374151;color:#fff}
      button[data-scope]{background:#374151;color:#d1d5db}button[data-scope][aria-pressed="true"]{background:#f9fafb;color:#111827}
    </style>
    <div id="outline"></div><div id="tag"></div><div id="scopes"></div><div id="bar">
      <div class="row" id="scope-buttons"></div>
      <div class="row">
        <button data-action="translate" class="primary">翻訳する</button>
        <button data-action="skip" class="ghost">翻訳しない</button>
        <button data-action="cancel">キャンセル</button>
      </div>
    </div>`;
  document.documentElement.appendChild(host);
  const outline = shadow.querySelector<HTMLElement>('#outline')!;
  const tag = shadow.querySelector<HTMLElement>('#tag')!;
  const bar = shadow.querySelector<HTMLElement>('#bar')!;
  const scopeLayer = shadow.querySelector<HTMLElement>('#scopes')!;
  const scopeButtons = shadow.querySelector<HTMLElement>('#scope-buttons')!;
  let current: Element | null = null;
  let scopes: Array<PickerScope> = [];
  let chosen: PickerScope | null = null;

  const choose = (scope: PickerScope): void => {
    chosen = scope;
    for (const button of Array.from(scopeButtons.children)) {
      button.setAttribute('aria-pressed', String((button as HTMLElement).dataset.scope === scope.id));
    }
    scopeLayer.replaceChildren(...scope.elements.map((element) => {
      const rect = element.getBoundingClientRect();
      const box = document.createElement('div');
      box.className = 'scope';
      box.style.cssText = `left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px`;
      return box;
    }));
  };

  const onMove = (event: MouseEvent): void => {
    if (chosen) return;
    const element = document.elementFromPoint(event.clientX, event.clientY);
    if (!element || host.contains(element)) return;
    current = element;
    const rect = element.getBoundingClientRect();
    outline.style.display = 'block';
    outline.style.left = `${rect.left}px`;
    outline.style.top = `${rect.top}px`;
    outline.style.width = `${rect.width}px`;
    outline.style.height = `${rect.height}px`;
    tag.style.display = 'block';
    tag.style.left = `${Math.max(4, rect.left)}px`;
    tag.style.top = `${Math.max(4, rect.top - 24)}px`;
    tag.textContent = `${element.localName}${element.id ? `#${element.id}` : ''} — ${stableSelector(element)}`;
  };
  const onClick = (event: MouseEvent): void => {
    if (event.composedPath().includes(host)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (chosen || !current || host.contains(current)) return;
    scopes = pickerScopes(current);
    scopeButtons.replaceChildren(...scopes.map((scope) => {
      const button = document.createElement('button');
      button.dataset.scope = scope.id;
      button.textContent = scope.label;
      return button;
    }));
    scopeButtons.hidden = scopes.length < 2;
    choose(scopes[0]!);
    outline.style.display = 'none';
    const rect = current.getBoundingClientRect();
    bar.style.display = 'flex';
    bar.style.left = `${Math.max(8, Math.min(window.innerWidth - 360, rect.left))}px`;
    bar.style.top = `${Math.max(8, Math.min(window.innerHeight - 100, rect.top + 8))}px`;
  };
  const cleanup = (): void => {
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
    host.remove();
    picker = null;
  };
  scopeButtons.addEventListener('click', (event) => {
    event.stopPropagation();
    const id = (event.target as Element).closest<HTMLButtonElement>('button[data-scope]')?.dataset.scope;
    const scope = scopes.find((candidate) => candidate.id === id);
    if (scope) choose(scope);
  });
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') cleanup();
  };
  bar.addEventListener('click', async (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>('button[data-action]');
    if (!button) return;
    event.stopPropagation();
    const action = button.dataset.action;
    if (action === 'cancel') {
      cleanup();
      return;
    }
    if (!chosen || (action !== 'translate' && action !== 'skip')) {
      cleanup();
      return;
    }
    const target = chosen.target;
    cleanup();
    const currentProfile = profile ?? await learnProfile();
    if (!currentProfile) return;
    const rule: RegionRule = {
      target,
      action,
      source: 'manual',
      confidence: 1,
      scope: 'profile',
    };
    await send({ type: 'profile:saveRule', profileId: currentProfile.id, rule });
    currentProfile.regions.unshift(rule);
    // Re-resolve the rules against the current DOM, then translate what is left.
    if (intent === 'original') intent = 'auto';
    void start(true);
  });
  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey, true);
  picker = cleanup;
}

browser.runtime.onMessage.addListener((message: { type?: string }) => {
  if (message?.type === 'ui:toggle') {
    if (intent === 'original') translateNow();
    else restoreAll();
    return Promise.resolve({ ok: true });
  }
  if (message?.type === 'ui:translate') {
    translateNow();
    return Promise.resolve({ ok: true });
  }
  if (message?.type === 'ui:restore') {
    restoreAll();
    return Promise.resolve({ ok: true });
  }
  if (message?.type === 'ui:pick') {
    startPicker();
    return Promise.resolve({ ok: true });
  }
  if (message?.type === 'ui:status') return Promise.resolve(status);
  return undefined;
});

async function applySettingsChange(): Promise<void> {
  const previousPolicy = settings ? sitePolicyFor(settings, location.origin) : undefined;
  try {
    settings = await send<Settings>({ type: 'settings:get' });
  } catch {
    return;
  }
  const policy = sitePolicyFor(settings, location.origin);
  if (policy === 'never') {
    if (previousPolicy !== 'never') {
      restoreAll();
      setStatus({ state: 'idle', translated: 0, total: 0, message: 'このサイトは翻訳しない設定です' });
    }
    return;
  }
  if (previousPolicy === 'never') intent = 'auto';
  void start(false);
}

browser.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[STORAGE_KEY]) {
    void applySettingsChange();
  }
});

window.setInterval(() => {
  const url = currentUrl();
  if (url === lastUrl) return;
  lastUrl = url;
  // A single-page navigation keeps the document, so the translated units stay restorable.
  // The next route can be in another language, so the page language is detected again.
  profile = null;
  pageLang = '';
  failedUnits = 0;
  if (intent === 'original') return;
  void start(false);
}, 1_000);

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  // Only top-level documents and same-origin frames are translated; cross-origin ad and
  // embed frames keep their own language and must not be rewritten by us.
  allFrames: true,
  matchAboutBlank: true,
  runAt: 'document_idle',
  main() {
    if (!isSameOriginFrame()) return;
    void start(false);
  },
});

function isSameOriginFrame(): boolean {
  try {
    return window.top === null || window.top.location.origin === location.origin;
  } catch {
    return false;
  }
}
