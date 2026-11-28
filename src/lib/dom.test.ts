import { beforeEach, describe, expect, it } from 'vitest';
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
  pageOptOut,
  pageScope,
  partitionRegions,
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

  it('splits block children inside a display:contents custom element into separate units', () => {
    const found = texts(`
      <div role="main">
        <div class="page-content">
          <ms-docs-ast-node style="display:contents">
            <h1>Rate limits</h1>
            <p>Rate limits regulate requests.</p>
            <ul><li>Requests per minute</li><li>Tokens per minute</li></ul>
          </ms-docs-ast-node>
        </div>
      </div>`);
    expect(found).toEqual([
      'Rate limits',
      'Rate limits regulate requests.',
      'Requests per minute',
      'Tokens per minute',
    ]);
  });

  it('splits block children inside an inline custom element into separate units', () => {
    const found = texts(`
      <div role="main">
        <custom-ast-node>
          <h2>Usage tiers</h2>
          <p>Rate limits are tied to your tier.</p>
        </custom-ast-node>
      </div>`);
    expect(found).toEqual([
      'Usage tiers',
      'Rate limits are tied to your tier.',
    ]);
  });

  it('keeps an inline display:contents span inside the surrounding sentence run', () => {
    document.body.innerHTML = '<main><p>Hello <span style="display:contents">world</span>!</p></main>';
    const units = findTranslatableUnits(document);
    expect(units).toHaveLength(1);
    expect(units[0]?.text).toBe('Hello world!');
  });

  it('translates tab panel content inside uncontained-tabs while skipping the tablist', () => {
    const found = texts(`
      <main>
        <ms-docs-tabs class="uncontained-tabs">
          <div role="tablist">
            <div role="tab">Tier 1</div>
            <div role="tab">Tier 2</div>
          </div>
          <div class="uncontained-tabs-content">
            <table>
              <tr><th>Model</th><th>Batch enqueued tokens</th></tr>
              <tr><td>Gemini</td><td>5,000,000</td></tr>
            </table>
            <p>Batch requests follow separate limits.</p>
          </div>
        </ms-docs-tabs>
      </main>`);
    expect(found).toContain('Model');
    expect(found).toContain('Batch enqueued tokens');
    expect(found).toContain('Batch requests follow separate limits.');
    expect(found).not.toContain('Tier 1');
    expect(found).not.toContain('Tier 2');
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
  const regionsOf = (html: string, rules: RegionRule[] = []) => {
    document.body.innerHTML = `<main>${html}</main>`;
    return collectRegions(document, buildRuleIndex(document, rules));
  };

  it('splits a table into one region per column without keeping an overlapping main', () => {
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

  it('splits list items into the parts they share using unique signatures', () => {
    const regions = regionsOf(`<ul id="feed">
      <li><h3>First post title</h3><p>First post summary text.</p></li>
      <li><h3>Second post title</h3><p>Second post summary text.</p></li>
      <li><h3>Third post title</h3><p>Third post summary text.</p></li>
    </ul>`);
    const selectors = regions.map((region) => region.target.kind === 'selector' ? region.target.selector : '');
    expect(selectors).toEqual(['#feed > li > h3', '#feed > li > p']);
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
      { kind: 'selector', selector: '#cards > div.card > a > b' },
      { kind: 'selector', selector: '#cards > div.card > a > span' },
    ]);
  });

  it('keeps a list of plain items as one whole region', () => {
    const regions = regionsOf('<ul><li>Check the lag.</li><li>Verify writes.</li></ul>');
    expect(regions).toHaveLength(1);
    expect(regions[0]?.tag).toBe('ul');
  });

  it('keeps items whose text sits outside any part as one whole region', () => {
    const regions = regionsOf('<ul><li><b>Step</b> check the lag.</li><li><b>Step</b> verify writes.</li></ul>');
    expect(regions).toHaveLength(1);
    expect(regions[0]?.tag).toBe('ul');
  });

  it('does not split the sections of an article', () => {
    const paragraph = 'Long prose paragraph. '.repeat(20);
    const regions = regionsOf(`
      <section><h2>One</h2><p>${paragraph}</p></section>
      <section><h2>Two</h2><p>${paragraph}</p></section>
      <section><h2>Three</h2><p>${paragraph}</p></section>`);
    expect(regions).toHaveLength(1);
    expect(regions[0]?.tag).toBe('main');
  });

  it('produces decision regions for non-semantic div layouts without landmarks', () => {
    document.body.innerHTML = `
      <div class="page">
        <div class="top"><a href="/">Home</a> <a href="/docs">Docs</a> <a href="/blog">Blog</a></div>
        <div class="body">
          <p>${'Detailed technical explanation for readers. '.repeat(4)}</p>
          <p>${'Additional paragraph so the prose container stays unified. '.repeat(4)}</p>
        </div>
        <div class="bottom"><a href="/privacy">Privacy</a> <a href="/terms">Terms</a></div>
      </div>`;
    const regions = collectRegions(document, buildRuleIndex(document, []));
    expect(regions.map((region) => region.target)).toEqual([
      { kind: 'selector', selector: 'div.top:nth-of-type(1)' },
      { kind: 'selector', selector: 'div.body:nth-of-type(2)' },
      { kind: 'selector', selector: 'div.bottom:nth-of-type(3)' },
    ]);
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

  it('unwraps top-level SPA wrappers and splits on chrome boundaries without overlapping', () => {
    const regions = regionsOf(`
      <div id="__nuxt">
        <div class="layout">
          <header>Site Name</header>
          <main><article><h1>Title</h1><p>Body copy for the article.</p></article></main>
          <footer>Legal</footer>
        </div>
      </div>`);
    expect(shape(regions)).toEqual([
      ['header', 'skip'],
      ['article', 'translate'],
      ['footer', 'skip'],
    ]);
  });

  it('splits mixed main containers into non-overlapping regions', () => {
    const regions = regionsOf(`
      <main>
        <nav><a href="/">Tab A</a><a href="/b">Tab B</a></nav>
        <form role="search"><input type="search"><button>Find</button></form>
        <article><p>${'Article prose content. '.repeat(8)}</p></article>
        <aside><a href="/r">Related link</a></aside>
      </main>`);
    expect(shape(regions)).toEqual([
      ['nav', 'skip'],
      ['form', 'skip'],
      ['article', 'translate'],
      ['aside', 'skip'],
    ]);
    expect(regions.some((region) => region.tag === 'main')).toBe(false);
  });

  it('keeps flat prose containers with many paragraphs whole and surfaces direct chrome at level 1', () => {
    const paragraphs = Array.from({ length: 8 }, (_, idx) => `<p>Paragraph ${idx + 1} with enough readable prose.</p>`).join('');
    const regions = regionsOf(`<main><nav class="breadcrumbs"><a href="/">Home</a></nav>${paragraphs}</main>`);
    expect(regions.map((region) => [region.tag, region.action, region.level])).toEqual([
      ['main', 'translate', 0],
      ['nav', 'skip', 1],
    ]);
  });

  it('keeps a classed repeating stream as one scalable region when items lack uniform parts', () => {
    const regions = regionsOf(`
      <div id="timeline">
        <div class="timeline-item">First comment without parts</div>
        <div class="timeline-item"><p>Second comment with paragraph</p></div>
        <div class="timeline-item"><p>Third comment</p><blockquote>Quoted</blockquote></div>
      </div>`);
    expect(regions).toHaveLength(1);
    expect(regions[0]?.target).toEqual({ kind: 'selector', selector: '#timeline' });
  });

  it('handles optional siblings in repeated cards and keeps non-matching siblings', () => {
    const regions = regionsOf(`
      <main>
        <ul id="repos">
          <li class="repo-item"><h3 class="name">Alpha</h3><p class="desc">First repository description.</p></li>
          <li class="repo-item"><h3 class="name">Beta</h3></li>
          <li class="repo-item"><h3 class="name">Gamma</h3><p class="desc">Third repository description.</p></li>
          <li class="promo">Featured sponsor note</li>
        </ul>
      </main>`);
    expect(regions.map((region) => region.target)).toEqual([
      { kind: 'selector', selector: '#repos > li.repo-item > h3.name' },
      { kind: 'selector', selector: '#repos > li.repo-item > p.desc' },
      { kind: 'selector', selector: 'li.promo:nth-of-type(4)' },
    ]);
    expect(regions[0]?.boxes).toHaveLength(3);
    expect(regions[1]?.boxes).toHaveLength(2);
  });

  it('does not split 2-item 1-occurrence lists, variant-class 1-child items, 1-row tables, or code tags', () => {
    const regions = regionsOf(`
      <main>
        <ul id="two"><li><span class="a">Only first</span></li><li><b class="b">Only second</b></li></ul>
        <ul id="links"><li><a href="/1">One</a></li><li><a class="ext" href="/2">Two</a></li><li><a href="/3">Three</a></li></ul>
        <table id="bar"><tr><td>Home</td><td>About</td></tr></table>
        <pre><code><span class="k">const</span> <span class="n">x</span> = 1;</code></pre>
      </main>`);
    expect(regions.every((region) => region.tag !== 'span' && region.tag !== 'a' && region.tag !== 'td')).toBe(true);
  });

  it('consolidates sibling containers that all resolve to skip into one skip region', () => {
    const regions = regionsOf(`
      <div class="chrome-stack">
        <nav><a href="/">Home</a></nav>
        <aside><a href="/docs">Docs</a></aside>
      </div>`);
    expect(regions).toHaveLength(1);
    expect(regions[0]).toMatchObject({ tag: 'div', action: 'skip' });
  });

  it('ignores script and style text in densityStats and keeps linkDensity within [0, 1]', () => {
    const regions = regionsOf(`
      <main>
        <script type="application/json">{"huge":"${'payload '.repeat(80)}"}</script>
        <style>.x { color: red; }</style>
        <p><a href="/a">Read the documentation</a> carefully.</p>
      </main>`);
    expect(regions).toHaveLength(1);
    expect(regions[0]?.text).not.toContain('payload');
    expect(regions[0]?.linkDensity).toBeLessThanOrEqual(1);
  });

  it('surfaces manual skip inside article and manual translate inside nav at level 1', () => {
    const regions = regionsOf(`
      <nav><span class="force-me">Force this</span><a href="/">Home</a></nav>
      <article><p>Article body paragraph one.</p><p class="keep-me">Skip this quote.</p></article>`,
    [rule('.force-me', 'translate'), rule('.keep-me', 'skip')]);
    expect(regions.map((region) => [region.tag, region.action, region.level])).toEqual([
      ['nav', 'skip', 0],
      ['span', 'translate', 1],
      ['article', 'translate', 0],
      ['p', 'skip', 1],
    ]);
  });

  it('does not walk into skipped chrome when no forced rule exists inside', () => {
    const regions = regionsOf('<nav><div><a href="/">Home</a></div><div><a href="/docs">Docs</a></div></nav>');
    expect(shape(regions)).toEqual([['nav', 'skip']]);
  });

  it('reports the action of every table column', () => {
    const regions = regionsOf(`<main><table id="files">
      <tr><th>Name</th><th>Description</th></tr>
      <tr><td>acme-cli-linux.tar.gz</td><td>Command line tool for Linux servers</td></tr>
      <tr><td>acme-agent.msi</td><td>Background agent for Windows machines</td></tr>
    </table></main>`, [columnRule('#files', 0, 'skip')]);
    expect(regions.map((region) => region.target)).toEqual([
      { kind: 'column', table: '#files', column: 0 },
      { kind: 'column', table: '#files', column: 1 },
    ]);
    expect(regions.map((region) => region.action)).toEqual(['skip', 'translate']);
  });

  it('disables a column whose text is all skipped', () => {
    const regions = regionsOf(`<main><table id="t">
      <tr><td>src</td><td>Initial commit</td><td><time datetime="2026-11-01">Nov 1, 2026</time></td></tr>
      <tr><td>README.md</td><td>Update the docs</td><td><time datetime="2026-11-02">Nov 2, 2026</time></td></tr>
    </table></main>`);
    const when = regions.find((region) => region.tag === 'td' && region.text.includes('Nov 1'));
    expect(when?.action).toBe('skip');
  });

  it('unwraps display:contents wrappers when partitionRegions inspects layout', () => {
    document.body.innerHTML = `<div style="display:contents"><main><p>Readable paragraph inside contents wrapper.</p></main></div>`;
    const regions = partitionRegions(document, buildRuleIndex(document, []));
    expect(regions).toHaveLength(1);
    expect(regions[0]?.tag).toBe('main');
  });

  it('keeps a prose container whole across a 0x0 boxless custom element while surfacing chrome', () => {
    const paragraphs = Array.from({ length: 7 }, (_, idx) => `<p>Paragraph ${idx + 1} with enough prose.</p>`).join('');
    document.body.innerHTML = `
      <div role="main">
        <div class="breadcrumbs"><a href="/">Docs</a> / <span>Rate limits</span></div>
        <div class="page-content">
          <ms-docs-ast-node style="display:contents"><h1>Rate limits</h1>${paragraphs}</ms-docs-ast-node>
          <div class="related-links"><a href="/forum">Forum</a> <a href="/chat">Chat</a></div>
        </div>
      </div>`;
    const rect = (width: number, height: number): DOMRect => ({
      x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height, toJSON: () => ({}),
    });
    const originalBodyRect = document.body.getBoundingClientRect;
    document.body.getBoundingClientRect = () => rect(1200, 900);
    try {
      for (const el of Array.from(document.querySelectorAll('h1, p, a, span'))) {
        el.getBoundingClientRect = () => rect(615, 24);
      }
      document.querySelector('[role="main"]')!.getBoundingClientRect = () => rect(795, 2100);
      document.querySelector('.page-content')!.getBoundingClientRect = () => rect(615, 2000);
      document.querySelector('.breadcrumbs')!.getBoundingClientRect = () => rect(615, 24);
      document.querySelector('.related-links')!.getBoundingClientRect = () => rect(615, 40);
      document.querySelector('ms-docs-ast-node')!.getBoundingClientRect = () => rect(0, 0);

      const regions = collectPreviewRegions(document, buildRuleIndex(document, []));
      expect(regions.map((region) => [region.tag, region.action, region.level])).toEqual([
        ['div', 'skip', 0],
        ['div', 'translate', 0],
        ['div', 'skip', 1],
      ]);
      expect(regions[1]?.text).toContain('Rate limits');
    } finally {
      document.body.getBoundingClientRect = originalBodyRect;
    }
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

  it('prefers a stable id and ignores dynamic numeric IDs and build-hash classes', () => {
    document.body.innerHTML = '<main><p id="lead">text</p><div id="issuecomment-4121443302" class="prc-Stack-Stack-UQ9k6 OverviewTable__rPbUfl breadcrumbsContainer_Z_bl comment-body">body</div></main>';
    expect(stableSelector(document.querySelector('#lead')!)).toBe('#lead');
    const selector = stableSelector(document.querySelector('.comment-body')!);
    expect(selector).not.toContain('issuecomment-4121443302');
    expect(selector).not.toContain('UQ9k6');
    expect(selector).not.toContain('rPbUfl');
    expect(selector).not.toContain('Z_bl');
    expect(selector).toContain('.comment-body');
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

describe('incremental and short-circuit helpers', () => {
  it('scans only mutated roots, promotes inline roots to block ancestors, and deduplicates nested roots', () => {
    document.body.innerHTML = `
      <nav><a href="/">Home</a></nav>
      <main>
        <p id="p1">First <strong>inline</strong> sentence.</p>
        <div id="box"><p id="p2">Second paragraph.</p></div>
        <p id="p3">Untouched paragraph.</p>
        <p id="p4" class="skip">Skipped paragraph.</p>
      </main>`;
    const rules: RegionRule[] = [
      rule('.skip', 'skip'),
      rule('nav a', 'translate'),
    ];
    const units = findTranslatableUnitsInRoots(
      document,
      [
        document.querySelector('#p1 strong')!,
        document.querySelector('#box')!,
        document.querySelector('#p2')!,
        document.querySelector('#p4')!,
        document.querySelector('nav a')!,
      ],
      rules,
    );
    expect(units.map((u) => u.text)).toEqual([
      'First inline sentence.',
      'Second paragraph.',
      'Home',
    ]);
  });

  it('skips roots nested inside an excluded or skipped ancestor without forced rules', () => {
    document.body.innerHTML = `
      <nav><div id="inside-nav"><p>Nav item</p></div></nav>
      <div class="notranslate"><p id="inside-excluded">Protected</p></div>`;
    expect(
      findTranslatableUnitsInRoots(document, [
        document.querySelector('#inside-nav')!,
        document.querySelector('#inside-excluded')!,
      ]),
    ).toEqual([]);
  });

  it('hasTranslatableUnits matches findTranslatableUnits with predicate', () => {
    document.body.innerHTML = '<main><p>123</p><p>Hello world.</p></main>';
    expect(hasTranslatableUnits(document, [], {}, (unit) => /[A-Za-z]/.test(unit.text))).toBe(true);
    expect(hasTranslatableUnits(document, [], {}, (unit) => /[\u3040-\u30ff]/.test(unit.text))).toBe(false);
  });

  it('contextFor with prebuilt buildPageContext matches default contextFor', () => {
    document.title = 'Docs Page';
    document.head.innerHTML = '<meta name="description" content="Page summary">';
    document.body.innerHTML = '<main><h1>Main Heading</h1><section><h2>Sub</h2><p id="target">Short</p></section></main>';
    const target = document.querySelector('#target')!;
    expect(contextFor(target, buildPageContext(document))).toBe(contextFor(target));
  });
});
