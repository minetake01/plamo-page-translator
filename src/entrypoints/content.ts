import {
  buildPageContext,
  buildRuleIndex,
  collectPreviewRegions,
  collectRegions,
  contextFor,
  effectiveAction,
  findTranslatableUnits,
  findTranslatableUnitsInRoots,
  hasTranslatableUnits,
  isExcludedElement,
  isStructuralSkip,
  needsDecision,
  pageOptOut,
  pageScope,
  pickerScopes,
  resolveTarget,
  ruleResolutionRate,
  stableSelector,
  targetKey,
  type PageContext,
  type RuleIndex,
  type TextUnit,
} from '../lib/dom';
import { applyMarkdown, restoreMarkdown, serializeInline, type MarkdownState } from '../lib/markdown';
import { send } from '../lib/messages';
import {
  blockSourceLang,
  isLikelyTargetBlock,
  normalizeLanguage,
  refinePageLanguage,
  sameLanguage,
  unambiguousScriptLanguage,
} from '../lib/languages';
import { pathPattern, skeletonSignature, viewportClass, type ProfileMatchResult, type Signature } from '../lib/profile';
import { shouldAutoTranslate, sitePolicyFor, STORAGE_KEY } from '../lib/settings';
import type {
  RegionAction,
  RegionInfo,
  RegionRule,
  RegionTarget,
  Settings,
  SiteProfile,
  Status,
} from '../lib/types';

interface QueueEntry {
  unit: TextUnit;
  distance: number;
}

interface NavigationLike {
  addEventListener?: (type: string, listener: () => void) => void;
}

const VIEWPORT_BUFFER_TOP = -400;
const VIEWPORT_BUFFER_BOTTOM = 800;
const MAX_PENDING_ROOTS = 64;
const PROTECTED_MUTATION_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'canvas']);

let settings: Settings | undefined;
let status: Status = { state: 'idle', translated: 0, total: 0, failed: 0 };
let profile: SiteProfile | null = null;
let pageLang = '';
let failedUnits = 0;
let geminiCalls = 0;
let geminiRegions = 0;

/**
 * What the user asked for in this document. `manual` is a page that declares the target
 * language but that the user has turned translation on for; `auto` follows the settings and
 * the page's own declaration; `source` means the original is showing.
 */
let mode: 'auto' | 'manual' | 'source' = 'auto';
/** Bumped by a restore so that in-flight requests stop applying. */
let generation = 0;
let running = false;
let rerun = false;
let rerunForce = false;
let deferredStart = false;

let applied: MarkdownState[] = [];
const ownNodes = new Set<Node>();

let activeQueue: QueueEntry[] = [];
const deferredByTarget = new Map<Element, TextUnit[]>();
let intersectionObserver: IntersectionObserver | null = null;
let queuedAnchors = new WeakSet<Node>();
const failedAnchors = new Set<Node>();
let activeWorkers = 0;
const drainResolvers: Array<() => void> = [];
let currentIndex: RuleIndex | null = null;
let currentPageContext: PageContext | null = null;

let observer: MutationObserver | null = null;
let observerTimer: number | undefined;
let clickNavTimer: number | undefined;
const pendingRoots = new Set<Element>();
let pendingFullRescan = false;

let lastUrl = currentUrl();
let regionEditor: { close: () => void; refresh: () => void } | null = null;

/** The document address ignoring a fragment, which only moves the viewport. */
function currentUrl(): string {
  const url = new URL(location.href);
  url.hash = '';
  return url.href;
}

function isSourceMode(): boolean {
  return mode === 'source';
}

/** Everything but the failure count, which always follows `failedUnits`. */
type StatusUpdate = Omit<Status, 'failed'>;

function pruneFailedAnchors(): number {
  for (const anchor of failedAnchors) {
    if (!anchor.isConnected || ownNodes.has(anchor)) {
      failedAnchors.delete(anchor);
    }
  }
  failedUnits = failedAnchors.size;
  return failedUnits;
}

/**
 * `failedUnits` is the only record of what a retry would attempt again, so the status takes its
 * count from there instead of from each call site: a site that passed its own count could offer
 * a retry for work the page no longer has.
 */
function setStatus(next: StatusUpdate): void {
  status = { ...next, failed: failedUnits };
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

function updateProgressStatus(stateOverride?: Status['state']): void {
  const failed = pruneFailedAnchors();
  const translated = applied.length;
  const remaining = activeQueue.length + activeWorkers;
  if (stateOverride === 'translating' || remaining > 0) {
    setStatus({
      state: 'translating',
      translated,
      total: translated + remaining + failed,
      message: failed > 0 ? `${failed} 件を翻訳できませんでした` : undefined,
    });
    return;
  }
  if (translated === 0 && deferredByTarget.size === 0 && failed === 0) {
    const target = targetLanguage();
    const pageIsTarget = Boolean(pageLang) && pageLang === target;
    setStatus({
      state: pageIsTarget ? 'already-target' : 'idle',
      translated: 0,
      total: 0,
      message: pageIsTarget ? 'このページは翻訳先の言語です' : '翻訳できるテキストがありません',
    });
    return;
  }
  setStatus({
    state: 'done',
    translated,
    total: translated + failed,
    message: failed > 0 ? `${failed} 件を翻訳できませんでした` : undefined,
  });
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
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child);
  };
  visit(scope);
  return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 2_000);
}

async function ensurePageLanguage(): Promise<string> {
  if (pageLang) return pageLang;
  const sample = sampleText();
  if (sample === '') return '';
  let detected = await send<{ lang?: string; reliable: boolean }>({ type: 'lang:detect', text: sample });
  if (!detected.lang || !detected.reliable) {
    const scriptLang = unambiguousScriptLanguage(sample);
    if (
      scriptLang &&
      (!detected.lang ||
        detected.lang === scriptLang ||
        (scriptLang === 'ja' && (detected.lang === 'zh-hans' || detected.lang === 'zh-hant')))
    ) {
      detected = { lang: scriptLang, reliable: true };
    } else if (settings?.geminiEnabled && settings.geminiApiKey) {
      try {
        const gemini = await send<{ lang?: string; confidence: number }>({ type: 'gemini:detect', text: sample });
        if (gemini.lang && gemini.confidence >= 0.65) detected = { lang: gemini.lang, reliable: true };
      } catch {
        // Keep the local detection.
      }
    }
  }
  pageLang = refinePageLanguage(detected.lang, sample);
  return pageLang;
}

function targetLanguage(): string {
  return normalizeLanguage(settings?.targetLang) ?? settings?.targetLang ?? 'ja';
}

async function matchProfile(signature: Signature): Promise<SiteProfile | null> {
  if (profile) return profile;
  const result = await send<ProfileMatchResult>({
    type: 'profile:match',
    query: {
      origin: location.origin,
      path: pathPattern(location.href),
      hash: signature.hash,
      features: signature.features,
      viewport: viewportClass(),
    },
  });
  if (result.exact) {
    profile = result.exact;
    return profile;
  }
  for (const candidate of result.fallbacks) {
    if (ruleResolutionRate(document, candidate.regions) >= 0.7) {
      profile = candidate;
      void send({ type: 'profile:hit', profileId: candidate.id }).catch(() => undefined);
      return profile;
    }
  }
  return null;
}

async function classifyWithGemini(regions: RegionInfo[]): Promise<{ regions: RegionInfo[]; answered: Set<string> }> {
  const answered = new Set<string>();
  if (!settings?.geminiEnabled || !settings.geminiApiKey) return { regions, answered };
  const decision = regions.filter(needsDecision).slice(0, 30);
  if (decision.length === 0) return { regions, answered };
  geminiCalls += 1;
  geminiRegions += decision.length;
  const viewport = settings.geminiScreenshot && window === window.top
    ? { width: window.innerWidth, height: window.innerHeight }
    : undefined;
  const answers = await send<Record<string, { action: RegionAction; confidence: number }>>({
    type: 'gemini:classify',
    viewport,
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

async function learnProfile(signature: Signature = skeletonSignature(document)): Promise<SiteProfile | null> {
  if (profile) return profile;
  let rules: RegionRule[] = [];
  if (settings?.geminiEnabled && settings.geminiApiKey) {
    const regions = collectRegions(document, buildRuleIndex(document, []));
    const decided = await classifyWithGemini(regions);
    rules = decided.regions
      .filter((region) => decided.answered.has(region.id))
      .map((region) => ({
        target: region.target,
        action: region.action === 'translate' ? 'translate' : 'skip',
        source: 'gemini' as const,
        confidence: region.confidence,
        scope: 'profile' as const,
      }));
  }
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
  currentPageContext ??= buildPageContext(document);
  const response = await send<{ text: string }>({
    type: 'translate',
    request: {
      text: serialized.markdown,
      context: contextFor(unit.parent, currentPageContext),
      sourceLang: blockSourceLang(unit.text, pageLang),
      targetLang: target,
      form: target === 'ja' ? settings?.form : undefined,
    },
  });
  if (runGeneration !== generation || mode === 'source') return false;
  const first = unit.nodes[0];
  if (!first || first.parentNode !== unit.parent) return false;
  const state = applyMarkdown(unit.parent, unit.nodes, response.text, serialized, {
    targetLang: target,
    changeLang: settings?.langChange ?? true,
  });
  if (!state) return false;
  failedAnchors.delete(first);
  applied.push(state);
  ownNodes.add(state.anchor);
  markOwn(state.inserted);
  markOwn(unit.nodes);
  return true;
}

function observeTargetFor(unit: TextUnit): Element | null {
  let candidate: Element | null = unit.parent;
  if (candidate && getComputedStyle(candidate).display === 'contents') {
    const elementChild = unit.nodes.find((node): node is Element => node.nodeType === Node.ELEMENT_NODE);
    if (elementChild && getComputedStyle(elementChild).display !== 'contents') {
      candidate = elementChild;
    } else {
      let ancestor: Element | null = candidate.parentElement;
      while (ancestor && ancestor !== document.body && getComputedStyle(ancestor).display === 'contents') {
        ancestor = ancestor.parentElement;
      }
      candidate = ancestor;
    }
  }
  return candidate;
}

function ensureIntersectionObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null;
  if (intersectionObserver) return intersectionObserver;
  intersectionObserver = new IntersectionObserver(
    (entries) => {
      if (mode === 'source') return;
      const revealed: TextUnit[] = [];
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const target = entry.target;
        intersectionObserver?.unobserve(target);
        const units = deferredByTarget.get(target);
        if (!units) continue;
        deferredByTarget.delete(target);
        for (const unit of units) {
          const first = unit.nodes[0];
          if (first) queuedAnchors.delete(first);
          if (!first || first.parentNode !== unit.parent || ownNodes.has(first)) continue;
          revealed.push(unit);
        }
      }
      if (revealed.length === 0) return;
      enqueueUnits(revealed);
      if (document.visibilityState === 'visible') pumpWorkers();
    },
    { rootMargin: `${-VIEWPORT_BUFFER_TOP}px 0px ${VIEWPORT_BUFFER_BOTTOM}px 0px` },
  );
  return intersectionObserver;
}

function clearTranslationQueue(clearFailed = true): void {
  activeQueue = [];
  deferredByTarget.clear();
  intersectionObserver?.disconnect();
  queuedAnchors = new WeakSet<Node>();
  if (clearFailed) {
    failedAnchors.clear();
    failedUnits = 0;
  }
}

function enqueueUnits(units: TextUnit[]): void {
  const ready: Array<{ unit: TextUnit; first: Node; target: Element | null }> = [];
  const targets = new Set<Element>();
  for (const unit of units) {
    const first = unit.nodes[0];
    if (!first || !first.isConnected || first.parentNode !== unit.parent) continue;
    if (ownNodes.has(first) || queuedAnchors.has(first) || failedAnchors.has(first)) continue;
    const target = observeTargetFor(unit);
    if (target) targets.add(target);
    ready.push({ unit, first, target });
  }
  if (ready.length === 0) return;

  const rects = new Map<Element, DOMRect>();
  for (const target of targets) {
    rects.set(target, target.getBoundingClientRect());
  }

  const viewportHeight = Math.max(400, window.innerHeight || 900);
  const io = ensureIntersectionObserver();

  for (const { unit, first, target } of ready) {
    const rect = target ? rects.get(target) : undefined;
    const measurable = Boolean(rect && (rect.width > 0 || rect.height > 0));
    if (io && target && measurable && rect && (rect.bottom < VIEWPORT_BUFFER_TOP || rect.top > viewportHeight + VIEWPORT_BUFFER_BOTTOM)) {
      let bucket = deferredByTarget.get(target);
      if (!bucket) {
        bucket = [];
        deferredByTarget.set(target, bucket);
        io.observe(target);
      }
      bucket.push(unit);
      queuedAnchors.add(first);
      continue;
    }

    let distance = viewportHeight;
    if (rect && measurable) {
      if (rect.bottom >= 0 && rect.top <= viewportHeight) {
        distance = Math.max(0, rect.top);
      } else {
        distance = viewportHeight + (rect.top > viewportHeight ? rect.top - viewportHeight : -rect.bottom);
      }
    }
    activeQueue.push({ unit, distance });
    queuedAnchors.add(first);
  }

  if (activeQueue.length > 1) {
    activeQueue.sort((a, b) => a.distance - b.distance);
  }
}

function waitForActiveDrain(): Promise<void> {
  if (activeQueue.length === 0 && activeWorkers === 0) return Promise.resolve();
  return new Promise((resolve) => {
    drainResolvers.push(resolve);
  });
}

async function runWorker(): Promise<void> {
  try {
    for (;;) {
      if (isSourceMode() || document.visibilityState !== 'visible') break;
      const next = activeQueue.shift();
      if (!next) break;
      const unit = next.unit;
      const first = unit.nodes[0];
      if (first) queuedAnchors.delete(first);
      if (!first || first.parentNode !== unit.parent || ownNodes.has(first)) continue;
      const runGeneration = generation;
      let ok = false;
      try {
        const index = currentIndex ?? buildRuleIndex(document, profile?.regions ?? []);
        currentIndex = index;
        ok = await translateUnit(unit, index, targetLanguage(), runGeneration);
      } catch {
        ok = false;
      }
      if (!ok && runGeneration === generation && !isSourceMode()) {
        if (first.isConnected && !ownNodes.has(first)) {
          failedAnchors.add(first);
        }
      }
      if (runGeneration !== generation) continue;
      updateProgressStatus('translating');
    }
  } finally {
    activeWorkers -= 1;
    if (activeWorkers === 0) {
      if (!isSourceMode()) updateProgressStatus();
      const resolvers = drainResolvers.splice(0);
      for (const resolve of resolvers) resolve();
    }
  }
}

function pumpWorkers(): void {
  if (mode === 'source' || document.visibilityState !== 'visible') return;
  const limit = Math.max(1, Math.min(4, settings?.concurrency ?? 2));
  if (activeQueue.length === 0) {
    if (activeWorkers === 0) updateProgressStatus();
    return;
  }
  updateProgressStatus('translating');
  while (activeWorkers < limit && activeQueue.length > 0) {
    activeWorkers += 1;
    void runWorker();
  }
}

async function translatePass(preScannedUnits?: TextUnit[]): Promise<void> {
  if (!settings) return;
  const target = targetLanguage();
  const rules = profile?.regions ?? [];
  const index = buildRuleIndex(document, rules);
  currentIndex = index;
  currentPageContext = buildPageContext(document);
  const units = preScannedUnits ?? findTranslatableUnits(document, rules, { isOwn, index })
    .filter((unit) => shouldTranslateUnit(unit, target));

  enqueueUnits(units);
  if (activeQueue.length === 0 && activeWorkers === 0) {
    updateProgressStatus();
    return;
  }
  pumpWorkers();
  await waitForActiveDrain();
}

/** The page declares itself to be in the language we would translate it into. */
function declaresTargetLanguage(): boolean {
  return sameLanguage(document.documentElement.lang, targetLanguage());
}

/**
 * The status to show instead of translating. A page that declares the target language stays
 * in the source until the user asks for it, so browsing in your own language does not
 * translate the foreign text a page quotes. An explicit site policy still wins.
 */
function blockedStatus(current: Settings): StatusUpdate | undefined {
  const policy = sitePolicyFor(current, location.origin);
  if (policy === 'never') {
    return { state: 'idle', translated: 0, total: 0, message: 'このサイトは翻訳しない設定です' };
  }
  if (!shouldAutoTranslate(current, location.origin)) {
    return { state: 'idle', translated: 0, total: 0, message: '自動翻訳はオフです' };
  }
  if (pageOptOut(document)) {
    return { state: 'idle', translated: 0, total: 0, message: 'このページは翻訳しない設定です' };
  }
  if (policy !== 'always' && declaresTargetLanguage()) {
    return { state: 'already-target', translated: 0, total: 0, message: 'このページは翻訳先の言語です。「翻訳する」で翻訳できます' };
  }
  return undefined;
}

async function start(force = false): Promise<void> {
  if (mode === 'source' && !force) return;
  if (!force && document.visibilityState !== 'visible') {
    deferredStart = true;
    return;
  }
  if (running) {
    rerun = true;
    rerunForce = rerunForce || force;
    return;
  }
  deferredStart = false;
  running = true;
  try {
    settings = await send<Settings>({ type: 'settings:get' });
    if (!force && mode === 'auto') {
      const blocked = blockedStatus(settings);
      if (blocked) {
        setStatus(blocked);
        return;
      }
    }
    await ensurePageLanguage();
    let initialUnits: TextUnit[] | undefined;
    if (!profile) {
      const signature = skeletonSignature(document);
      const matched = await matchProfile(signature);
      if (!matched) {
        const target = targetLanguage();
        if (settings.geminiEnabled && settings.geminiApiKey) {
          if (hasTranslatableUnits(document, [], { isOwn }, (unit) => shouldTranslateUnit(unit, target))) {
            await learnProfile(signature);
          }
        } else {
          const emptyIndex = buildRuleIndex(document, []);
          const scanned = findTranslatableUnits(document, [], { isOwn, index: emptyIndex })
            .filter((unit) => shouldTranslateUnit(unit, target));
          if (scanned.length > 0) {
            await learnProfile(signature);
          }
          initialUnits = scanned;
        }
      }
    }
    if (isSourceMode()) return;
    await translatePass(initialUnits);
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
    } else if (!isSourceMode() && document.visibilityState === 'visible' && (pendingFullRescan || pendingRoots.size > 0)) {
      scheduleMutationFlush(50);
    }
  }
}

function restoreAll(): void {
  mode = 'source';
  generation += 1;
  deferredStart = false;
  pendingRoots.clear();
  pendingFullRescan = false;
  stopObserver();
  clearTranslationQueue(true);
  for (let index = applied.length - 1; index >= 0; index -= 1) {
    const state = applied[index];
    if (!state) continue;
    if (state.parent.isConnected) restoreMarkdown(state);
    unmarkOwn(state.originalNodes);
    unmarkOwn(state.inserted);
  }
  applied = [];
  setStatus({ state: 'idle', translated: 0, total: 0 });
  regionEditor?.refresh();
}

function translateNow(): void {
  mode = 'manual';
  void start(true);
}

/**
 * Runs the pass again for the units it left behind. A translated unit is marked as ours and is
 * never collected again, so the same pass retries exactly the failures: nothing is requested
 * twice and no page decision changes.
 */
function retryFailed(): void {
  if (mode === 'source' || pruneFailedAnchors() === 0) return;
  failedAnchors.clear();
  failedUnits = 0;
  void start(true);
}

/**
 * Restores every translated run that touches `target`, so a changed rule is applied from
 * the source. An inline target is usually part of a larger run, so the run has to be
 * rebuilt even when only a piece of it is inside the region.
 */
function restoreAround(target: RegionTarget): void {
  let elements: Element[];
  try {
    elements = resolveTarget(document, target);
  } catch {
    return;
  }
  if (elements.length === 0) return;
  const touches = (state: MarkdownState): boolean => elements.some(
    (element) => element === state.parent || element.contains(state.parent) || state.parent.contains(element),
  );
  const remaining: MarkdownState[] = [];
  for (const state of applied) {
    if (!touches(state)) {
      remaining.push(state);
      continue;
    }
    if (state.parent.isConnected) restoreMarkdown(state);
    unmarkOwn(state.originalNodes);
    unmarkOwn(state.inserted);
  }
  applied = remaining;
}

/**
 * Saves a manual region decision and re-applies it to the page. Turning a region off
 * restores what it already replaced, and turning one on reaches text that an earlier run
 * had replaced but a structural rule would otherwise keep skipping.
 */
async function applyManualAction(target: RegionTarget, action: 'translate' | 'skip'): Promise<void> {
  const currentProfile = profile ?? await learnProfile();
  if (!currentProfile) throw new Error('構造プロファイルを作成できませんでした');
  const rule: RegionRule = { target, action, source: 'manual', confidence: 1, scope: 'profile' };
  await send({ type: 'profile:saveRule', profileId: currentProfile.id, rule });
  const existing = currentProfile.regions.findIndex(
    (candidate) => targetKey(candidate.target) === targetKey(rule.target) && candidate.scope === rule.scope,
  );
  if (existing >= 0) currentProfile.regions[existing] = rule;
  else currentProfile.regions.unshift(rule);
  // Changing a region is an explicit request to translate this page.
  mode = 'manual';
  // In-flight translations carry the old rules and must not land on the rebuilt runs.
  generation += 1;
  clearTranslationQueue(false);
  restoreAround(target);
  void start(true);
}

/**
 * One page-level editor for both seeing and changing the regions. Every region is outlined
 * (solid rose = translated, dashed slate = left alone); hovering the page labels the element
 * under the pointer, and clicking it offers that element, the region around it, the same part
 * of every item, or a table column, followed by translate/skip. The highlight belongs to the
 * page, so it goes away when the pointer reaches the bar or leaves the document. The outlines
 * follow scrolling and reflow, and the editor stays open so several decisions can be made in
 * a row.
 */
function startRegionEditor(): void {
  if (regionEditor) {
    regionEditor.refresh();
    return;
  }
  const host = document.createElement('div');
  host.dataset.plamoOwn = 'true';
  host.setAttribute('translate', 'no');
  host.className = 'notranslate';
  host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      :host{all:initial}
      #boxes{position:fixed;left:0;top:0;width:0;height:0}
      .box{position:fixed;box-sizing:border-box;margin:0;padding:0;border-radius:3px;pointer-events:none}
      .box.enabled{border:2px solid #e11d48;background:rgba(225,29,72,.14)}
      .box.disabled{border:2px dashed #475569;background:rgba(71,85,105,.18)}
      .scope{position:fixed;box-sizing:border-box;border:2px dashed #0284c7;background:rgba(2,132,199,.08);border-radius:3px;pointer-events:none}
      #outline{position:fixed;border:3px solid #0284c7;background:rgba(2,132,199,.08);border-radius:2px;display:none;pointer-events:none}
      #tag{position:fixed;background:#0284c7;color:#fff;font:600 11px/1.4 "Segoe UI",system-ui,sans-serif;padding:3px 7px;border-radius:4px;display:none;pointer-events:none;max-width:60vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      #select{position:fixed;display:none;flex-direction:column;gap:6px;background:#111827;padding:6px;border-radius:8px;pointer-events:auto;box-shadow:0 8px 30px rgba(0,0,0,.35);max-width:min(92vw,460px)}
      #select .row{display:flex;gap:6px;flex-wrap:wrap}
      #select button{border:0;border-radius:5px;padding:7px 10px;font:600 12px "Segoe UI",system-ui,sans-serif;cursor:pointer;background:#e5e7eb;color:#111827}
      #select button.primary{background:#e11d48;color:#fff}
      #select button.ghost{background:#374151;color:#fff}
      #select button[data-scope]{background:#374151;color:#d1d5db}
      #select button[data-scope][aria-pressed="true"]{background:#f9fafb;color:#111827}
      #select button:disabled{cursor:progress;opacity:.6}
      .bar{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);display:flex;align-items:center;justify-content:center;gap:10px;flex-wrap:wrap;max-width:min(92vw,860px);padding:9px 12px;border-radius:12px;background:#111827;color:#e5e7eb;box-shadow:0 12px 40px rgba(0,0,0,.35);pointer-events:auto;font:12px/1.4 "Segoe UI",system-ui,sans-serif}
      .legend{display:flex;align-items:center;gap:5px;white-space:nowrap}
      .title{font-weight:600;color:#f9fafb;white-space:nowrap}
      .legend i{display:inline-block;width:11px;height:11px;border-radius:2px}
      .legend i.on{border:2px solid #e11d48;background:rgba(225,29,72,.3)}
      .legend i.off{border:2px dashed #94a3b8;background:rgba(148,163,184,.25)}
      .message{color:#fca5a5;overflow-wrap:anywhere;max-width:min(70vw,520px)}
      .message:empty{display:none}
      .bar button{border:0;border-radius:6px;padding:6px 10px;font:600 12px "Segoe UI",system-ui,sans-serif;cursor:pointer;background:#374151;color:#e5e7eb}
      .bar button:hover{background:#4b5563}
      .bar button.close{background:#f9fafb;color:#111827}
      .bar button.close:hover{background:#e5e7eb}
    </style>
    <div id="boxes"></div>
    <div id="scopes"></div>
    <div id="outline"></div>
    <div id="tag"></div>
    <div id="select">
      <div class="row" id="scope-buttons"></div>
      <div class="row">
        <button data-action="translate" class="primary" type="button">翻訳する</button>
        <button data-action="skip" class="ghost" type="button">翻訳しない</button>
        <button data-action="cancel" type="button">キャンセル</button>
      </div>
    </div>
    <div class="bar">
      <span class="title">領域を編集</span>
      <span class="legend"><i class="on"></i>翻訳する</span>
      <span class="legend"><i class="off"></i>翻訳しない</span>
      <span class="message"></span>
      <button data-action="close" class="close" type="button">閉じる</button>
    </div>`;
  document.documentElement.append(host);
  const layer = shadow.querySelector<HTMLElement>('#boxes')!;
  const scopeLayer = shadow.querySelector<HTMLElement>('#scopes')!;
  const outline = shadow.querySelector<HTMLElement>('#outline')!;
  const tag = shadow.querySelector<HTMLElement>('#tag')!;
  const select = shadow.querySelector<HTMLElement>('#select')!;
  const scopeButtons = shadow.querySelector<HTMLElement>('#scope-buttons')!;
  const actionButtons = Array.from(select.querySelectorAll<HTMLButtonElement>('button[data-action]'));
  const bar = shadow.querySelector<HTMLElement>('.bar')!;
  const message = shadow.querySelector<HTMLElement>('.message')!;
  interface PlacedBox { element: Element; box: HTMLElement; clips: Element[] }
  interface EditorScope { id: string; label: string; target: RegionTarget }
  interface BoxLayout { box: HTMLElement; hidden: boolean; cssText: string }
  let regions: RegionInfo[] = [];
  let index = buildRuleIndex(document, []);
  let placed: PlacedBox[] = [];
  let scopePlaced: PlacedBox[] = [];
  let scopes: EditorScope[] = [];
  let chosen: EditorScope | null = null;
  let current: Element | null = null;
  let applying = false;
  let placeFrame = 0;
  let placeTimer = 0;

  const actionLabel = (enabled: boolean): string => enabled ? '翻訳する' : '翻訳しない';

  /** Scroll containers that clip an element, so a box never escapes its scroller. */
  const clippingAncestors = (element: Element): Element[] => {
    const clips: Element[] = [];
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
      clips.push(parent);
    }
    return clips;
  };

  const place = (): void => {
    placeFrame = 0;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const clipRects = new Map<Element, DOMRect>();
    const clipRectOf = (element: Element): DOMRect => {
      const cached = clipRects.get(element);
      if (cached) return cached;
      const rect = element.getBoundingClientRect();
      clipRects.set(element, rect);
      return rect;
    };

    const measureItems = (items: PlacedBox[]): BoxLayout[] => {
      const updates: BoxLayout[] = [];
      for (const { element, box, clips } of items) {
        if (!element.isConnected) {
          updates.push({ box, hidden: true, cssText: '' });
          continue;
        }
        const rect = element.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
          updates.push({ box, hidden: true, cssText: '' });
          continue;
        }
        let left = Math.max(rect.left, 0);
        let top = Math.max(rect.top, 0);
        let right = Math.min(rect.right, viewportWidth);
        let bottom = Math.min(rect.bottom, viewportHeight);
        for (const clip of clips) {
          const clipRect = clipRectOf(clip);
          left = Math.max(left, clipRect.left);
          top = Math.max(top, clipRect.top);
          right = Math.min(right, clipRect.right);
          bottom = Math.min(bottom, clipRect.bottom);
        }
        if (right - left < 2 || bottom - top < 2) {
          updates.push({ box, hidden: true, cssText: '' });
          continue;
        }
        updates.push({
          box,
          hidden: false,
          cssText: `left:${left}px;top:${top}px;width:${right - left}px;height:${bottom - top}px`,
        });
      }
      return updates;
    };

    // Batch all layout reads before any DOM style writes to avoid forced reflows.
    const boxUpdates = [...measureItems(placed), ...measureItems(scopePlaced)];
    const outlineRect = current?.isConnected ? current.getBoundingClientRect() : null;

    for (const update of boxUpdates) {
      update.box.hidden = update.hidden;
      if (!update.hidden) update.box.style.cssText = update.cssText;
    }

    if (!outlineRect || outlineRect.width <= 0 || outlineRect.height <= 0) {
      outline.style.display = 'none';
      tag.style.display = 'none';
      return;
    }
    outline.style.display = 'block';
    outline.style.left = `${outlineRect.left}px`;
    outline.style.top = `${outlineRect.top}px`;
    outline.style.width = `${outlineRect.width}px`;
    outline.style.height = `${outlineRect.height}px`;
    tag.style.display = 'block';
    tag.style.left = `${Math.max(4, outlineRect.left)}px`;
    tag.style.top = `${Math.max(4, outlineRect.top - 22)}px`;
  };

  const schedulePlace = (): void => {
    if (placeFrame !== 0) return;
    placeFrame = window.requestAnimationFrame(place);
  };

  /** Outlines every element the chosen scope would change. */
  const showScope = (scope: EditorScope | null): void => {
    scopeLayer.replaceChildren();
    scopePlaced = [];
    if (!scope) return;
    let elements: Element[];
    try {
      elements = resolveTarget(document, scope.target);
    } catch {
      return;
    }
    for (const element of elements.slice(0, 200)) {
      const box = document.createElement('div');
      box.className = 'scope';
      scopePlaced.push({ element, box, clips: clippingAncestors(element) });
      scopeLayer.append(box);
    }
    place();
  };

  const renderBoxes = (): void => {
    layer.replaceChildren();
    placed = [];
    for (const region of regions) {
      const enabled = region.action !== 'skip';
      let elements: Element[];
      try {
        elements = resolveTarget(document, region.target);
      } catch {
        continue;
      }
      for (const element of elements.slice(0, region.boxes.length)) {
        const box = document.createElement('div');
        box.className = `box ${enabled ? 'enabled' : 'disabled'}`;
        box.dataset.region = region.id;
        box.style.zIndex = String(region.level);
        placed.push({ element, box, clips: clippingAncestors(element) });
        layer.append(box);
      }
    }
    place();
  };

  const refresh = (): void => {
    index = buildRuleIndex(document, profile?.regions ?? []);
    regions = collectPreviewRegions(document, index);
    message.textContent = '';
    renderBoxes();
    showScope(chosen);
  };

  /** The smallest preview region that contains `element`, if any. */
  const regionFor = (element: Element): RegionInfo | undefined => {
    let best: RegionInfo | undefined;
    let bestArea = Number.POSITIVE_INFINITY;
    for (const region of regions) {
      let elements: Element[];
      try {
        elements = resolveTarget(document, region.target);
      } catch {
        continue;
      }
      if (!elements.some((candidate) => candidate === element || candidate.contains(element))) continue;
      const rect = elements[0]?.getBoundingClientRect();
      const area = rect ? Math.max(1, rect.width * rect.height) : Number.POSITIVE_INFINITY;
      if (area < bestArea) {
        bestArea = area;
        best = region;
      }
    }
    return best;
  };

  const showHover = (element: Element): void => {
    current = element;
    const enabled = effectiveAction(element, index) !== 'skip';
    tag.textContent = `${element.localName}${element.id ? `#${element.id}` : ''} — ${actionLabel(enabled)} — ${stableSelector(element)}`;
    place();
  };

  /** The pointer is off the page or over the editor's own bar, so nothing is hovered. */
  const clearHover = (): void => {
    current = null;
    outline.style.display = 'none';
    tag.style.display = 'none';
  };

  const hideSelect = (): void => {
    chosen = null;
    scopes = [];
    select.style.display = 'none';
    scopeButtons.replaceChildren();
    showScope(null);
  };

  const showSelect = (x: number, y: number): void => {
    select.style.display = 'flex';
    const width = select.offsetWidth || 360;
    const height = select.offsetHeight || 120;
    select.style.left = `${Math.max(8, Math.min(window.innerWidth - width - 8, x + 10))}px`;
    // Keep the choices above the bottom bar.
    select.style.top = `${Math.max(8, Math.min(window.innerHeight - height - 70, y + 12))}px`;
  };

  const openSelect = (element: Element, x: number, y: number): void => {
    current = element;
    scopes = pickerScopes(element).map((scope) => ({ id: scope.id, label: scope.label, target: scope.target }));
    const region = regionFor(element);
    if (region && !scopes.some((scope) => targetKey(scope.target) === targetKey(region.target))) {
      scopes.splice(Math.min(1, scopes.length), 0, {
        id: 'region',
        label: `この領域（${actionLabel(region.action !== 'skip')}）`,
        target: region.target,
      });
    }
    chosen = scopes[0] ?? null;
    scopeButtons.replaceChildren(...scopes.map((scope) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.scope = scope.id;
      button.textContent = scope.label;
      button.setAttribute('aria-pressed', String(scope.id === chosen?.id));
      return button;
    }));
    showScope(chosen);
    const enabled = effectiveAction(element, index) !== 'skip';
    tag.textContent = `${element.localName}${element.id ? `#${element.id}` : ''} — ${actionLabel(enabled)} — ${stableSelector(element)}`;
    place();
    showSelect(x, y);
  };

  const applyScope = async (action: 'translate' | 'skip'): Promise<void> => {
    if (!chosen || applying) return;
    const target = chosen.target;
    applying = true;
    for (const button of actionButtons) button.disabled = true;
    let failure: string | undefined;
    try {
      await applyManualAction(target, action);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      setStatus({ state: 'error', translated: 0, total: 0, message: failure });
    } finally {
      applying = false;
      for (const button of actionButtons) button.disabled = false;
      hideSelect();
      refresh();
    }
    if (failure !== undefined) message.textContent = failure;
  };

  const close = (): void => {
    window.clearInterval(placeTimer);
    if (placeFrame !== 0) window.cancelAnimationFrame(placeFrame);
    window.removeEventListener('resize', onResize);
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('mouseout', onLeave, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('scroll', schedulePlace, true);
    document.removeEventListener('keydown', onKey, true);
    host.remove();
    regionEditor = null;
  };
  const onResize = (): void => {
    hideSelect();
    refresh();
  };
  const onMove = (event: MouseEvent): void => {
    const element = document.elementFromPoint(event.clientX, event.clientY);
    // The bar floats over the page; the element beneath it is not what the pointer is on.
    if (!element || element === host || element.getRootNode() === shadow) {
      clearHover();
      return;
    }
    // A pick in progress keeps the frame it was opened with.
    if (chosen) return;
    showHover(element);
  };
  const onLeave = (event: MouseEvent): void => {
    // A missing relatedTarget means the pointer left the document, not just an element.
    if (!event.relatedTarget) clearHover();
  };
  const onClick = (event: MouseEvent): void => {
    if (event.composedPath().includes(host)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (chosen || applying) return;
    const element = document.elementFromPoint(event.clientX, event.clientY);
    if (!element || element === host || element.getRootNode() === shadow) return;
    openSelect(element, event.clientX, event.clientY);
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (chosen) hideSelect();
    else close();
  };
  scopeButtons.addEventListener('click', (event) => {
    event.stopPropagation();
    const id = (event.target as Element | null)?.closest<HTMLButtonElement>('button[data-scope]')?.dataset.scope;
    const scope = scopes.find((candidate) => candidate.id === id);
    if (!scope) return;
    chosen = scope;
    for (const button of Array.from(scopeButtons.children)) {
      button.setAttribute('aria-pressed', String((button as HTMLElement).dataset.scope === scope.id));
    }
    showScope(scope);
  });
  select.addEventListener('click', (event) => {
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>('button[data-action]');
    if (!button) return;
    event.stopPropagation();
    if (button.dataset.action === 'cancel') hideSelect();
    else if (button.dataset.action === 'translate' || button.dataset.action === 'skip') {
      void applyScope(button.dataset.action);
    }
  });
  bar.addEventListener('click', (event) => {
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>('button[data-action]');
    if (!button) return;
    event.stopPropagation();
    if (button.dataset.action === 'close') close();
  });
  window.addEventListener('resize', onResize);
  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('mouseout', onLeave, true);
  document.addEventListener('click', onClick, true);
  // Capture catches the document and every nested scroll container the boxes sit in.
  document.addEventListener('scroll', schedulePlace, true);
  document.addEventListener('keydown', onKey, true);
  // Translation reflows the page without scrolling; re-measure often enough to follow it.
  placeTimer = window.setInterval(() => {
    if (document.visibilityState === 'visible') schedulePlace();
  }, 750);
  regionEditor = { close, refresh };
  refresh();
}

interface ContentMessage {
  type?: string;
}

function isOwnRecord(record: MutationRecord): boolean {
  // We never rewrite text in place, so a character change is always the page's.
  if (record.type === 'characterData') return false;
  if (record.type === 'attributes') return ownNodes.has(record.target);
  const nodes = [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)];
  return nodes.length > 0 && nodes.every((node) => ownNodes.has(node));
}

function isInsideOwnHost(node: Node | null): boolean {
  if (!node) return false;
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return Boolean(element?.closest('[data-plamo-own]'));
}

function flushMutations(): void {
  if (mode === 'source' || document.visibilityState !== 'visible') return;
  if (!settings) {
    pendingRoots.clear();
    pendingFullRescan = false;
    void start(false);
    return;
  }
  if (running) return;
  const full = pendingFullRescan;
  pendingFullRescan = false;
  const roots = Array.from(pendingRoots);
  pendingRoots.clear();
  if (!full && roots.length === 0) return;

  const target = targetLanguage();
  const rules = profile?.regions ?? [];
  const index = buildRuleIndex(document, rules);
  currentIndex = index;
  currentPageContext = buildPageContext(document);
  const scanned = full
    ? findTranslatableUnits(document, rules, { isOwn, index })
    : findTranslatableUnitsInRoots(document, roots, index, { isOwn });
  const units = scanned.filter((unit) => shouldTranslateUnit(unit, target));
  if (units.length === 0) return;
  enqueueUnits(units);
  pumpWorkers();
}

function scheduleMutationFlush(delayMs = 500): void {
  if (observerTimer !== undefined) window.clearTimeout(observerTimer);
  observerTimer = window.setTimeout(() => {
    observerTimer = undefined;
    flushMutations();
  }, delayMs);
}

function startObserver(): void {
  if (observer || !document.body) return;
  observer = new MutationObserver((records) => {
    if (mode === 'source') return;
    if (checkUrlChange()) return;
    let dirty = false;
    for (const record of records) {
      if (isOwnRecord(record) || isInsideOwnHost(record.target)) continue;
      if (record.type === 'childList') {
        for (const added of Array.from(record.addedNodes)) {
          if (ownNodes.has(added)) continue;
          if (added.nodeType === Node.ELEMENT_NODE) {
            const element = added as Element;
            if (PROTECTED_MUTATION_TAGS.has(element.localName) || element.closest('[data-plamo-own]')) continue;
            pendingRoots.add(element);
            dirty = true;
          } else if (added.nodeType === Node.TEXT_NODE && (added as Text).data.trim() !== '') {
            const parent = record.target.nodeType === Node.ELEMENT_NODE
              ? (record.target as Element)
              : record.target.parentElement;
            if (parent && !PROTECTED_MUTATION_TAGS.has(parent.localName)) {
              pendingRoots.add(parent);
              dirty = true;
            }
          }
        }
      } else if (record.type === 'characterData') {
        if ((record.target as Text).data.trim() === '') continue;
        const parent = record.target.parentElement;
        if (parent && !PROTECTED_MUTATION_TAGS.has(parent.localName)) {
          pendingRoots.add(parent);
          dirty = true;
        }
      } else if (record.type === 'attributes') {
        const target = record.target;
        if (target.nodeType !== Node.ELEMENT_NODE) continue;
        const element = target as Element;
        if (PROTECTED_MUTATION_TAGS.has(element.localName)) continue;
        const attr = record.attributeName;
        if (attr === 'hidden' && element.hasAttribute('hidden')) continue;
        if (attr === 'aria-hidden' && element.getAttribute('aria-hidden') === 'true') continue;
        if (attr === 'open' && !element.hasAttribute('open')) continue;
        if ((element.textContent ?? '').trim() === '') continue;
        pendingRoots.add(element);
        dirty = true;
      }
    }
    if (!dirty) return;
    if (pendingRoots.size > MAX_PENDING_ROOTS) {
      pendingFullRescan = true;
      pendingRoots.clear();
    }
    if (document.visibilityState === 'visible') {
      scheduleMutationFlush();
    }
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
  if (previousPolicy === 'never') mode = 'auto';
  void start(false);
}

function checkUrlChange(): boolean {
  const url = currentUrl();
  if (url === lastUrl) return false;
  lastUrl = url;
  // The regions belong to the page that was previewed, not to the next route.
  regionEditor?.close();
  // A single-page navigation keeps the document, so the translated units stay restorable.
  // The next route can be in another language, so the page language is detected again.
  profile = null;
  pageLang = '';
  currentIndex = null;
  currentPageContext = null;
  deferredStart = false;
  pendingRoots.clear();
  pendingFullRescan = false;
  stopObserver();
  clearTranslationQueue(true);
  if (mode === 'source') return true;
  // A new route is a new page: the default decision applies again.
  mode = 'auto';
  if (document.visibilityState === 'visible') {
    void start(false);
  } else {
    deferredStart = true;
  }
  return true;
}

function setupFrameListeners(): void {
  browser.runtime.onMessage.addListener((message: ContentMessage) => {
    if (message?.type === 'ui:toggle') {
      if (mode === 'source') translateNow();
      else restoreAll();
      return Promise.resolve({ ok: true });
    }
    if (message?.type === 'ui:translate') {
      translateNow();
      return Promise.resolve({ ok: true });
    }
    if (message?.type === 'ui:retry') {
      retryFailed();
      return Promise.resolve({ ok: true });
    }
    if (message?.type === 'ui:restore') {
      restoreAll();
      return Promise.resolve({ ok: true });
    }
    if (message?.type === 'ui:preview') {
      startRegionEditor();
      return Promise.resolve({ ok: true });
    }
    if (message?.type === 'ui:status') return Promise.resolve(status);
    return undefined;
  });

  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[STORAGE_KEY]) {
      void applySettingsChange();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (observerTimer !== undefined) {
        window.clearTimeout(observerTimer);
        observerTimer = undefined;
      }
      if (clickNavTimer !== undefined) {
        window.clearTimeout(clickNavTimer);
        clickNavTimer = undefined;
      }
      return;
    }
    if (checkUrlChange()) return;
    if (mode === 'source') return;
    if (deferredStart) {
      deferredStart = false;
      void start(false);
      return;
    }
    if (pendingFullRescan || pendingRoots.size > 0) {
      flushMutations();
    }
    if (activeQueue.length > 0) {
      pumpWorkers();
    }
  });

  window.addEventListener('popstate', () => {
    checkUrlChange();
  });

  const navigation = (window as unknown as { navigation?: NavigationLike }).navigation;
  navigation?.addEventListener?.('currententrychange', () => {
    checkUrlChange();
  });

  document.addEventListener(
    'click',
    (event) => {
      const anchor = (event.target as Element | null)?.closest?.('a[href]');
      if (!anchor) return;
      try {
        const href = new URL((anchor as HTMLAnchorElement).href, location.href);
        if (href.origin !== location.origin) return;
      } catch {
        return;
      }
      if (clickNavTimer !== undefined) window.clearTimeout(clickNavTimer);
      clickNavTimer = window.setTimeout(() => {
        clickNavTimer = undefined;
        checkUrlChange();
      }, 250);
    },
    { capture: true, passive: true },
  );
}

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  // Only top-level documents and same-origin frames are translated; cross-origin ad and
  // embed frames keep their own language and must not be rewritten by us.
  allFrames: true,
  matchAboutBlank: true,
  runAt: 'document_idle',
  main() {
    if (!isSameOriginFrame()) return;
    setupFrameListeners();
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
