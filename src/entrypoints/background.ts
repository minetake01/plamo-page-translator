import { targetKey } from '../lib/dom';
import { cacheGet, cacheSet, clearCache, translationKey } from '../lib/cache';
import { geminiClassifyRegions, geminiDetectLanguage, GeminiError, sanitizePageUrl } from '../lib/gemini';
import { fail, ok, type Message, type Response } from '../lib/messages';
import { detectLanguage, probe, translateText } from '../lib/plamo';
import { hashString, matchProfiles } from '../lib/profile';
import { createTranslationScheduler } from '../lib/scheduler';
import { annotateViewportScreenshot, hasVisibleRegionBoxes } from '../lib/screenshot';
import { loadSettings, mergeSettings, saveSettings, STORAGE_KEY } from '../lib/settings';
import type { RegionAction, RegionRule, Settings, SiteProfile } from '../lib/types';

const PROFILE_KEY = 'plamo-profiles';
const PROFILE_FLUSH_DELAY_MS = 2_000;
const scheduler = createTranslationScheduler();

let cachedSettings: Settings | undefined;
let settingsLoad: Promise<Settings> | undefined;
let cachedProfiles: SiteProfile[] | undefined;
let profilesLoad: Promise<SiteProfile[]> | undefined;
let profileFlushTimer: ReturnType<typeof setTimeout> | undefined;

const inflightClassify = new Map<string, Promise<Record<string, { action: RegionAction; confidence: number }>>>();
let geminiBlockedKey: string | undefined;
let geminiBackoffUntil = 0;

function isGeminiPaused(settings: Settings): boolean {
  if (geminiBlockedKey && geminiBlockedKey === settings.geminiApiKey) return true;
  if (geminiBlockedKey && geminiBlockedKey !== settings.geminiApiKey) {
    geminiBlockedKey = undefined;
  }
  return Date.now() < geminiBackoffUntil;
}

function recordGeminiError(settings: Settings, error: unknown): boolean {
  if (!(error instanceof GeminiError)) return false;
  if (error.status === 401 || error.status === 403) {
    geminiBlockedKey = settings.geminiApiKey;
    return true;
  }
  if (error.status === 429) {
    geminiBackoffUntil = Date.now() + (error.retryAfterMs ?? 15_000);
    return true;
  }
  return false;
}

function cancelProfileFlush(): void {
  if (profileFlushTimer !== undefined) {
    clearTimeout(profileFlushTimer);
    profileFlushTimer = undefined;
  }
}

async function getSettings(): Promise<Settings> {
  if (cachedSettings) return cachedSettings;
  if (!settingsLoad) {
    settingsLoad = loadSettings()
      .then((loaded) => {
        cachedSettings = loaded;
        return loaded;
      })
      .finally(() => {
        settingsLoad = undefined;
      });
  }
  return settingsLoad;
}

async function updateSettings(next: Settings): Promise<Settings> {
  const saved = await saveSettings(next);
  cachedSettings = saved;
  return saved;
}

async function loadProfiles(): Promise<SiteProfile[]> {
  if (cachedProfiles) return cachedProfiles;
  if (!profilesLoad) {
    profilesLoad = (async () => {
      const stored = await browser.storage.local.get(PROFILE_KEY);
      const value = stored[PROFILE_KEY];
      const parsed = Array.isArray(value)
        ? value.filter((profile): profile is SiteProfile =>
            typeof profile === 'object' && profile !== null &&
            typeof (profile as SiteProfile).id === 'string' &&
            typeof (profile as SiteProfile).origin === 'string' &&
            Array.isArray((profile as SiteProfile).regions) &&
            (profile as SiteProfile).regions.every((rule) => typeof rule?.target?.kind === 'string'),
          )
        : [];
      cachedProfiles = parsed;
      return parsed;
    })().finally(() => {
      profilesLoad = undefined;
    });
  }
  return profilesLoad;
}

async function saveProfiles(profiles: SiteProfile[]): Promise<void> {
  cancelProfileFlush();
  const trimmed = profiles.slice(0, 200);
  cachedProfiles = trimmed;
  await browser.storage.local.set({ [PROFILE_KEY]: trimmed });
}

async function touchProfile(profileId: string): Promise<void> {
  const profiles = await loadProfiles();
  const index = profiles.findIndex((candidate) => candidate.id === profileId);
  if (index < 0) return;
  const current = profiles[index]!;
  const updated: SiteProfile = { ...current, hits: current.hits + 1 };
  const next = [updated, ...profiles.slice(0, index), ...profiles.slice(index + 1)];
  cachedProfiles = next;
  if (profileFlushTimer === undefined) {
    profileFlushTimer = setTimeout(() => {
      profileFlushTimer = undefined;
      if (cachedProfiles) {
        void browser.storage.local.set({ [PROFILE_KEY]: cachedProfiles.slice(0, 200) });
      }
    }, PROFILE_FLUSH_DELAY_MS);
  }
}

async function handle(message: Message, sender: Browser.runtime.MessageSender): Promise<Response> {
  try {
    switch (message.type) {
      case 'settings:get':
        return ok(await getSettings());
      case 'settings:set':
        return ok(await updateSettings(message.settings));
      case 'translate': {
        const settings = await getSettings();
        const key = translationKey(settings, message.request);
        const cached = await cacheGet(key);
        if (cached !== undefined) return ok({ text: cached, cached: true });
        const priority = Boolean(sender.tab?.active);
        let deduped = true;
        const text = await scheduler.run(key, settings.concurrency, priority, async () => {
          deduped = false;
          const translated = await translateText(settings, message.request);
          await cacheSet(key, translated);
          return translated;
        });
        return ok({ text, cached: deduped });
      }
      case 'lang:detect':
        return ok(await detectLanguage(message.text));
      case 'gemini:detect': {
        const settings = await getSettings();
        if (isGeminiPaused(settings)) return ok({ confidence: 0 });
        try {
          return ok(await geminiDetectLanguage(settings, message.text));
        } catch (error) {
          if (recordGeminiError(settings, error)) return ok({ confidence: 0 });
          throw error;
        }
      }
      case 'gemini:classify': {
        const settings = await getSettings();
        if (isGeminiPaused(settings)) return ok({});
        const dedupeKey = `${sanitizePageUrl(message.page.url)}|${message.targetLang ?? ''}|${message.regions.map((r) => targetKey(r.target)).join(',')}`;
        const existing = inflightClassify.get(dedupeKey);
        if (existing) return ok(await existing);

        const task = (async () => {
          let image: string | undefined;
          if (
            settings.geminiScreenshot &&
            sender.frameId === 0 &&
            sender.tab?.active &&
            sender.tab.windowId !== undefined &&
            message.viewport &&
            hasVisibleRegionBoxes(message.regions, message.viewport)
          ) {
            image = await browser.tabs
              .captureVisibleTab(sender.tab.windowId, { format: 'jpeg', quality: 80 })
              .then((rawImage) => annotateViewportScreenshot(rawImage, message.viewport!, message.regions))
              .catch(() => undefined);
          }
          try {
            const result = await geminiClassifyRegions(
              settings,
              image,
              message.page,
              message.regions,
              { targetLang: message.targetLang, pageLang: message.pageLang },
            );
            return Object.fromEntries(result);
          } catch (error) {
            if (recordGeminiError(settings, error)) return {};
            throw error;
          }
        })().finally(() => {
          inflightClassify.delete(dedupeKey);
        });

        inflightClassify.set(dedupeKey, task);
        return ok(await task);
      }
      case 'gemini:test': {
        const settings = await getSettings();
        const result = await geminiDetectLanguage(settings, 'This is a short English sentence.');
        geminiBlockedKey = undefined;
        geminiBackoffUntil = 0;
        return ok(result);
      }
      case 'probe': {
        const settings = await getSettings();
        return ok(await probe(settings));
      }
      case 'profile:match': {
        const result = matchProfiles(await loadProfiles(), message.query);
        if (result.exact) void touchProfile(result.exact.id);
        return ok(result);
      }
      case 'profile:hit':
        await touchProfile(message.profileId);
        return ok(true);
      case 'profile:save': {
        const profiles = await loadProfiles();
        const now = Date.now();
        const id = hashString(`${message.profile.origin}|${message.profile.skeletonHash}|${message.profile.viewportClass}`);
        const existing = profiles.find((profile) => profile.id === id);
        const profile: SiteProfile = {
          ...message.profile,
          id,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          hits: existing?.hits ?? 0,
        };
        const next = profiles.filter((candidate) => candidate.id !== id);
        next.unshift(profile);
        await saveProfiles(next);
        return ok(profile);
      }
      case 'profile:saveRule': {
        const profiles = await loadProfiles();
        const profile = profiles.find((candidate) => candidate.id === message.profileId);
        if (!profile) throw new Error('profile not found');
        const rule: RegionRule = message.rule;
        const existing = profile.regions.findIndex(
          (candidate) => targetKey(candidate.target) === targetKey(rule.target) && candidate.scope === rule.scope,
        );
        if (existing >= 0) profile.regions[existing] = rule;
        else profile.regions.unshift(rule);
        profile.updatedAt = Date.now();
        await saveProfiles(profiles);
        return ok(profile);
      }
      case 'profile:clear':
        cancelProfileFlush();
        cachedProfiles = [];
        await browser.storage.local.remove(PROFILE_KEY);
        return ok(true);
      case 'cache:clear':
        await clearCache();
        return ok(true);
      default:
        return fail(new Error('unknown message'));
    }
  } catch (error) {
    return fail(error);
  }
}

export default defineBackground(() => {
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (STORAGE_KEY in changes) {
      cachedSettings = changes[STORAGE_KEY]?.newValue !== undefined
        ? mergeSettings(changes[STORAGE_KEY].newValue)
        : undefined;
      settingsLoad = undefined;
    }
    if (PROFILE_KEY in changes) {
      cachedProfiles = undefined;
      profilesLoad = undefined;
    }
  });

  browser.runtime.onMessage.addListener((message, sender) => handle(message as Message, sender));

  browser.commands.onCommand.addListener(async (command) => {
    if (command !== 'toggle-translation') return;
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab?.id !== undefined) {
      await browser.tabs.sendMessage(tab.id, { type: 'ui:toggle' }).catch(() => undefined);
    }
  });
});
