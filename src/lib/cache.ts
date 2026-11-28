import { PROMPT_REVISION } from './prompt';
import { hashString } from './profile';
import type { Settings, TranslationRequest } from './types';

const CACHE_KEY = 'plamo-translation-cache';
const LIMIT = 1_000;
const FLUSH_BATCH_SIZE = 25;
const FLUSH_DELAY_MS = 1_500;

let memory: Map<string, string> | undefined;
let loading: Promise<Map<string, string>> | undefined;
let dirtyCount = 0;
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let flushing: Promise<void> | undefined;
let cacheEpoch = 0;

async function load(): Promise<Map<string, string>> {
  if (memory) return memory;
  if (!loading) {
    const epoch = cacheEpoch;
    loading = (async () => {
      const stored = await browser.storage.local.get(CACHE_KEY);
      if (cacheEpoch !== epoch) {
        return memory ?? new Map<string, string>();
      }
      const raw = stored[CACHE_KEY];
      const map = new Map<string, string>();
      if (raw && typeof raw === 'object') {
        for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
          if (typeof value === 'string') map.set(key, value);
        }
      }
      memory = map;
      return map;
    })();
  }
  return loading;
}

export function translationKey(settings: Settings, request: TranslationRequest): string {
  return hashString(JSON.stringify([
    // A prompt edit changes the revision, which retires every translation it produced.
    PROMPT_REVISION,
    settings.protocol,
    settings.model,
    request.targetLang,
    request.sourceLang ?? 'auto',
    request.form ?? '',
    request.context ?? '',
    request.glossary ?? [],
    request.text,
  ]));
}

export async function cacheGet(key: string): Promise<string | undefined> {
  const map = await load();
  const value = map.get(key);
  if (value === undefined) return undefined;
  // Refresh insertion order so active entries survive LRU eviction.
  map.delete(key);
  map.set(key, value);
  return value;
}

export async function flushCache(): Promise<void> {
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  if (flushing) {
    await flushing;
    if (dirtyCount > 0) await flushCache();
    return;
  }
  if (dirtyCount === 0 || !memory) return;
  flushing = (async () => {
    while (dirtyCount > 0 && memory) {
      const epoch = cacheEpoch;
      dirtyCount = 0;
      const snapshot = Object.fromEntries(memory);
      await browser.storage.local.set({ [CACHE_KEY]: snapshot });
      if (cacheEpoch !== epoch) break;
    }
  })();
  try {
    await flushing;
  } finally {
    flushing = undefined;
  }
}

export async function cacheSet(key: string, value: string): Promise<void> {
  const map = await load();
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > LIMIT) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
  dirtyCount += 1;
  if (dirtyCount >= FLUSH_BATCH_SIZE) {
    await flushCache();
    return;
  }
  if (flushTimer === undefined) {
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      void flushCache();
    }, FLUSH_DELAY_MS);
  }
}

export async function clearCache(): Promise<void> {
  cacheEpoch += 1;
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  dirtyCount = 0;
  memory = new Map();
  loading = Promise.resolve(memory);
  if (flushing) {
    await flushing.catch(() => undefined);
  }
  await browser.storage.local.remove(CACHE_KEY);
}
