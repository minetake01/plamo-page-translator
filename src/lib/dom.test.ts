import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildRuleIndex,
  collectPreviewRegions,
  collectRegions,
  effectiveAction,
  findTranslatableUnits,
  pageOptOut,
  pageScope,
  pickerScopes,
  stableSelector,
  tableColumns,
} from './dom';
import type { RegionRule } from './types';

function rule(selector: string, action: RegionRule['action'], source: RegionRule['source'] = 'manual'): RegionRule {
  return { target: { kind: 'selector', selector }, action, source, confidence: 1, scope: 'profile' };
}

function columnRule(table: string, column: number, action: RegionRule['action']): RegionRule {
  return { target: { kind: 'column', table, column }, action, source: 'manual', confidence: 1, scope: 'profile' };
}

function texts(html: string, rules: RegionRule[] = []): string[] {
  document.body.innerHTML = html;
  return findTranslatableUnits(document, rules).map((unit) => unit.text);
}

beforeEach(() => {
  document.body.innerHTML = '';
  document.body.className = '';
  document.head.innerHTML = '';
  document.documentElement.removeAttribute('translate');
});

describe('pageOptOut', () => {
  it('honors the Google notranslate meta', () => {
    const meta = document.createElement('meta');
    meta.name = 'google';
    meta.content = 'notranslate';
    document.head.append(meta);
    expect(pageOptOut(document)).toBe(true);
  });

  it('is false by default', () => {
    expect(pageOptOut(document)).toBe(false);
  });
});

describe('findTranslatableUnits', () => {
  it('skips navigation and code but keeps article text', () => {
    const found = texts(`
      <nav><a href="/">Home</a></nav>
      <main>
        <h1>How it works</h1>
        <p>Hello world.</p>
        <pre><code>console.log(1)</code></pre>
        <p class="notranslate">Do not translate</p>
      </main>`);
    expect(found).toContain('How it works');
    expect(found).toContain('Hello world.');
    expect(found).not.toContain('console.log(1)');
    expect(found).not.toContain('Do not translate');
    expect(found).not.toContain('Home');
  });

  it('keeps text that sits next to a block child', () => {
    const found = texts('<div>This text sits directly in a div before a paragraph.<p>Paragraph inside the div.</p></div>');
    expect(found).toContain('This text sits directly in a div before a paragraph.');
    expect(found).toContain('Paragraph inside the div.');
  });

  it('keeps the text of a list item that contains a nested list', () => {
    const found = texts('<ul><li>Parent list item text<ul><li>Child list item text</li></ul></li></ul>');
    expect(found).toEqual(['Parent list item text', 'Child list item text']);
  });

  it('keeps inline elements that follow a block sibling', () => {
    const found = texts('<div><span>Span text next to a block sibling.</span><div>Block sibling text.</div></div>');
    expect(found).toContain('Span text next to a block sibling.');
    expect(found).toContain('Block sibling text.');
  });

  it('does not pull a pre block into the surrounding text', () => {
    const found = texts('<div>Example below<pre class="x">npm run build</pre></div>');
    expect(found).toEqual(['Example below']);
  });

  it('honors profile skip rules inside a translate region', () => {
    const found = texts('<main><p class="skip-me">Skip this</p><p>Translate this</p></main>', [rule('.skip-me', 'skip')]);
    expect(found).toEqual(['Translate this']);
  });

  it('lets a manual skip beat the inherited translate action of main', () => {
    document.body.innerHTML = '<main><p class="keep">Keep me</p><p>Change me</p></main>';
    const index = buildRuleIndex(document, [rule('.keep', 'skip')]);
    expect(effectiveAction(document.querySelector('.keep')!, index)).toBe('skip');
    expect(effectiveAction(document.querySelectorAll('p')[1]!, index)).toBe('translate');
  });

  it('forces a manual translate rule outside the normal content', () => {
    const found = texts('<nav><span class="force-me">Force this</span></nav><main><p>Main</p></main>', [
      rule('.force-me', 'translate'),
    ]);
    expect(found).toContain('Force this');
  });

  it('skips UI metadata such as time and file names', () => {
    const found = texts(`<main>
      <table><tr><td class="file-name"><a href="/src">src</a></td>
      <td><time datetime="2026-11-01">Nov 1, 2026</time></td></tr></table>
      <p>About this project</p></main>`);
    expect(found).toContain('About this project');
    expect(found.some((text) => text.includes('Nov 1'))).toBe(false);
    expect(found).not.toContain('src');
  });

  it('skips tab bars inside main', () => {
    const found = texts(`<main>
      <div role="tablist"><a role="tab" href="#">Code</a><a role="tab" href="#">Issues</a></div>
      <p>Body paragraph.</p></main>`);
    expect(found).toEqual(['Body paragraph.']);
  });

  it('keeps a notranslate inline span attached to its sentence', () => {
    document.body.innerHTML = '<main><p>Run <span class="notranslate">MyBrand</span> now.</p></main>';
    const units = findTranslatableUnits(document);
    expect(units).toHaveLength(1);
    expect(units[0]?.nodes).toHaveLength(3);
    expect(units[0]?.text).toBe('Run now.');
  });

  it('splits a long text node at sentence boundaries', () => {
    const long = 'This is a long sentence in a long paragraph for testing purposes. '.repeat(20);
    document.body.innerHTML = `<main><p>${long}</p></main>`;
    const units = findTranslatableUnits(document);
    expect(units.length).toBeGreaterThan(1);
    expect(units.every((unit) => unit.text.length <= 900)).toBe(true);
    expect(units.map((unit) => unit.text).join(' ')).toContain('This is a long sentence');
  });

  it('translates a page whose body carries a navigation-mode class', () => {
    document.body.className = 'navigation-with-keyboard';
    document.body.innerHTML = '<main><h1>PhysBones</h1><p>PhysBones add secondary motion to bones.</p></main>';
    expect(findTranslatableUnits(document).map((unit) => unit.text)).toEqual([
      'PhysBones',
      'PhysBones add secondary motion to bones.',
    ]);
  });

  it('translates a page wrapper that carries the text despite a sidebar layout class', () => {
    document.body.innerHTML = `
      <div class="new-page sidebar">
        <section><h2>Install</h2><p>Run the installer and restart the game to load the mod.</p></section>
      </div>
      <div class="normal-page__sidebar"><p>Tags</p></div>`;
    const found = findTranslatableUnits(document).map((unit) => unit.text);
    expect(found).toContain('Install');
    expect(found).toContain('Run the installer and restart the game to load the mod.');
    expect(found).not.toContain('Tags');
  });

  it('keeps skipping a sidebar that is a small part of the page', () => {
    document.body.innerHTML = `<main><p>${'Readable body text. '.repeat(30)}</p></main>
      <div class="sidebar"><a href="/">Home</a> <a href="/docs">Documentation</a></div>`;
    const found = findTranslatableUnits(document).map((unit) => unit.text);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('Readable body text.');
  });

  it('translates the prose of a button', () => {
    document.body.innerHTML = `<main>
      <button type="button"><span>A computer for the heavy work</span><p>Runs code in a private workspace.</p></button>
    </main>`;
    expect(findTranslatableUnits(document).map((unit) => unit.text)).toEqual([
      'A computer for the heavy work',
      'Runs code in a private workspace.',
    ]);
  });
});

describe('table columns', () => {
  const table = `<main><table id="t">
    <tr><th colspan="2">Name and kind</th><th>Notes</th></tr>
    <tr><td rowspan="2">alpha.txt</td><td>file</td><td>First release notes here</td></tr>
    <tr><td>link</td><td>Second release notes here</td></tr>
  </table></main>`;

  it('places cells on the grid across rowspan', () => {
    document.body.innerHTML = table;
    const { columns } = tableColumns(document.querySelector('#t')!);
    expect(columns.map((cells) => cells.map((cell) => cell.textContent))).toEqual([
      ['alpha.txt'],
      ['file', 'link'],
      ['Notes', 'First release notes here', 'Second release notes here'],
    ]);
  });

  it('applies a rule to one column without reaching a spanning header', () => {
    const found = texts(table, [columnRule('#t', 0, 'skip'), columnRule('#t', 1, 'skip')]);
    expect(found).toEqual(['Name and kind', 'Notes', 'First release notes here', 'Second release notes here']);
  });
});

describe('collectRegions', () => {
  /** The regions below `main`, which is itself one region because it switches to translate. */
  const regionsOf = (html: string) => {
    document.body.innerHTML = `<main>${html}</main>`;
    const [main, ...rest] = collectRegions(document, buildRuleIndex(document, []));
    expect(main?.target).toEqual({ kind: 'selector', selector: 'main:nth-of-type(1)' });
    return rest;
  };

  it('splits a table into one region per column', () => {
    const regions = regionsOf(`<table id="files">
      <tr><th>Name</th><th>Message</th></tr>
      <tr><td>src</td><td>Initial commit of the project</td></tr>
      <tr><td>README.md</td><td>Update the documentation</td></tr>
    </table>`);
    expect(regions.map((region) => region.target)).toEqual([
      { kind: 'column', table: '#files', column: 0 },
      { kind: 'column', table: '#files', column: 1 },
    ]);
    expect(regions[0]?.boxes).toHaveLength(3);
    expect(regions[0]?.repeat).toContain('headed "Name"');
  });

  it('splits list items into the parts they share', () => {
    const regions = regionsOf(`<ul id="feed">
      <li><h3>First post title</h3><p>First post summary text.</p></li>
      <li><h3>Second post title</h3><p>Second post summary text.</p></li>
      <li><h3>Third post title</h3><p>Third post summary text.</p></li>
    </ul>`);
    const selectors = regions.map((region) => region.target.kind === 'selector' ? region.target.selector : '');
    expect(selectors).toEqual(['#feed > li > h3:nth-of-type(1)', '#feed > li > p:nth-of-type(1)']);
    expect(regions.every((region) => region.boxes.length === 3)).toBe(true);
    for (const selector of selectors) expect(document.querySelectorAll(selector)).toHaveLength(3);
  });

  it('enters a wrapper shared by every item before splitting', () => {
    const regions = regionsOf(`<div id="cards">
      <div class="card"><a href="/1"><b>One</b><span>First card body</span></a></div>
      <div class="card"><a href="/2"><b>Two</b><span>Second card body</span></a></div>
      <div class="card"><a href="/3"><b>Three</b><span>Third card body</span></a></div>
    </div>`);
    expect(regions.map((region) => region.target)).toEqual([
      { kind: 'selector', selector: '#cards > div.card > a:nth-of-type(1) > b:nth-of-type(1)' },
      { kind: 'selector', selector: '#cards > div.card > a:nth-of-type(1) > span:nth-of-type(1)' },
    ]);
  });

  it('keeps a list of plain items whole', () => {
    expect(regionsOf('<ul><li>Check the lag.</li><li>Verify writes.</li></ul>')).toEqual([]);
  });

  it('keeps items whose text sits outside any part whole', () => {
    expect(regionsOf('<ul><li><b>Step</b> check the lag.</li><li><b>Step</b> verify writes.</li></ul>')).toEqual([]);
  });

  it('does not split the sections of an article', () => {
    const paragraph = 'Long prose paragraph. '.repeat(20);
    expect(regionsOf(`
      <section><h2>One</h2><p>${paragraph}</p></section>
      <section><h2>Two</h2><p>${paragraph}</p></section>
      <section><h2>Three</h2><p>${paragraph}</p></section>`)).toEqual([]);
  });
});

describe('collectPreviewRegions', () => {
  const regionsOf = (html: string, rules: RegionRule[] = []) => {
    document.body.innerHTML = html;
    return collectPreviewRegions(document, buildRuleIndex(document, rules));
  };
  const shape = (regions: ReturnType<typeof collectPreviewRegions>) =>
    regions.map((region) => [region.tag, region.action]);

  it('shows the chrome as disabled and the content as enabled', () => {
    const regions = regionsOf(`
      <header>Acme Cloud</header>
      <nav><a href="/">Home</a><a href="/docs">Docs</a></nav>
      <main><h1>How it works</h1><p>Body copy.</p></main>
      <footer>Privacy · Terms</footer>`);
    expect(shape(regions)).toEqual([
      ['header', 'skip'],
      ['nav', 'skip'],
      ['main', 'translate'],
      ['footer', 'skip'],
    ]);
  });

  it('treats a top-level wrapper with no opinion as translated', () => {
    const regions = regionsOf('<div id="root"><h1>Title</h1><p>Body copy.</p><nav><a href="/">Home</a></nav></div>');
    expect(shape(regions)).toEqual([
      ['div', 'translate'],
      ['nav', 'skip'],
    ]);
  });

  it('shows a skipped block inside translated content', () => {
    const regions = regionsOf('<main><p>Body copy.</p><aside>Related links</aside></main>');
    expect(shape(regions)).toEqual([
      ['main', 'translate'],
      ['aside', 'skip'],
    ]);
  });

  it('keeps a manually translated element inside skipped chrome', () => {
    const regions = regionsOf(
      '<nav><span class="force-me">Force this</span><a href="/">Home</a></nav>',
      [rule('.force-me', 'translate')],
    );
    expect(shape(regions)).toEqual([
      ['nav', 'skip'],
      ['span', 'translate'],
    ]);
    expect(document.querySelectorAll(regions[1]!.target.kind === 'selector' ? regions[1]!.target.selector : '')).toHaveLength(1);
  });

  it('does not walk into skipped chrome', () => {
    const regions = regionsOf('<nav><div><a href="/">Home</a></div><div><a href="/docs">Docs</a></div></nav>');
    expect(shape(regions)).toEqual([['nav', 'skip']]);
  });

  it('reports the action of every table column', () => {
    const regions = regionsOf(`<main><table id="files">
      <tr><th>Name</th><th>Description</th></tr>
      <tr><td>acme-cli-linux.tar.gz</td><td>Command line tool for Linux servers</td></tr>
      <tr><td>acme-agent.msi</td><td>Background agent for Windows machines</td></tr>
    </table></main>`, [columnRule('#files', 0, 'skip')]);
    expect(regions.slice(1).map((region) => region.target)).toEqual([
      { kind: 'column', table: '#files', column: 0 },
      { kind: 'column', table: '#files', column: 1 },
    ]);
    expect(regions.slice(1).map((region) => region.action)).toEqual(['skip', 'translate']);
  });

  it('disables a column whose text is all skipped', () => {
    const regions = regionsOf(`<main><table id="t">
      <tr><td>src</td><td>Initial commit</td><td><time datetime="2026-11-01">Nov 1, 2026</time></td></tr>
      <tr><td>README.md</td><td>Update the docs</td><td><time datetime="2026-11-02">Nov 2, 2026</time></td></tr>
    </table></main>`);
    const when = regions.find((region) => region.tag === 'td' && region.text.includes('Nov 1'));
    expect(when?.action).toBe('skip');
  });
});

describe('pickerScopes', () => {
  it('offers the same part of every item and the column of a cell', () => {
    document.body.innerHTML = `<main><table id="t">
      <tr><td><span class="date">Nov 1</span> <a href="/a">alpha</a></td><td>First</td></tr>
      <tr><td><span class="date">Nov 2</span> <a href="/b">beta</a></td><td>Second</td></tr>
    </table>
    <ol id="list"><li><span class="when">today</span> Shipped</li><li><span class="when">monday</span> Planned</li></ol></main>`;
    const cellScopes = pickerScopes(document.querySelector('#t td')!);
    expect(cellScopes.map((scope) => scope.id)).toEqual(['element', 'column']);
    expect(cellScopes[1]?.elements).toHaveLength(2);

    const itemScopes = pickerScopes(document.querySelector('#list .when')!);
    expect(itemScopes.map((scope) => scope.id)).toEqual(['element', 'repeated']);
    expect(itemScopes[1]?.elements.map((element) => element.textContent)).toEqual(['today', 'monday']);
    const found = findTranslatableUnits(document, [
      { target: itemScopes[1]!.target, action: 'skip', source: 'manual', confidence: 1, scope: 'profile' },
    ]).map((unit) => unit.text);
    expect(found).toContain('Shipped');
    expect(found.some((text) => text.includes('today') || text.includes('monday'))).toBe(false);
  });
});

describe('stableSelector', () => {
  it('matches exactly one element even without an id', () => {
    document.body.innerHTML = `
      <section><div><div><p>first</p></div></div></section>
      <section><div><div><p>second</p></div></div></section>`;
    const target = document.querySelectorAll('p')[1]!;
    const selector = stableSelector(target);
    expect(document.querySelectorAll(selector)).toHaveLength(1);
    expect(document.querySelector(selector)).toBe(target);
  });

  it('prefers an id', () => {
    document.body.innerHTML = '<main><p id="lead">text</p><p>other</p></main>';
    expect(stableSelector(document.querySelector('#lead')!)).toBe('#lead');
  });
});

describe('pageScope', () => {
  it('ignores an article that sits inside an aside', () => {
    document.body.innerHTML = `
      <aside><article><p>${'Sponsored teaser. '.repeat(30)}</p></article></aside>
      <div class="content"><h1>Real article</h1><p>${'Real body text. '.repeat(40)}</p></div>`;
    expect(pageScope(document)).toBe(document.body);
  });

  it('prefers main when it carries the page text', () => {
    document.body.innerHTML = `<nav><a href="/">Home</a></nav><main><p>${'Only content here. '.repeat(10)}</p></main><footer>Legal</footer>`;
    expect(pageScope(document)).toBe(document.querySelector('main'));
  });
});
