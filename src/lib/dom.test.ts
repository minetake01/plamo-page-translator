import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildRuleIndex,
  effectiveAction,
  findTranslatableUnits,
  pageOptOut,
  pageScope,
  stableSelector,
} from './dom';
import type { RegionRule } from './types';

function rule(selector: string, action: RegionRule['action'], source: RegionRule['source'] = 'manual'): RegionRule {
  return { selector, action, source, confidence: 1, scope: 'profile' };
}

function texts(html: string, rules: RegionRule[] = []): string[] {
  document.body.innerHTML = html;
  return findTranslatableUnits(document, rules).map((unit) => unit.text);
}

beforeEach(() => {
  document.body.innerHTML = '';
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
