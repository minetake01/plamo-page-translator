import { clampConcurrency, DEFAULT_CONCURRENCY } from '../../lib/concurrency';
import { LANGUAGES } from '../../lib/languages';
import { send } from '../../lib/messages';
import type { Settings } from '../../lib/types';

const $ = <T extends HTMLElement>(selector: string): T => {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`missing element: ${selector}`);
  return element;
};

const protocol = $<HTMLSelectElement>('#protocol');
const endpoint = $<HTMLInputElement>('#endpoint');
const model = $<HTMLInputElement>('#model');
const apiKey = $<HTMLInputElement>('#apiKey');
const timeoutMs = $<HTMLInputElement>('#timeoutMs');
const concurrency = $<HTMLInputElement>('#concurrency');
const addSpecialTokens = $<HTMLInputElement>('#addSpecialTokens');
const targetLang = $<HTMLSelectElement>('#targetLang');
const form = $<HTMLSelectElement>('#form');
const autoTranslate = $<HTMLInputElement>('#autoTranslate');
const langChange = $<HTMLInputElement>('#langChange');
const shortTextMin = $<HTMLInputElement>('#shortTextMin');
const geminiEnabled = $<HTMLInputElement>('#geminiEnabled');
const geminiApiKey = $<HTMLInputElement>('#geminiApiKey');
const geminiEndpoint = $<HTMLInputElement>('#geminiEndpoint');
const geminiScreenshot = $<HTMLInputElement>('#geminiScreenshot');
const keyField = $<HTMLElement>('#key-field');
const probeResult = $<HTMLSpanElement>('#probe-result');
const geminiResult = $<HTMLSpanElement>('#gemini-result');
const saveResult = $<HTMLParagraphElement>('#save-result');
const siteRules = $<HTMLUListElement>('#site-rules');
const siteRulesEmpty = $<HTMLParagraphElement>('#site-rules-empty');

for (const language of LANGUAGES) {
  const option = document.createElement('option');
  option.value = language.code;
  option.textContent = `${language.label} (${language.code})`;
  targetLang.append(option);
}

let settings: Settings;

function renderSiteRules(): void {
  siteRules.replaceChildren();
  const entries = Object.entries(settings.sitePolicies).sort(([a], [b]) => a.localeCompare(b));
  siteRulesEmpty.hidden = entries.length > 0;
  for (const [siteOrigin, policy] of entries) {
    const item = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'origin';
    name.textContent = siteOrigin;
    const select = document.createElement('select');
    select.setAttribute('aria-label', `${siteOrigin} の翻訳`);
    for (const [value, text] of [['always', '常に翻訳'], ['never', '翻訳しない']] as const) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = text;
      select.append(option);
    }
    select.value = policy;
    select.addEventListener('change', () => {
      settings.sitePolicies = {
        ...settings.sitePolicies,
        [siteOrigin]: select.value === 'never' ? 'never' : 'always',
      };
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '削除';
    remove.addEventListener('click', () => {
      const next = { ...settings.sitePolicies };
      delete next[siteOrigin];
      settings.sitePolicies = next;
      renderSiteRules();
    });
    item.append(name, select, remove);
    siteRules.append(item);
  }
}

function apply(settingsValue: Settings): void {
  protocol.value = settingsValue.protocol;
  endpoint.value = settingsValue.endpoint;
  model.value = settingsValue.model;
  apiKey.value = settingsValue.apiKey;
  timeoutMs.value = String(settingsValue.timeoutMs);
  concurrency.value = String(settingsValue.concurrency);
  addSpecialTokens.checked = settingsValue.addSpecialTokens;
  targetLang.value = settingsValue.targetLang;
  form.value = settingsValue.form;
  autoTranslate.checked = settingsValue.autoTranslate;
  langChange.checked = settingsValue.langChange;
  shortTextMin.value = String(settingsValue.shortTextMin);
  geminiEnabled.checked = settingsValue.geminiEnabled;
  geminiApiKey.value = settingsValue.geminiApiKey;
  geminiEndpoint.value = settingsValue.geminiEndpoint;
  geminiScreenshot.checked = settingsValue.geminiScreenshot;
  keyField.dataset.hidden = settingsValue.protocol === 'plamo' ? 'true' : 'false';
  renderSiteRules();
}

function read(): Settings {
  return {
    ...settings,
    protocol: protocol.value === 'openai-chat' ? 'openai-chat' : 'plamo',
    endpoint: endpoint.value.trim(),
    model: model.value.trim(),
    apiKey: apiKey.value,
    timeoutMs: Number(timeoutMs.value) || 20_000,
    concurrency: clampConcurrency(Number(concurrency.value) || DEFAULT_CONCURRENCY),
    addSpecialTokens: addSpecialTokens.checked,
    targetLang: targetLang.value,
    form: form.value === 'plain' ? 'plain' : 'polite',
    autoTranslate: autoTranslate.checked,
    langChange: langChange.checked,
    shortTextMin: Math.max(1, Number(shortTextMin.value) || 2),
    geminiEnabled: geminiEnabled.checked,
    geminiApiKey: geminiApiKey.value,
    geminiEndpoint: geminiEndpoint.value.trim(),
    geminiScreenshot: geminiScreenshot.checked,
  };
}

async function init(): Promise<void> {
  settings = await send<Settings>({ type: 'settings:get' });
  apply(settings);
}

protocol.addEventListener('change', () => {
  keyField.dataset.hidden = protocol.value === 'plamo' ? 'true' : 'false';
});

$('#probe').addEventListener('click', async () => {
  probeResult.textContent = '確認中…';
  const saved = await send<Settings>({ type: 'settings:set', settings: read() });
  settings = saved;
  const result = await send<{ ok: boolean; models: string[] }>({ type: 'probe' });
  probeResult.textContent = result.ok
    ? `OK: ${settings.model}`
    : `NG: model=${settings.model} / models=${result.models.join(', ') || 'none'}`;
});

$('#gemini-test').addEventListener('click', async () => {
  geminiResult.textContent = '確認中…';
  const saved = await send<Settings>({ type: 'settings:set', settings: read() });
  settings = saved;
  try {
    const result = await send<{ lang?: string; confidence: number }>({ type: 'gemini:test' });
    geminiResult.textContent = `OK: ${result.lang ?? '?'} (${result.confidence.toFixed(2)})`;
  } catch (error) {
    geminiResult.textContent = `NG: ${error instanceof Error ? error.message : String(error)}`;
  }
});

$('#save').addEventListener('click', async () => {
  settings = await send<Settings>({ type: 'settings:set', settings: read() });
  apply(settings);
  saveResult.textContent = '保存しました。';
  window.setTimeout(() => { saveResult.textContent = ''; }, 2_000);
});

$('#clear-cache').addEventListener('click', async () => {
  await send({ type: 'cache:clear' });
  saveResult.textContent = '翻訳キャッシュを削除しました。';
});

$('#clear-profiles').addEventListener('click', async () => {
  await send({ type: 'profile:clear' });
  saveResult.textContent = '構造プロファイルを削除しました。';
});

void init();
