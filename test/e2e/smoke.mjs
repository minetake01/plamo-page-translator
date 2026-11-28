import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const ext = join(root, '.output', 'chrome-mv3');
const fixture = join(root, 'test', 'fixtures', 'article.html');
const artifacts = join(root, 'artifacts', 'e2e');
const plamoEndpoint = process.env.PLAMO_ENDPOINT ?? 'http://127.0.0.1:45871/v1';
await mkdir(artifacts, { recursive: true });

let geminiRequests = 0;
let geminiHadImage = false;
const geminiKinds = [];
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
  if (pathname === '/decisions' && request.method === 'POST') {
    geminiRequests += 1;
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    geminiKinds.push(Object.keys(body.questions ?? {}));
    geminiHadImage = geminiHadImage || JSON.stringify(body.input).includes('"image"');
    const image = (body.input ?? []).find((part) => part?.type === 'image');
    if (image?.data) {
      await writeFile(join(artifacts, 'gemini-input.jpg'), Buffer.from(image.data, 'base64'));
    }
    const answers = {};
    for (const [id, question] of Object.entries(body.questions ?? {})) {
      const text = question?.instructions ?? '';
      const isTranslate = /<(main|article|section|h[1-6]|p)>/.test(text);
      if (question?.type === 'noul') {
        answers[id] = {
          type: 'noul',
          noul: isTranslate ? 0.95 : 0.05,
          confidence: 0.95,
        };
      } else {
        answers[id] = {
          type: 'choice',
          choice: isTranslate ? 'translate' : 'skip',
          confidence: 0.95,
          probabilities: {},
        };
      }
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ answers, usage: { total_input_tokens: 100, total_output_tokens: 0 } }));
    return;
  }
  if (pathname === '/article.html') {
    const html = await readFile(fixture, 'utf8');
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
    return;
  }
  if (pathname === '/article2.html') {
    const html = (await readFile(fixture, 'utf8')).replace(
      'How regional failover works',
      'How regional failover works, part two',
    );
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
    return;
  }
  if (pathname === '/japanese.html') {
    const html = await readFile(join(root, 'test', 'fixtures', 'japanese-lang-mismatch.html'), 'utf8');
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
    return;
  }
  if (pathname === '/mixed.html') {
    const html = await readFile(join(root, 'test', 'fixtures', 'mixed.html'), 'utf8');
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html);
    return;
  }
  response.writeHead(404);
  response.end('not found');
});
await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
const port = server.address().port;

// A reused profile keeps running the previous build's service worker.
const profileDir = join(root, '.output', 'e2e-profile');
await rm(profileDir, { recursive: true, force: true });
const context = await chromium.launchPersistentContext(profileDir, {
  headless: false,
  viewport: { width: 1280, height: 900 },
  args: [
    `--disable-extensions-except=${ext}`,
    `--load-extension=${ext}`,
    '--no-first-run',
    '--no-default-browser-check',
  ],
});

try {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 15_000 });
  const stored = await worker.evaluate(async (settings) => {
    await chrome.storage.local.set({ 'plamo-settings': settings });
    return chrome.storage.local.get('plamo-settings');
  }, {
    protocol: 'plamo',
    endpoint: plamoEndpoint,
    model: 'plamo-3-translate',
    apiKey: '',
    targetLang: 'ja',
    form: 'polite',
    autoTranslate: true,
    sitePolicies: {},
    timeoutMs: 20_000,
    concurrency: 2,
    addSpecialTokens: true,
    langChange: true,
    shortTextMin: 2,
    geminiEnabled: true,
    geminiApiKey: 'test',
    geminiEndpoint: `http://127.0.0.1:${port}/decisions`,
    geminiScreenshot: true,
    testMode: true,
  });

  console.log('stored settings', JSON.stringify(stored));
  const page = await context.newPage();
  const errors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
    console.log(`[page:${message.type()}]`, message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  worker.on('console', (message) => console.log(`[worker:${message.type()}]`, message.text()));
  await page.goto(`http://127.0.0.1:${port}/article.html`, { waitUntil: 'domcontentloaded' });
  try {
    await page.waitForFunction(() => document.documentElement.dataset.plamoState === 'done', null, { timeout: 45_000 });
  } catch (error) {
    const debug = await page.evaluate(() => ({
      state: document.documentElement.dataset.plamoState,
      stats: document.documentElement.dataset.plamoStats,
      h1: document.querySelector('h1')?.textContent,
      body: document.body?.textContent?.slice(0, 200),
    }));
    console.log('TIMEOUT DEBUG', JSON.stringify({ debug, errors }, null, 2));
    await page.screenshot({ path: join(artifacts, 'article-timeout.png'), fullPage: true });
    throw error;
  }
  await page.screenshot({ path: join(artifacts, 'article-after.png'), fullPage: true });

  const result = await page.evaluate(() => ({
    state: document.documentElement.dataset.plamoState,
    h1: document.querySelector('h1')?.textContent,
    firstParagraph: document.querySelector('main p')?.textContent,
    nav: document.querySelector('nav')?.textContent,
    anchor: document.querySelector('main a')?.getAttribute('href'),
    anchorCount: document.querySelectorAll('main a').length,
    strongCount: document.querySelectorAll('main strong').length,
    code: document.querySelector('main code')?.textContent,
    lang: document.querySelector('main')?.getAttribute('lang'),
  }));
  console.log(JSON.stringify({ ...result, geminiRequests, geminiHadImage, geminiKinds, errors }, null, 2));

  await page.goto(`http://127.0.0.1:${port}/article2.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.dataset.plamoState === 'done', null, { timeout: 45_000 });
  const second = await page.evaluate(() => ({
    state: document.documentElement.dataset.plamoState,
    h1: document.querySelector('h1')?.textContent,
  }));
  console.log(JSON.stringify({ second, geminiRequestsAfterSecondPage: geminiRequests }, null, 2));

  await page.goto(`http://127.0.0.1:${port}/japanese.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.dataset.plamoState === 'already-target', null, { timeout: 20_000 });
  const japanese = await page.evaluate(() => ({
    state: document.documentElement.dataset.plamoState,
    h1: document.querySelector('h1')?.textContent,
    text: document.querySelector('main')?.textContent?.slice(0, 80),
  }));
  console.log(JSON.stringify({ japanese }, null, 2));
  await page.screenshot({ path: join(artifacts, 'japanese-after.png'), fullPage: true });

  await page.goto(`http://127.0.0.1:${port}/mixed.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.dataset.plamoState === 'already-target', null, { timeout: 20_000 });
  const declared = await page.evaluate(() => ({
    state: document.documentElement.dataset.plamoState,
    japaneseHeading: document.querySelector('main > h1')?.textContent,
    englishHeading: document.querySelector('article h2')?.textContent,
    englishParagraph: document.querySelector('article p')?.textContent,
  }));
  console.log(JSON.stringify({ declared }, null, 2));
  await page.screenshot({ path: join(artifacts, 'mixed-declared-target.png'), fullPage: true });
  const englishHeadingSource = 'How regional failover works';
  const englishParagraphSource = 'When a primary region becomes unavailable, the control plane promotes a standby region and updates the global DNS record.';
  if (declared.state !== 'already-target'
    || declared.japaneseHeading !== '海外の掲示板から'
    || declared.englishHeading !== englishHeadingSource
    || declared.englishParagraph !== englishParagraphSource) {
    throw new Error(`a page declaring the target language was translated: ${JSON.stringify(declared)}`);
  }

  // Asking for the translation is what turns it on; the Japanese blocks stay as they are.
  const toTab = (message) => worker.evaluate(async (msg) => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return chrome.tabs.sendMessage(tab.id, msg);
  }, message);
  await toTab({ type: 'ui:translate' });
  await page.waitForFunction(() => document.documentElement.dataset.plamoState === 'done', null, { timeout: 45_000 });
  const mixed = await page.evaluate(() => ({
    state: document.documentElement.dataset.plamoState,
    pageLang: JSON.parse(document.documentElement.dataset.plamoStats ?? '{}').pageLang,
    japaneseHeading: document.querySelector('main > h1')?.textContent,
    japaneseNote: document.querySelector('main > p')?.textContent,
    englishHeading: document.querySelector('article h2')?.textContent,
    englishParagraph: document.querySelector('article p')?.textContent,
    japaneseComment: document.querySelectorAll('section p')[1]?.textContent,
  }));
  console.log(JSON.stringify({ mixed }, null, 2));
  await page.screenshot({ path: join(artifacts, 'mixed-after.png'), fullPage: true });
  const mixedOk = mixed.japaneseHeading === '海外の掲示板から'
    && mixed.japaneseNote?.startsWith('このページでは')
    && mixed.englishHeading !== englishHeadingSource
    && (mixed.englishHeading?.length ?? 0) > 0
    && mixed.englishParagraph !== englishParagraphSource
    && (mixed.englishParagraph?.length ?? 0) > 0
    && mixed.japaneseComment === 'これは日本語のコメントです。翻訳しないでください。';
  if (!mixedOk) {
    throw new Error(`mixed language page was not handled as expected: ${JSON.stringify(mixed)}`);
  }

  await toTab({ type: 'ui:restore' });
  await page.waitForTimeout(800);
  const restored = await page.evaluate(() => ({
    state: document.documentElement.dataset.plamoState,
    englishHeading: document.querySelector('article h2')?.textContent,
    englishParagraph: document.querySelector('article p')?.textContent,
  }));
  console.log(JSON.stringify({ restored }, null, 2));
  if (restored.englishHeading !== englishHeadingSource || restored.englishParagraph !== englishParagraphSource) {
    throw new Error(`restore did not return the source: ${JSON.stringify(restored)}`);
  }

  const siteOrigin = `http://127.0.0.1:${port}`;
  const setSettings = (patch) => worker.evaluate(async (settingsPatch) => {
    const key = 'plamo-settings';
    const current = await chrome.storage.local.get(key);
    await chrome.storage.local.set({ [key]: { ...current[key], ...settingsPatch } });
  }, patch);

  await setSettings({ autoTranslate: false, sitePolicies: { [siteOrigin]: 'always' } });
  await page.goto(`${siteOrigin}/article.html?policy=always`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.dataset.plamoState === 'done', null, { timeout: 45_000 });
  const always = await page.evaluate(() => ({
    state: document.documentElement.dataset.plamoState,
    h1: document.querySelector('h1')?.textContent,
  }));
  console.log(JSON.stringify({ always }, null, 2));

  await setSettings({ autoTranslate: true, sitePolicies: { [siteOrigin]: 'never' } });
  await page.goto(`${siteOrigin}/article.html?policy=never`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const root = document.documentElement;
    return Boolean(root.dataset.plamoStats) && root.dataset.plamoState === 'idle';
  }, null, { timeout: 20_000 });
  const never = await page.evaluate(() => ({
    state: document.documentElement.dataset.plamoState,
    h1: document.querySelector('h1')?.textContent,
    message: document.documentElement.dataset.plamoStats,
  }));
  console.log(JSON.stringify({ never }, null, 2));
  await page.screenshot({ path: join(artifacts, 'site-never.png'), fullPage: true });

  await setSettings({ autoTranslate: true, sitePolicies: {} });
  await page.goto(`${siteOrigin}/article.html?policy=auto`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.dataset.plamoState === 'done', null, { timeout: 45_000 });

  await setSettings({ sitePolicies: { [siteOrigin]: 'always' } });
  const extensionId = await worker.evaluate(() => chrome.runtime.id);
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.waitForSelector('#server-status');
  await popup.waitForTimeout(500);
  const popupText = await popup.evaluate(() => document.body.innerText);
  await popup.screenshot({ path: join(artifacts, 'popup.png') });
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/options.html`);
  await options.waitForSelector('#endpoint');
  const optionsEndpoint = await options.inputValue('#endpoint');
  const siteRule = await options.evaluate(() => document.querySelector('#site-rules')?.textContent?.trim() ?? '');
  await options.screenshot({ path: join(artifacts, 'options.png'), fullPage: true });
  console.log(JSON.stringify({ extensionId, popupText: popupText.slice(0, 200), optionsEndpoint, siteRule }, null, 2));
} finally {
  await context.close();
  server.close();
}
