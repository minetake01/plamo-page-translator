import type {
  RegionInfo,
  RegionRule,
  Settings,
  SiteProfile,
  TranslationRequest,
  ViewportClass,
} from './types';

export type Message =
  | { type: 'settings:get' }
  | { type: 'settings:set'; settings: Settings }
  | { type: 'translate'; request: TranslationRequest }
  | { type: 'lang:detect'; text: string }
  | { type: 'gemini:detect'; text: string }
  | {
      type: 'gemini:classify';
      viewport?: { width: number; height: number };
      page: { title: string; url: string; lang?: string };
      regions: RegionInfo[];
      pageLang?: string;
      targetLang?: string;
    }
  | { type: 'gemini:test' }
  | { type: 'probe' }
  | {
      type: 'profile:match';
      query: { origin: string; path: string; hash: string; features: number[]; viewport: ViewportClass };
    }
  | {
      type: 'profile:save';
      profile: Omit<SiteProfile, 'id' | 'createdAt' | 'updatedAt' | 'hits'>;
    }
  | { type: 'profile:hit'; profileId: string }
  | { type: 'profile:saveRule'; profileId: string; rule: RegionRule }
  | { type: 'profile:clear' }
  | { type: 'cache:clear' };

export type Response<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string };

export function ok<T>(data: T): Response<T> {
  return { ok: true, data };
}

export function fail(error: unknown): Response<never> {
  return { ok: false, error: error instanceof Error ? error.message : String(error) };
}

export function isResponse(value: unknown): value is Response {
  return typeof value === 'object' && value !== null && 'ok' in value;
}

export async function send<T>(message: Message): Promise<T> {
  const response: unknown = await browser.runtime.sendMessage(message);
  if (!isResponse(response)) throw new Error('invalid response from the background service');
  if (!response.ok) throw new Error(response.error);
  return response.data as T;
}
