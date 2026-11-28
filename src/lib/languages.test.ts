import { describe, expect, it } from 'vitest';
import {
  blockSourceLang,
  candidateLanguagesForText,
  isLikelyTargetBlock,
  isProbablyTarget,
  LANGUAGES,
  normalizeLanguage,
  refinePageLanguage,
  sameLanguage,
  unambiguousScriptLanguage,
} from './languages';

describe('normalizeLanguage', () => {
  it('normalizes browser tags to PLaMo codes', () => {
    expect(normalizeLanguage('ja-JP')).toBe('ja');
    expect(normalizeLanguage('en-US')).toBe('en');
    expect(normalizeLanguage('zh-CN')).toBe('zh-hans');
    expect(normalizeLanguage('zh-TW')).toBe('zh-hant');
    expect(normalizeLanguage('xx')).toBeUndefined();
  });
});

describe('sameLanguage', () => {
  it('matches the same language across tag forms', () => {
    expect(sameLanguage('ja-JP', 'ja')).toBe(true);
    expect(sameLanguage('zh-TW', 'zh-hant')).toBe(true);
    expect(sameLanguage('en', 'ja')).toBe(false);
  });

  it('does not treat a missing or unknown declaration as any language', () => {
    expect(sameLanguage('', 'ja')).toBe(false);
    expect(sameLanguage(undefined, 'ja')).toBe(false);
    expect(sameLanguage('xx', 'ja')).toBe(false);
  });
});

describe('refinePageLanguage', () => {
  it('prefers kana over a Chinese detection', () => {
    expect(refinePageLanguage('zh-hans', '会社概要と私たちのサービスについて紹介します。')).toBe('ja');
  });

  it('keeps the detector result when the page has no kana', () => {
    expect(refinePageLanguage('en', 'The meeting was moved to next Monday.')).toBe('en');
    expect(refinePageLanguage(undefined, 'Привет, мир')).toBe('ru');
  });

  it('does not turn an English page into Japanese for a single katakana word', () => {
    expect(refinePageLanguage('en', `${'The guide explains regional failover. '.repeat(20)}ラーメン`)).toBe('en');
  });

  it('keeps an English detection when the sample carries kana from the page chrome', () => {
    expect(
      refinePageLanguage('en', 'Install the tool and restart the game. ホーム ニュース プロフィール ログアウト'),
    ).toBe('en');
  });

  it('turns an undetectable Japanese sample into Japanese', () => {
    expect(refinePageLanguage(undefined, '会議は来週の月曜日に変更されました。')).toBe('ja');
  });
});

describe('isProbablyTarget', () => {
  it('detects Japanese by kana', () => {
    expect(isProbablyTarget('会議は来週の月曜日に変更されました。', 'ja')).toBe(true);
    expect(isProbablyTarget('The meeting was moved.', 'ja')).toBe(false);
  });

  it('does not treat English technical text as Japanese', () => {
    expect(isProbablyTarget('The API returns a JSON object. failover_mode', 'ja')).toBe(false);
  });
});

describe('isLikelyTargetBlock', () => {
  it('skips Japanese blocks and translates English blocks on a Japanese page', () => {
    expect(isLikelyTargetBlock('会議は来週の月曜日に変更されました。', 'ja', 'ja')).toBe(true);
    expect(isLikelyTargetBlock('The meeting was moved to next Monday.', 'ja', 'ja')).toBe(false);
  });

  it('treats kanji-only text as the page language', () => {
    expect(isLikelyTargetBlock('東京大学', 'ja', 'ja')).toBe(true);
    expect(isLikelyTargetBlock('東京大学', 'ja', 'zh-hans')).toBe(false);
  });

  it('skips Latin blocks when the target is written in Latin script', () => {
    expect(isLikelyTargetBlock('The meeting was moved.', 'en', 'en')).toBe(true);
    expect(isLikelyTargetBlock('The meeting was moved.', 'en', undefined)).toBe(false);
    expect(isLikelyTargetBlock('会議は来週に変更されました。', 'en', 'ja')).toBe(false);
  });

  it('translates Latin blocks when the page language differs from the target', () => {
    expect(isLikelyTargetBlock('La réunion a été déplacée.', 'en', 'fr')).toBe(false);
    expect(isLikelyTargetBlock('The meeting was moved.', 'en', 'ja')).toBe(false);
  });
});

describe('isLikelyTargetBlock on Japanese pages with kanji-only blocks', () => {
  it('keeps kanji-only blocks that belong to a Japanese page', () => {
    expect(isLikelyTargetBlock('東京都渋谷区', 'ja', 'ja')).toBe(true);
    expect(isLikelyTargetBlock('株式会社東京観光', 'ja', 'ja')).toBe(true);
    expect(isLikelyTargetBlock('2026年11月27日', 'ja', 'ja')).toBe(true);
  });

  it('keeps kanji-only blocks when the page language is unknown and the target is Japanese', () => {
    expect(isLikelyTargetBlock('東京都渋谷区', 'ja', '')).toBe(true);
  });

  it('translates kanji-only blocks that belong to a Chinese page', () => {
    expect(isLikelyTargetBlock('东京大学', 'ja', 'zh-hans')).toBe(false);
  });
});

describe('isLikelyTargetBlock on short Latin fragments', () => {
  it('does not translate product names and usernames on a Japanese page', () => {
    expect(isLikelyTargetBlock('iPhone 16 Pro', 'ja', 'ja')).toBe(true);
    expect(isLikelyTargetBlock('README.md', 'ja', 'ja')).toBe(true);
    expect(isLikelyTargetBlock('minetake01', 'ja', 'ja')).toBe(true);
  });

  it('still translates English prose on a Japanese page', () => {
    expect(isLikelyTargetBlock('This is the first English comment about failover.', 'ja', 'ja')).toBe(false);
    expect(isLikelyTargetBlock('How regional failover works', 'ja', 'ja')).toBe(false);
  });
});

describe('isLikelyTargetBlock with kana inside foreign prose', () => {
  it('translates English prose that mentions a katakana word', () => {
    expect(
      isLikelyTargetBlock(
        'The word ラーメン refers to a noodle dish that became popular across the world in the last few decades.',
        'ja',
        'en',
      ),
    ).toBe(false);
  });

  it('keeps a Japanese sentence that contains a single kanji compound', () => {
    expect(isLikelyTargetBlock('東京駅まで歩いて五分です。', 'ja', 'ja')).toBe(true);
  });
});

describe('blockSourceLang', () => {
  it('keeps the language of identifiable scripts', () => {
    expect(blockSourceLang('Привет, мир', 'ja')).toBe('ru');
    expect(blockSourceLang('こんにちは', 'en')).toBe('ja');
  });

  it('omits the source for Latin text on a non-Latin page', () => {
    expect(blockSourceLang('Hello world', 'ja')).toBeUndefined();
    expect(blockSourceLang('Hello world', 'en')).toBe('en');
  });

  it('reports a Japanese page for kanji-only text on that page', () => {
    expect(blockSourceLang('東京都渋谷区', 'ja')).toBe('ja');
  });
});

describe('unambiguousScriptLanguage', () => {
  it('identifies kana, hangul, thai, and hebrew locally without guessing multi-language scripts', () => {
    expect(unambiguousScriptLanguage('これは日本語の文章です。')).toBe('ja');
    expect(unambiguousScriptLanguage('이것은 한국어 문장입니다.')).toBe('ko');
    expect(unambiguousScriptLanguage('นี่คือประโยคภาษาไทย')).toBe('th');
    expect(unambiguousScriptLanguage('זה משפט בעברית')).toBe('he');
    expect(unambiguousScriptLanguage('This is an English sentence.')).toBeUndefined();
    expect(unambiguousScriptLanguage('東京都渋谷区')).toBeUndefined();
    expect(unambiguousScriptLanguage('Привет мир')).toBeUndefined();
  });
});

describe('candidateLanguagesForText', () => {
  it('narrows candidates by script and falls back to all languages for unmodeled scripts', () => {
    const latin = candidateLanguagesForText('Bonjour tout le monde').map((l) => l.code);
    expect(latin).toContain('fr');
    expect(latin).toContain('en');
    expect(latin).not.toContain('ja');

    const cyrillic = candidateLanguagesForText('Привет мир').map((l) => l.code);
    expect(cyrillic).toEqual(['ru', 'uk', 'be', 'bg', 'sr']);

    const han = candidateLanguagesForText('東京大学').map((l) => l.code);
    expect(han).toEqual(['ja', 'zh-hans', 'zh-hant']);

    expect(candidateLanguagesForText('தமிழ் உரை')).toHaveLength(LANGUAGES.length);
  });
});
