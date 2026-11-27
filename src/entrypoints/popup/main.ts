import { LANGUAGES } from '../../lib/languages';
import { send } from '../../lib/messages';
import { sitePolicyFor } from '../../lib/settings';
import type { Settings, SitePolicy, Status } from '../../lib/types';

let settings: Settings;
let tabId: number | undefined;
let origin = '';

const target = document.querySelector<HTMLSelectElement>('#target')!;
const status = document.querySelector<HTMLParagraphElement>('#status')!;
const badge = document.querySelector<HTMLSpanElement>('#badge')!;
const serverStatus = document.querySelector<HTMLParagraphElement>('#server-status')!;
const policyField = document.querySelector<HTMLFieldSetElement>('#site-policy')!;
const policyInputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="site-policy"]'));

for (const language of LANGUAGES) {
  const option = document.createElement('option');
  option.value = language.code;
  option.textContent = `${language.label} (${language.code})`;
  target.append(option);
}

function currentPolicy(): SitePolicy | 'auto' {
  return (origin ? sitePolicyFor(settings, origin) : undefined) ?? 'auto';
}

function renderPolicy(): void {
  policyField.hidden = origin === '';
  const policy = currentPolicy();
  for (const input of policyInputs) input.checked = input.value === policy;
}

function renderStatus(next: Status): void {
  badge.dataset.state = next.state;
  badge.textContent = next.state === 'translating'
    ? `${next.translated}/${next.total}`
    : next.state === 'done' ? '完了' : next.state === 'error' ? 'エラー' : '—';
  status.textContent = next.message
    ?? (next.state === 'translating'
      ? `翻訳中… ${next.translated}/${next.total}`
      : next.state === 'done' ? `翻訳しました（${next.translated} ブロック）`
        : next.state === 'already-target' ? 'このページは翻訳先の言語です'
          : '待機中');
}

async function save(): Promise<void> {
  settings = await send<Settings>({ type: 'settings:set', settings });
  target.value = settings.targetLang;
  renderPolicy();
}

async function refreshStatus(): Promise<void> {
  if (tabId === undefined) return;
  try {
    // Commands are broadcast to every same-origin frame, but the badge shows the page.
    const next = await browser.tabs.sendMessage(tabId, { type: 'ui:status' }, { frameId: 0 }) as Status;
    renderStatus(next);
  } catch {
    renderStatus({ state: 'idle', translated: 0, total: 0, message: 'このページでは利用できません' });
  }
}

function refreshSoon(): void {
  window.setTimeout(() => void refreshStatus(), 200);
  window.setTimeout(() => void refreshStatus(), 1_200);
}

async function sendToTab(message: { type: string }): Promise<void> {
  if (tabId === undefined) return;
  try {
    await browser.tabs.sendMessage(tabId, message);
    refreshSoon();
  } catch {
    renderStatus({ state: 'idle', translated: 0, total: 0, message: 'このページでは利用できません' });
  }
}

async function applyPolicy(value: string): Promise<void> {
  if (!origin) {
    renderPolicy();
    return;
  }
  const policies = { ...settings.sitePolicies };
  if (value === 'always' || value === 'never') policies[origin] = value;
  else delete policies[origin];
  settings.sitePolicies = policies;
  await save();
  refreshSoon();
}

async function init(): Promise<void> {
  settings = await send<Settings>({ type: 'settings:get' });
  target.value = settings.targetLang;

  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id;
  if (tab?.url) {
    try {
      const url = new URL(tab.url);
      origin = url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : '';
    } catch {
      origin = '';
    }
  }
  renderPolicy();

  const probe = await send<{ ok: boolean; models: string[] }>({ type: 'probe' }).catch(() => ({ ok: false, models: [] }));
  serverStatus.textContent = probe.ok
    ? `PLaMo: ${settings.model}`
    : `PLaMo に接続できません（${settings.endpoint}）`;
  await refreshStatus();
}

target.addEventListener('change', async () => {
  settings.targetLang = target.value;
  await save();
  await sendToTab({ type: 'ui:translate' });
});

document.querySelector('#translate')?.addEventListener('click', () => { void sendToTab({ type: 'ui:translate' }); });
document.querySelector('#restore')?.addEventListener('click', () => { void sendToTab({ type: 'ui:restore' }); });
document.querySelector('#pick')?.addEventListener('click', () => { void sendToTab({ type: 'ui:pick' }); });
document.querySelector('#options')?.addEventListener('click', () => { void browser.runtime.openOptionsPage(); });

for (const input of policyInputs) {
  input.addEventListener('change', () => {
    if (input.checked) void applyPolicy(input.value);
  });
}

void init();
