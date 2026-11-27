import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Regression checks for the translation pipeline:
 * - a wrapped paragraph, text next to a block child, a nested list, an over-long
 *   paragraph and footnote markers are all translated
 * - UI chrome (tabs, timestamps, file names, in-page nav) is left alone
 * - kanji-only blocks on a Latin page are left alone
 * - content rendered after load is translated
 * - "restore" sticks across DOM churn, hash changes and history.pushState
 * - a page that declares the target language stays in the source until translation is asked for
 * - a manual skip rule wins inside a translate region
 * - a table column and the same part of every list item are judged as their own regions
 * - the region editor outlines every region and applies a pick to a column / repeated part
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const ext = join(root, '.output', 'chrome-mv3');
const fixtures = join(root, 'test', 'fixtures');
const profileDir = join(root, '.output', 'regressions-profile');
const plamoEndpoint = process.env.PLAMO_ENDPOINT ?? 'http://127.0.0.1:45871/v1';

const pages = ['wrapped.html', 'chrome.html', 'kanji-only.html', 'dynamic.html', 'article.html', 'ticker.html', 'repeated.html', 'mixed.html'];
const artifacts = join(root, 'artifacts', 'e2e');
await mkdir(artifacts, { recursive: true });
/** The last region request, so the test can see what the judgement model was asked. */
let decision = null;
const ticker = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Live blog</title></head><body><main>
<h1>Live coverage of the launch</h1>
<p>The rocket launch is scheduled for this afternoon and the crew is ready.</p>
<p>Weather conditions are favorable according to the latest forecast.</p>
<p id="clock">Updated 0 seconds ago</p>
</main><script>let n = 0; setInterval(() => { document.getElementById('clock').firstChild.data = 'Updated ' + (++n) + ' seconds ago'; }, 1000);</script></body></html>`;

const server = createServer(async (request, response) => {
  const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
  if (pathname === '/decisions' && request.method === 'POST') {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const image = (body.input ?? []).find((part) => part?.type === 'image');
    if (image?.data) await writeFile(join(artifacts, 'repeated-gemini-input.jpg'), Buffer.from(image.data, 'base64'));
    decision = body;
    // File names (column 1) and build stamps are chrome; everything else is content.
    const answers = Object.fromEntries(Object.entries(body.questions ?? {}).map(([id, question]) => {
      const text = question.instructions ?? '';
      const skip = text.includes('column 1 of') || text.includes('span.stamp');
      return [id, { type: 'choice', choice: skip ? 'skip' : 'translate', confidence: 0.95, probabilities: {} }];
    }));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ answers }));
    return;
  }
  if (pathname === '/ticker.html') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(ticker);
    return;
  }
  const name = pathname.replace(/^\//, '');
  if (!pages.includes(name)) {
    response.writeHead(404);
    response.end('not found');
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(await readFile(join(fixtures, name), 'utf8'));
});
await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
const base = `http://127.0.0.1:${server.address().port}`;

const failures = [];
const check = (name, actual, expected) => {
  if (JSON.stringify(actual) === JSON.stringify(expected)) return;
  failures.push({ name, actual, expected });
};
const checkNot = (name, actual, unexpected) => {
  if (actual !== unexpected) return;
  failures.push({ name, actual, expected: `not ${JSON.stringify(unexpected)}` });
};

await rm(profileDir, { recursive: true, force: true });
const context = await chromium.launchPersistentContext(profileDir, {
  headless: false,
  viewport: { width: 1280, height: 900 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--no-first-run', '--no-default-browser-check'],
});

try {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 15_000 });
  await worker.evaluate(async (endpoint) => {
    await chrome.storage.local.set({ 'plamo-settings': {
      protocol: 'plamo', endpoint, model: 'plamo-3-translate', apiKey: '',
      targetLang: 'ja', form: 'polite', autoTranslate: true, sitePolicies: {},
      timeoutMs: 30_000, concurrency: 2, addSpecialTokens: true, langChange: true,
      shortTextMin: 2, geminiEnabled: false, geminiApiKey: '',
      geminiEndpoint: 'http://127.0.0.1:1/decisions', geminiScreenshot: false, testMode: true,
    } });
  }, plamoEndpoint);

  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  const toTab = (message) => worker.evaluate(async (msg) => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return chrome.tabs.sendMessage(tab.id, msg);
  }, message);
  const state = () => page.evaluate(() => document.documentElement.dataset.plamoState ?? '');
  const text = (selector) => page.evaluate((s) => document.querySelector(s)?.textContent?.replace(/\s+/g, ' ').trim() ?? '', selector);
  const waitState = (wanted, timeout = 90_000) =>
    page.waitForFunction((value) => document.documentElement.dataset.plamoState === value, wanted, { timeout });
  const load = async (name, expected = 'done') => {
    await page.goto(`${base}/${name}`, { waitUntil: 'domcontentloaded' });
    await waitState(expected);
    await page.waitForTimeout(1_500);
  };

  // 1. Units: wrapped paragraphs, text next to a block child, nested list, long text, markers.
  await load('wrapped.html');
  const sources = {
    wrapped: 'When a primary region becomes unavailable, the control plane promotes a standby region and updates the global DNS record.',
    inner: 'Paragraph inside the div.',
    long: 'The control plane keeps a replicated log of every routing change so that a standby region can catch up without losing writes.',
    links: 'Read the overview and the checklist before you start.',
  };
  for (const [id, source] of Object.entries({ wrapped: sources.wrapped, inner: sources.inner, long: sources.long })) {
    checkNot(`wrapped: #${id} translated`, await text(`#${id}`), source);
    checkNot(`wrapped: #${id} keeps no English source`, (await text(`#${id}`))?.includes(source.slice(0, 40)), true);
  }
  checkNot('wrapped: mixed block text translated', await text('#mixed-block'), 'This text sits directly in a div before a paragraph. Paragraph inside the div.');
  checkNot('wrapped: nested list parent translated', await text('#nested > li'), 'Parent list item text Child list item text');
  checkNot('wrapped: footnote markers kept but translated', await text('#footnote'), 'As described in【1】, the standby region【2】 takes over automatically.');
  check('wrapped: many links translated', /[\u3040-\u30ff]/.test(await text('#links')), true);
  check('wrapped: links kept', await page.evaluate(() => document.querySelectorAll('#links a').length), 24);

  // 2. UI chrome stays untouched.
  await load('chrome.html');
  check('chrome: tab labels', await page.evaluate(() => Array.from(document.querySelectorAll('[role=tab]')).map((e) => e.textContent.trim())), ['Code', 'Issues', 'Pull requests']);
  check('chrome: timestamps', await page.evaluate(() => Array.from(document.querySelectorAll('time')).map((e) => e.textContent.trim())), ['Nov 1, 2026', 'Nov 2, 2026']);
  check('chrome: file names', await page.evaluate(() => Array.from(document.querySelectorAll('.file-name')).map((e) => e.textContent.trim())), ['src', 'README.md']);
  check('chrome: in-page nav', await page.evaluate(() => Array.from(document.querySelectorAll('nav a')).map((e) => e.textContent.trim())), ['Table of contents', 'Installation']);
  check('chrome: footer', await text('footer'), 'Privacy · Terms · Status · Contact');
  checkNot('chrome: article heading translated', await text('article h2'), 'About this project');
  checkNot('chrome: article body translated', await text('article p'), 'This project translates web pages with a local model.');

  // 3. Kanji-only blocks on a page whose other text is English.
  await load('kanji-only.html');
  check('kanji: district name', await text('main h2'), '東京都渋谷区');
  check('kanji: company name', await page.evaluate(() => document.querySelectorAll('main p')[1]?.textContent.trim()), '株式会社東京観光');
  check('kanji: date', await page.evaluate(() => document.querySelectorAll('main p')[2]?.textContent.trim()), '2026年11月27日');
  checkNot('kanji: English heading translated', await text('main h1'), 'Tokyo travel guide');

  // 4. Content rendered after load.
  await page.goto(`${base}/dynamic.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('h1')?.textContent !== 'Loaded later', null, { timeout: 60_000 }).catch(() => undefined);
  checkNot('dynamic: late content translated', await text('main h1'), 'Loaded later');

  // 5. Restore sticks.
  await load('article.html');
  check('restore: translated first', await text('h1'), 'リージョンフェイルオーバーの仕組み');
  await toTab({ type: 'ui:toggle' });
  await page.waitForTimeout(800);
  check('restore: toggle restores', await text('h1'), 'How regional failover works');
  await page.evaluate(() => { location.hash = 'section-2'; });
  await page.waitForTimeout(4_000);
  check('restore: hash change keeps the original', await text('h1'), 'How regional failover works');
  await page.evaluate(() => history.pushState({}, '', '/article.html?page=2'));
  await page.waitForTimeout(4_000);
  check('restore: pushState keeps the original', await text('h1'), 'How regional failover works');
  check('restore: state stays idle', await state(), 'idle');

  // 6. A page that rewrites its text every second must not undo the restore.
  await load('ticker.html');
  check('ticker: translated', await text('h1'), '打ち上げの実況中継');
  await toTab({ type: 'ui:toggle' });
  await page.waitForTimeout(4_000);
  check('ticker: toggle restores', await text('h1'), 'Live coverage of the launch');
  await page.waitForTimeout(4_000);
  check('ticker: restore survives DOM churn', await text('h1'), 'Live coverage of the launch');
  await toTab({ type: 'ui:translate' });
  await waitState('done');
  check('ticker: translate after restore', await text('h1'), '打ち上げの実況中継');

  // 7. A page that declares the target language stays in the source until translation is asked for.
  await load('mixed.html', 'already-target');
  const mixed = {
    japaneseHeading: '海外の掲示板から',
    englishHeading: 'How regional failover works',
    englishParagraph: 'When a primary region becomes unavailable, the control plane promotes a standby region and updates the global DNS record.',
    japaneseComment: 'これは日本語のコメントです。翻訳しないでください。',
  };
  check('declared target: English quote left in the source', await text('article h2'), mixed.englishHeading);
  check('declared target: English paragraph left in the source', await text('article p'), mixed.englishParagraph);
  await toTab({ type: 'ui:translate' });
  await waitState('done');
  await page.waitForTimeout(1_500);
  checkNot('declared target: manual translate translates the quote', await text('article h2'), mixed.englishHeading);
  checkNot('declared target: manual translate translates the paragraph', await text('article p'), mixed.englishParagraph);
  check('declared target: manual translate keeps the Japanese heading', await text('main > h1'), mixed.japaneseHeading);
  check('declared target: manual translate keeps the Japanese comment', await text('section p:last-of-type'), mixed.japaneseComment);
  await toTab({ type: 'ui:restore' });
  await page.waitForTimeout(800);
  check('declared target: restore returns the quote', await text('article h2'), mixed.englishHeading);
  check('declared target: restore returns the paragraph', await text('article p'), mixed.englishParagraph);

  // The site policy "always" is an explicit request, so it does not wait for the popup.
  const setSitePolicies = (policies) => worker.evaluate(async (next) => {
    const key = 'plamo-settings';
    const current = await chrome.storage.local.get(key);
    await chrome.storage.local.set({ [key]: { ...current[key], sitePolicies: next } });
  }, policies);
  await setSitePolicies({ [base]: 'always' });
  await load('mixed.html');
  check('declared target: "always" translates without asking', /[\u3040-\u30ff]/.test(await text('article h2')), true);
  check('declared target: "always" keeps the Japanese heading', await text('main > h1'), mixed.japaneseHeading);
  await setSitePolicies({});

  // 8. Manual skip rule wins inside a translate region.
  await load('wrapped.html');
  await worker.evaluate(async () => {
    const key = 'plamo-profiles';
    const stored = await chrome.storage.local.get(key);
    const profile = stored[key].find((candidate) => candidate.pathPattern === '/wrapped.html');
    profile.regions.unshift({ target: { kind: 'selector', selector: '#wrapped' }, action: 'skip', source: 'manual', confidence: 1, scope: 'profile' });
    await chrome.storage.local.set({ [key]: stored[key] });
  });
  await load('wrapped.html');
  check('picker: skip rule keeps the source', await text('#wrapped'), sources.wrapped);
  checkNot('picker: neighbours still translated', await text('#inner'), sources.inner);

  // 9. Repeated structures are split into a region per column / per shared part.
  await worker.evaluate(async (endpoint) => {
    const key = 'plamo-settings';
    const current = await chrome.storage.local.get(key);
    await chrome.storage.local.set({ [key]: { ...current[key], geminiEnabled: true, geminiApiKey: 'test', geminiEndpoint: endpoint, geminiScreenshot: true } });
  }, `${base}/decisions`);
  await load('repeated.html');
  await page.screenshot({ path: join(artifacts, 'repeated-after.png'), fullPage: true });
  const questions = Object.values(decision?.questions ?? {}).map((question) => question.instructions);
  check('repeated: a question per table column', questions.filter((text) => text.includes(' of 2 in a table')).length, 2);
  check('repeated: a question per list part', questions.filter((text) => text.includes('repeated <li> items')).length, 2);
  const cells = await page.evaluate(() => Array.from(document.querySelectorAll('#files tbody tr')).map((row) => Array.from(row.cells).map((cell) => cell.textContent.trim())));
  check('repeated: file name column kept', cells.map((row) => row[0]), ['acme-cli-linux.tar.gz', 'acme-cli-macos.zip', 'acme-agent.msi']);
  check('repeated: description column translated', cells.every((row) => /[\u3040-\u30ff\u4e00-\u9fff]/.test(row[1])), true);
  check('repeated: stamps kept', await page.evaluate(() => Array.from(document.querySelectorAll('.stamp')).map((e) => e.textContent.trim())), ['build 2026.11.3', 'build 2026.11.2', 'build 2026.11.1']);
  check('repeated: titles translated', await page.evaluate(() => Array.from(document.querySelectorAll('#posts h3')).every((e) => /[\u3040-\u30ff\u4e00-\u9fff]/.test(e.textContent))), true);

  // 10. The editor can widen a pick to its table column.
  await toTab({ type: 'ui:restore' });
  await page.waitForTimeout(500);
  await toTab({ type: 'ui:preview' });
  await page.waitForFunction(() => Boolean(document.querySelector('[data-plamo-own="true"]')?.shadowRoot?.querySelector('.box')), null, { timeout: 10_000 });
  const description = page.locator('#files tbody tr:first-child td:nth-child(2)');
  await description.hover();
  await description.click();
  await page.locator('button[data-scope="column"]').click();
  await page.screenshot({ path: join(artifacts, 'repeated-picker-column.png') });
  await page.locator('button[data-action="skip"]').click();
  await waitState('done');
  await page.waitForTimeout(1_500);
  const afterPick = await page.evaluate(() => Array.from(document.querySelectorAll('#files tbody tr')).map((row) => row.cells[1].textContent.trim()));
  check('picker: column skip keeps every description', afterPick, ['Command line tool for Linux servers', 'Command line tool for macOS laptops', 'Background agent for Windows machines']);
  check('picker: rest still translated', /[\u3040-\u30ff]/.test(await text('h1')), true);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  // 11. The editor outlines every region and can flip a region or a picked part.
  await toTab({ type: 'ui:restore' });
  await page.waitForTimeout(500);
  await toTab({ type: 'ui:preview' });
  await page.waitForFunction(() => Boolean(document.querySelector('[data-plamo-own="true"]')?.shadowRoot?.querySelector('.box')), null, { timeout: 10_000 });
  const overlay = () => page.evaluate(() => {
    const root = document.querySelector('[data-plamo-own="true"]')?.shadowRoot;
    return {
      open: Boolean(root),
      count: root?.querySelector('.count')?.textContent ?? '',
      boxes: Array.from(root?.querySelectorAll('.box') ?? []).map((box) => ({
        region: box.dataset.region ?? '',
        className: box.className,
      })),
    };
  });
  const boxFor = (selector) => page.evaluate((query) => {
    const root = document.querySelector('[data-plamo-own="true"]')?.shadowRoot;
    const target = document.querySelector(query);
    if (!root || !target) return null;
    const hit = target.getBoundingClientRect();
    const x = hit.left + hit.width / 2;
    const y = hit.top + hit.height / 2;
    let best = null;
    let bestArea = Number.POSITIVE_INFINITY;
    for (const box of root.querySelectorAll('.box')) {
      const rect = box.getBoundingClientRect();
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;
      const area = rect.width * rect.height;
      if (area >= bestArea) continue;
      bestArea = area;
      best = { region: box.dataset.region ?? '', className: box.className };
    }
    return best;
  }, selector);
  const before = await overlay();
  const descriptionBox = await boxFor('#files tbody tr:first-child td:nth-child(2)');
  const titleBox = await boxFor('#posts h3');
  check('editor: outlines are open', before.open, true);
  check('editor: enabled and disabled regions are marked', before.boxes.some((box) => box.className.includes('enabled')) && before.boxes.some((box) => box.className.includes('disabled')), true);
  check('editor: counts the enabled regions', /^\d+ \/ \d+ 領域を翻訳$/.test(before.count), true);
  check('editor: the skipped column is disabled', descriptionBox?.className.includes('disabled'), true);
  check('editor: the title part is enabled', titleBox?.className.includes('enabled'), true);

  await page.locator('#files tbody tr:first-child td:nth-child(2)').click();
  await page.locator('button[data-scope="column"]').click();
  await page.locator('button[data-action="translate"]').click();
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('#files tbody tr')).every((row) => /[\u3040-\u30ff]/.test(row.cells[1].textContent)),
    null,
    { timeout: 60_000 },
  );
  check('editor: enabling a region translates it', await page.evaluate(
    () => Array.from(document.querySelectorAll('#files tbody tr')).every((row) => /[\u3040-\u30ff]/.test(row.cells[1].textContent)),
  ), true);
  const afterEnable = await overlay();
  const enabledBox = await boxFor('#files tbody tr:first-child td:nth-child(2)');
  check('editor: the outline follows the new state', enabledBox?.region === descriptionBox?.region && enabledBox?.className.includes('enabled'), true);
  check('editor: the count follows', afterEnable.count !== before.count, true);

  await page.locator('#posts h3').first().click();
  await page.locator('button[data-scope="repeated"]').click();
  await page.locator('button[data-action="skip"]').click();
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('#posts h3')).every((element) => /[A-Za-z]/.test(element.textContent)),
    null,
    { timeout: 60_000 },
  );
  check('editor: skipping a picked part restores it', await page.evaluate(
    () => Array.from(document.querySelectorAll('#posts h3')).map((element) => element.textContent.trim()),
  ), ['Faster uploads', 'Smaller installers', 'Better error messages']);
  check('editor: the rest stays translated', /[\u3040-\u30ff\u4e00-\u9fff]/.test(await text('main h1')), true);

  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  check('editor: Esc closes the overlay', await page.evaluate(() => !document.querySelector('[data-plamo-own="true"]')), true);

  check('no page errors', errors.length, 0);
} finally {
  await context.close();
  server.close();
}

if (failures.length > 0) {
  console.error(JSON.stringify({ failed: failures.length, failures }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true }));
