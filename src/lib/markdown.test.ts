import { describe, expect, it } from 'vitest';
import { applyMarkdown, restoreMarkdown, serializeInline } from './markdown';

function paragraph(html: string): HTMLParagraphElement {
  const element = document.createElement('p');
  element.innerHTML = html;
  document.body.append(element);
  return element;
}

const plain = { targetLang: 'ja', changeLang: true };

describe('Markdown inline codec', () => {
  it('preserves links and emphasis by reusing DOM nodes', () => {
    const element = paragraph('This is <strong>important</strong> text with a <a href="/x">link</a>.');
    const anchor = element.querySelector('a')!;
    const strong = element.querySelector('strong')!;
    const nodes = Array.from(element.childNodes);
    const serialized = serializeInline(nodes);
    expect(serialized.ok).toBe(true);
    expect(serialized.markdown).toContain('**important**');
    expect(serialized.markdown).toContain('[link](__PLAMO_A0__)');

    const state = applyMarkdown(
      element,
      nodes,
      'これは[リンク](__PLAMO_A0__)付きの**重要な**テキストです。',
      serialized,
      plain,
    );
    expect(state).not.toBeNull();
    expect(element.querySelector('a')).toBe(anchor);
    expect(element.querySelector('strong')).toBe(strong);
    expect(anchor.getAttribute('href')).toBe('/x');
    expect(anchor.textContent).toBe('リンク');
    expect(element.textContent).toContain('重要な');
    expect(element.getAttribute('lang')).toBe('ja');

    restoreMarkdown(state!);
    expect(element.textContent).toBe('This is important text with a link.');
    expect(element.querySelector('a')).toBe(anchor);
    expect(element.hasAttribute('lang')).toBe(false);
  });

  it('maps reordered links by placeholder id', () => {
    const element = paragraph('Read <a href="/a">A</a> and <a href="/b">B</a>.');
    const first = element.querySelectorAll('a')[0]!;
    const second = element.querySelectorAll('a')[1]!;
    const nodes = Array.from(element.childNodes);
    const serialized = serializeInline(nodes);
    const state = applyMarkdown(
      element,
      nodes,
      '[B](__PLAMO_A1__)の前に[A](__PLAMO_A0__)を読む。',
      serialized,
      plain,
    );
    expect(state).not.toBeNull();
    const links = element.querySelectorAll('a');
    expect(links[0]).toBe(second);
    expect(links[1]).toBe(first);
    expect(links[0]?.textContent).toBe('B');
    expect(links[1]?.textContent).toBe('A');
  });

  it('translates image alt but restores src', () => {
    const element = paragraph('A <img src="/car.png" alt="red car"> here.');
    const image = element.querySelector('img')!;
    const nodes = Array.from(element.childNodes);
    const serialized = serializeInline(nodes);
    const state = applyMarkdown(
      element,
      nodes,
      'ここに![赤い車](__PLAMO_I0__)があります。',
      serialized,
      plain,
    );
    expect(state).not.toBeNull();
    expect(element.querySelector('img')).toBe(image);
    expect(image.getAttribute('src')).toBe('/car.png');
    expect(image.getAttribute('alt')).toBe('赤い車');
  });

  it('leaves the DOM untouched when a placeholder is missing', () => {
    const element = paragraph('A <a href="/x">link</a>.');
    const before = element.innerHTML;
    const nodes = Array.from(element.childNodes);
    const serialized = serializeInline(nodes);
    const state = applyMarkdown(element, nodes, 'リンクだけ。', serialized, plain);
    expect(state).toBeNull();
    expect(element.innerHTML).toBe(before);
  });

  it('falls back to a typed slot for code containing backticks', () => {
    const element = paragraph('Use <code>a `b`</code> now.');
    const code = element.querySelector('code')!;
    const nodes = Array.from(element.childNodes);
    const serialized = serializeInline(nodes);
    expect(serialized.markdown).toContain('【0】');
    const state = applyMarkdown(element, nodes, 'ここで【0】を使います。', serialized, plain);
    expect(state).not.toBeNull();
    expect(element.querySelector('code')).toBe(code);
    expect(code.textContent).toBe('a `b`');
  });

  it('switches slot markers when the source already uses them', () => {
    const element = paragraph('【重要】なお知らせ');
    const serialized = serializeInline(Array.from(element.childNodes));
    expect(serialized.ok).toBe(true);
    expect(serialized.markdown).toBe('【重要】なお知らせ');
    expect(serialized.markers.open).toBe('{{');
  });

  it('keeps source newlines out of the Markdown so a wrapped paragraph still applies', () => {
    const element = paragraph(`When a primary region becomes unavailable,
      the control plane promotes a standby region
      and updates the global DNS record.`);
    const nodes = Array.from(element.childNodes);
    const serialized = serializeInline(nodes);
    expect(serialized.markdown).not.toContain('\n');
    expect(serialized.targets).toHaveLength(0);
    const state = applyMarkdown(
      element,
      nodes,
      'プライマリリージョンが利用できなくなると、コントロールプレーンはスタンバイリージョンを昇格させます。',
      serialized,
      plain,
    );
    expect(state).not.toBeNull();
    expect(element.textContent).toBe('プライマリリージョンが利用できなくなると、コントロールプレーンはスタンバイリージョンを昇格させます。');
  });

  it('keeps a notranslate span out of the translated text', () => {
    const element = paragraph('Run <span class="notranslate">MyBrand</span> now.');
    const brand = element.querySelector('span')!;
    const nodes = Array.from(element.childNodes);
    const serialized = serializeInline(nodes, {
      isProtected: (candidate) => candidate.classList.contains('notranslate'),
    });
    expect(serialized.markdown).toBe('Run 【0】 now.');
    const state = applyMarkdown(element, nodes, '【0】を今すぐ実行します。', serialized, plain);
    expect(state).not.toBeNull();
    expect(element.querySelector('span')).toBe(brand);
    expect(brand.textContent).toBe('MyBrand');
    expect(element.textContent).toBe('MyBrandを今すぐ実行します。');
  });

  it('restores only the translated run and keeps its siblings', () => {
    const element = paragraph('First sentence. Second <em>sentence</em>.');
    const nodes = Array.from(element.childNodes);
    const serialized = serializeInline(nodes);
    const state = applyMarkdown(element, nodes, '最初の文。二番目の*文*。', serialized, plain);
    expect(state).not.toBeNull();
    element.append(document.createTextNode(' Tail added later.'));
    restoreMarkdown(state!);
    expect(element.textContent).toBe('First sentence. Second sentence. Tail added later.');
  });

  it('does not set lang when the unit is only part of the block', () => {
    const element = paragraph('Lead text. <em>Second</em> part.');
    element.setAttribute('lang', 'en');
    const nodes = [element.firstChild!];
    const serialized = serializeInline(nodes);
    const state = applyMarkdown(element, nodes, '先導文。', serialized, plain);
    expect(state).not.toBeNull();
    expect(element.getAttribute('lang')).toBe('en');
    restoreMarkdown(state!);
    expect(element.textContent).toBe('Lead text. Second part.');
  });
});
