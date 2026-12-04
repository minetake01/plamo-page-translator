import { clampConcurrency, DEFAULT_CONCURRENCY } from './concurrency';
import type { Settings, SitePolicy } from './types';

export const STORAGE_KEY = 'plamo-settings';

export const DEFAULT_SETTINGS: Settings = {
  protocol: 'plamo',
  endpoint: 'http://127.0.0.1:45871/v1',
  model: 'plamo-3-translate',
  apiKey: '',
  targetLang: 'ja',
  form: 'polite',
  autoTranslate: true,
  sitePolicies: {},
  timeoutMs: 20_000,
  concurrency: DEFAULT_CONCURRENCY,
  addSpecialTokens: true,
  langChange: true,
  shortTextMin: 2,
  geminiEnabled: false,
  geminiApiKey: '',
  geminiEndpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
  geminiScreenshot: true,
  testMode: false,
};

function isSitePolicy(value: unknown): value is SitePolicy {
  return value === 'always' || value === 'never';
}

function normalizeEndpoint(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim().replace(/\/+$/, '');
  return trimmed === '' ? fallback : trimmed;
}

export function mergeSettings(raw: unknown): Settings {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_SETTINGS, sitePolicies: {} };
  const value = raw as Partial<Settings>;
  const merged: Settings = {
    ...DEFAULT_SETTINGS,
    ...value,
    sitePolicies: typeof value.sitePolicies === 'object' && value.sitePolicies !== null && !Array.isArray(value.sitePolicies)
      ? Object.fromEntries(
          Object.entries(value.sitePolicies).filter(
            (entry): entry is [string, SitePolicy] => isSitePolicy(entry[1]),
          ),
        )
      : {},
  };
  if (merged.protocol !== 'plamo' && merged.protocol !== 'openai-chat') {
    merged.protocol = DEFAULT_SETTINGS.protocol;
  }
  merged.endpoint = normalizeEndpoint(merged.endpoint, DEFAULT_SETTINGS.endpoint);
  merged.geminiEndpoint = normalizeEndpoint(merged.geminiEndpoint, DEFAULT_SETTINGS.geminiEndpoint);
  if (typeof merged.model !== 'string' || merged.model.trim() === '') {
    merged.model = DEFAULT_SETTINGS.model;
  }
  merged.concurrency = clampConcurrency(merged.concurrency);
  if (merged.timeoutMs < 1_000) merged.timeoutMs = 1_000;
  return merged;
}

export async function loadSettings(): Promise<Settings> {
  const stored = await browser.storage.local.get(STORAGE_KEY);
  return mergeSettings(stored[STORAGE_KEY]);
}

export async function saveSettings(settings: Settings): Promise<Settings> {
  const merged = mergeSettings(settings);
  await browser.storage.local.set({ [STORAGE_KEY]: merged });
  return merged;
}

export function sitePolicyFor(settings: Settings, origin: string): SitePolicy | undefined {
  return Object.hasOwn(settings.sitePolicies, origin) ? settings.sitePolicies[origin] : undefined;
}

export function shouldAutoTranslate(settings: Settings, origin: string): boolean {
  const policy = sitePolicyFor(settings, origin);
  if (policy === 'always') return true;
  if (policy === 'never') return false;
  return settings.autoTranslate;
}
