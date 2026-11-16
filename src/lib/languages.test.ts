import { describe, expect, it } from 'vitest';
import {
  blockSourceLang,
  isLikelyTargetBlock,
  isProbablyTarget,
  normalizeLanguage,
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
    expect(isLikelyTargetBlock('The meeting was moved.', 'en', 'ja')).toBe(true);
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
});
