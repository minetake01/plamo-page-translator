import { afterEach, describe, expect, it, vi } from 'vitest';
import { geminiClassifyRegions, geminiDetectLanguage, GeminiError, sanitizePageUrl } from './gemini';
import { LANGUAGES } from './languages';
import { DEFAULT_SETTINGS } from './settings';
import type { RegionInfo, Settings } from './types';

const settings: Settings = {
  ...DEFAULT_SETTINGS,
  geminiEnabled: true,
  geminiApiKey: 'test-key',
  geminiEndpoint: 'https://example.invalid/decisions',
};

const sampleRegion: RegionInfo = {
  id: 'r0',
  target: { kind: 'selector', selector: 'main' },
  tag: 'main',
  level: 0,
  boxes: [[0, 100, 800, 400]],
  text: 'Article body text',
  linkDensity: 0.05,
  codeDensity: 0,
  action: 'translate',
  confidence: 0.6,
  mixed: false,
};

describe('sanitizePageUrl', () => {
  it('strips query parameters and fragments', () => {
    expect(sanitizePageUrl('https://example.com/wiki/Test?token=secret&utm=1#section')).toBe(
      'https://example.com/wiki/Test',
    );
  });
});

describe('geminiClassifyRegions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends noul questions with shared criteria, sanitized URL, and medium resolution', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          answers: {
            r0: { type: 'noul', noul: 0.91, confidence: 0.91 },
            r1: { type: 'noul', noul: 0.12, confidence: 0.88 },
            r2: { type: 'noul', noul: 0.5, confidence: 0.5 },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const regions: RegionInfo[] = [
      sampleRegion,
      { ...sampleRegion, id: 'r1', tag: 'div', text: 'Cookie banner' },
      { ...sampleRegion, id: 'r2', tag: 'aside', text: 'Sidebar' },
    ];
    const result = await geminiClassifyRegions(
      settings,
      'data:image/jpeg;base64,AAAA',
      { title: 'Title', url: 'https://example.com/docs/a?secret=1#top' },
      regions,
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(body.input[0].text).toContain('URL: https://example.com/docs/a');
    expect(body.input[0].text).not.toContain('secret=1');
    expect(body.input[0].text).not.toContain('Reader language');
    expect(body.input[0].text).not.toContain('Detected page language');
    expect(body.input[0].text).toContain('regardless of what language');
    expect(body.input[0].text).toContain('Decision criteria:');
    expect(body.input[1]).toMatchObject({ type: 'image', resolution: 'medium' });

    expect(body.questions.r0.type).toBe('noul');
    expect(body.questions.r0.criteria).toBeUndefined();
    expect(body.questions.r0.instructions).not.toContain('Article body text');
    expect(body.questions.r0.instructions).toContain('regardless of language');

    expect(result.get('r0')).toEqual({ action: 'translate', confidence: 0.91 });
    expect(result.get('r1')).toEqual({ action: 'skip', confidence: 0.88 });
    expect(result.get('r2')).toEqual({ action: 'translate', confidence: 0.5 });
  });

  it('parses Retry-After on HTTP 429 into GeminiError.retryAfterMs', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('rate limited', {
        status: 429,
        headers: { 'Retry-After': '42' },
      }),
    );

    await expect(
      geminiClassifyRegions(settings, undefined, { title: 'T', url: 'https://example.com/' }, [sampleRegion]),
    ).rejects.toSatisfy((error: unknown) => {
      return error instanceof GeminiError && error.status === 429 && error.retryAfterMs === 42_000;
    });
  });
});

describe('geminiDetectLanguage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('truncates text to 800 chars and narrows criteria by script', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ answers: { lang: { choice: 'fr', confidence: 0.96 } } }), { status: 200 }),
    );

    const longLatin = 'Bonjour le monde. '.repeat(100);
    await geminiDetectLanguage(settings, longLatin);
    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(body.input[0].text.length).toBe(800);
    expect(Object.keys(body.questions.lang.criteria)).not.toContain('ja');
    expect(Object.keys(body.questions.lang.criteria)).toContain('fr');
  });

  it('falls back to all 55 languages for scripts outside the narrowed set', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ answers: { lang: { choice: 'ta', confidence: 0.99 } } }), { status: 200 }),
    );

    await geminiDetectLanguage(settings, 'தமிழ் உரை எடுத்துக்காட்டு');
    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(Object.keys(body.questions.lang.criteria)).toHaveLength(LANGUAGES.length);
    expect(body.questions.lang.criteria.ta).toBeDefined();
  });
});
