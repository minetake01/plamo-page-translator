export const LANGUAGES: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'ja', label: '日本語' },
  { code: 'en', label: 'English' },
  { code: 'zh-hans', label: '中文（簡体）' },
  { code: 'zh-hant', label: '中文（繁体）' },
  { code: 'ko', label: '한국어' },
  { code: 'ar', label: 'العربية' },
  { code: 'de', label: 'Deutsch' },
  { code: 'es', label: 'Español' },
  { code: 'fr', label: 'Français' },
  { code: 'it', label: 'Italiano' },
  { code: 'pt', label: 'Português' },
  { code: 'ru', label: 'Русский' },
  { code: 'uk', label: 'Українська' },
  { code: 'nl', label: 'Nederlands' },
  { code: 'pl', label: 'Polski' },
  { code: 'tr', label: 'Türkçe' },
  { code: 'vi', label: 'Tiếng Việt' },
  { code: 'th', label: 'ไทย' },
  { code: 'id', label: 'Bahasa Indonesia' },
  { code: 'ms', label: 'Bahasa Melayu' },
  { code: 'hi', label: 'हिन्दी' },
  { code: 'bn', label: 'বাংলা' },
  { code: 'ta', label: 'தமிழ்' },
  { code: 'te', label: 'తెలుగు' },
  { code: 'ml', label: 'മലയാളം' },
  { code: 'mr', label: 'मराठी' },
  { code: 'gu', label: 'ગુજરાતી' },
  { code: 'pa', label: 'ਪੰਜਾਬੀ' },
  { code: 'ur', label: 'اردو' },
  { code: 'fa', label: 'فارسی' },
  { code: 'he', label: 'עברית' },
  { code: 'sw', label: 'Kiswahili' },
  { code: 'tl', label: 'Tagalog' },
  { code: 'ceb', label: 'Cebuano' },
  { code: 'jv', label: 'Basa Jawa' },
  { code: 'my', label: 'မြန်မာ' },
  { code: 'km', label: 'ខ្មែរ' },
  { code: 'si', label: 'සිංහල' },
  { code: 'ne', label: 'नेपाली' },
  { code: 'ka', label: 'ქართული' },
  { code: 'hy', label: 'Հայերեն' },
  { code: 'az', label: 'Azərbaycan' },
  { code: 'kk', label: 'Қазақша' },
  { code: 'uz', label: 'Oʻzbek' },
  { code: 'be', label: 'Беларуская' },
  { code: 'bg', label: 'Български' },
  { code: 'hr', label: 'Hrvatski' },
  { code: 'sr', label: 'Српски' },
  { code: 'sk', label: 'Slovenčina' },
  { code: 'sl', label: 'Slovenščina' },
  { code: 'lt', label: 'Lietuvių' },
  { code: 'lv', label: 'Latviešu' },
  { code: 'et', label: 'Eesti' },
  { code: 'eu', label: 'Euskara' },
  { code: 'ca', label: 'Català' },
];

const SUPPORTED = new Set(LANGUAGES.map((language) => language.code));

export function normalizeLanguage(tag: string | undefined | null): string | undefined {
  if (!tag) return undefined;
  const lower = tag.trim().toLowerCase();
  if (lower === '' || lower === 'auto') return undefined;
  if (lower.startsWith('zh-hant') || lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-mo') {
    return 'zh-hant';
  }
  if (lower.startsWith('zh')) return 'zh-hans';
  const primary = lower.split('-')[0] ?? '';
  return SUPPORTED.has(primary) ? primary : undefined;
}

/** Two tags name the same language once both are normalized to a PLaMo code. */
export function sameLanguage(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = normalizeLanguage(a);
  return left !== undefined && left === normalizeLanguage(b);
}

export function languageLabel(code: string): string {
  return LANGUAGES.find((language) => language.code === code)?.label ?? code;
}

const SCRIPT_PATTERNS = {
  kana: /[\u3041-\u3096\u3099-\u309f\u30a1-\u30fa\u30fc-\u30ff]/gu,
  han: /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/gu,
  hangul: /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/gu,
  cyrillic: /[\u0400-\u04ff]/gu,
  arabic: /[\u0600-\u06ff\u0750-\u077f]/gu,
  hebrew: /[\u0590-\u05ff]/gu,
  thai: /[\u0e00-\u0e7f]/gu,
  devanagari: /[\u0900-\u097f]/gu,
} as const;

type ScriptName = keyof typeof SCRIPT_PATTERNS;

export interface ScriptCounts extends Record<ScriptName, number> {
  letters: number;
  latin: number;
}

function countMatches(text: string, pattern: RegExp): number {
  return (text.match(pattern) ?? []).length;
}

export function countScripts(text: string): ScriptCounts {
  const counts = {} as ScriptCounts;
  for (const [name, pattern] of Object.entries(SCRIPT_PATTERNS) as Array<[ScriptName, RegExp]>) {
    counts[name] = countMatches(text, pattern);
  }
  counts.letters = countMatches(text, /\p{L}/gu);
  const nonLatin = (Object.keys(SCRIPT_PATTERNS) as ScriptName[])
    .reduce((total, name) => total + counts[name], 0);
  counts.latin = Math.max(0, counts.letters - nonLatin);
  return counts;
}

/** Kana outweighs everything else on a page, even when the detector says Chinese. */
const PAGE_KANA_RATIO = 0.03;
const PAGE_KANA_MIN = 3;
/** A block needs more kana than this share of its letters to count as Japanese prose. */
const UNIT_KANA_RATIO = 0.08;
const UNIT_KANA_MIN = 2;

const SCRIPT_LANGUAGES: Record<Exclude<ScriptName, 'kana' | 'han' | 'hangul'>, string[]> = {
  cyrillic: ['ru', 'uk', 'bg', 'sr', 'be'],
  arabic: ['ar', 'fa', 'ur'],
  hebrew: ['he'],
  thai: ['th'],
  devanagari: ['hi', 'mr', 'ne'],
};

const SCRIPT_ORDER: Array<Exclude<ScriptName, 'kana' | 'han' | 'hangul'>> = [
  'thai', 'hebrew', 'arabic', 'devanagari', 'cyrillic',
];

export function unambiguousScriptLanguage(text: string): string | undefined {
  const counts = countScripts(text);
  if (counts.letters === 0) return undefined;
  if (counts.kana >= PAGE_KANA_MIN && counts.kana / counts.letters >= PAGE_KANA_RATIO) return 'ja';
  if (counts.hangul >= 3 && counts.hangul / counts.letters >= 0.3) return 'ko';
  if (counts.thai >= 3 && counts.thai / counts.letters >= 0.3) return 'th';
  if (counts.hebrew >= 3 && counts.hebrew / counts.letters >= 0.3) return 'he';
  return undefined;
}

export function candidateLanguagesForText(text: string): ReadonlyArray<{ code: string; label: string }> {
  const counts = countScripts(text);
  if (counts.letters === 0) return LANGUAGES;
  const explicitLatin = countMatches(text, /\p{Script=Latin}/gu);
  const modeledNonLatin = (Object.keys(SCRIPT_PATTERNS) as ScriptName[])
    .reduce((total, name) => total + counts[name], 0);
  if (modeledNonLatin + explicitLatin < counts.letters) {
    return LANGUAGES;
  }
  const candidates = new Set<string>();
  if (counts.kana > 0) candidates.add('ja');
  if (counts.hangul > 0) candidates.add('ko');
  if (counts.han > 0) {
    candidates.add('ja');
    candidates.add('zh-hans');
    candidates.add('zh-hant');
  }
  for (const name of SCRIPT_ORDER) {
    if (counts[name] > 0) {
      for (const code of SCRIPT_LANGUAGES[name]) candidates.add(code);
    }
  }
  if (explicitLatin > 0) {
    for (const code of LATIN_SCRIPT_LANGUAGES) candidates.add(code);
  }
  const filtered = LANGUAGES.filter((language) => candidates.has(language.code));
  return filtered.length >= 2 ? filtered : LANGUAGES;
}

export function detectScriptLanguage(text: string): string | undefined {
  const counts = countScripts(text);
  if (counts.kana > 0) return 'ja';
  if (counts.hangul > 0) return 'ko';
  for (const name of SCRIPT_ORDER) {
    if (counts[name] > 0) return SCRIPT_LANGUAGES[name][0];
  }
  if (counts.han > 0) return 'zh-hans';
  if (counts.latin > 0) return 'en';
  return undefined;
}

/**
 * The page language is only a hint for blocks that the script cannot identify.
 * Kana resolves a Han-script guess: CLD3 reads a Japanese page as Chinese. A Latin detection
 * is not overridden, because kana on such a page comes from its chrome or a quotation, and
 * calling the page Japanese would leave its short English blocks untranslated.
 */
const HAN_KANA_OVERRIDE = new Set(['zh-hans', 'zh-hant']);

export function refinePageLanguage(detected: string | undefined, sample: string): string {
  const normalized = normalizeLanguage(detected) ?? '';
  const counts = countScripts(sample);
  if (counts.letters === 0) return normalized;
  const kanaRatio = counts.kana / counts.letters;
  const hanOrUnknown = normalized === '' || HAN_KANA_OVERRIDE.has(normalized);
  if (hanOrUnknown && counts.kana >= PAGE_KANA_MIN && kanaRatio >= PAGE_KANA_RATIO) return 'ja';
  if (normalized) return normalized;
  return detectScriptLanguage(sample) ?? '';
}

export function isProbablyTarget(text: string, target: string): boolean {
  const normalized = normalizeLanguage(target) ?? target;
  const counts = countScripts(text);
  if (counts.letters === 0) return false;
  if (normalized === 'ja') {
    return counts.kana >= PAGE_KANA_MIN && counts.kana / counts.letters >= PAGE_KANA_RATIO;
  }
  if (normalized === 'ko') return counts.hangul > 0;
  if (normalized === 'zh-hans' || normalized === 'zh-hant') {
    return counts.han > 0 && counts.kana === 0 && counts.hangul === 0;
  }
  for (const name of SCRIPT_ORDER) {
    if (counts[name] > 0) return SCRIPT_LANGUAGES[name].includes(normalized);
  }
  return false;
}

const LATIN_SCRIPT_LANGUAGES = new Set([
  'en', 'de', 'es', 'fr', 'it', 'pt', 'nl', 'pl', 'tr', 'vi', 'id', 'ms',
  'sw', 'tl', 'ceb', 'jv', 'az', 'hr', 'sk', 'sl', 'lt', 'lv', 'et', 'eu', 'ca',
]);

export function isLatinLanguage(language: string): boolean {
  return LATIN_SCRIPT_LANGUAGES.has(normalizeLanguage(language) ?? language);
}

/** Names, file names and user names are not prose; translating them only creates noise. */
export function looksLikeProse(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '') return false;
  if (/[.!?。！？:：]\s*$/u.test(trimmed)) return true;
  const words = trimmed.split(/\s+/).filter((word) => /\p{L}/u.test(word));
  return words.length >= 4;
}

/**
 * Decides whether a block is already in the target language, using the block text
 * first and the page language only where the script is ambiguous.
 */
export function isLikelyTargetBlock(text: string, target: string, pageLang?: string): boolean {
  const targetLang = normalizeLanguage(target) ?? target;
  const page = normalizeLanguage(pageLang) ?? '';
  const counts = countScripts(text);
  if (counts.letters === 0) return true;

  if (counts.kana > 0) {
    if (targetLang !== 'ja') return false;
    return counts.kana >= UNIT_KANA_MIN && counts.kana / counts.letters >= UNIT_KANA_RATIO;
  }
  if (counts.hangul > 0) return targetLang === 'ko';

  for (const name of SCRIPT_ORDER) {
    if (counts[name] > 0) return SCRIPT_LANGUAGES[name].includes(targetLang);
  }

  if (counts.han > 0) {
    if (page === 'ja') return targetLang === 'ja';
    if (page === 'zh-hans' || page === 'zh-hant') {
      return targetLang === 'zh-hans' || targetLang === 'zh-hant';
    }
    // Without a page hint, kanji-only text is far more often a name or a date than
    // text that needs translating into Japanese or Chinese.
    if (targetLang === 'ja' || targetLang === 'zh-hans' || targetLang === 'zh-hant') return true;
    return false;
  }

  if (counts.latin > 0) {
    if (isLatinLanguage(targetLang)) return page === targetLang;
    if (page === targetLang) return !looksLikeProse(text);
    return false;
  }
  return false;
}

export function blockSourceLang(text: string, pageLang?: string): string | undefined {
  const page = normalizeLanguage(pageLang) ?? '';
  const counts = countScripts(text);
  if (counts.kana > 0) return 'ja';
  if (counts.hangul > 0) return 'ko';
  for (const name of SCRIPT_ORDER) {
    if (counts[name] > 0) return SCRIPT_LANGUAGES[name][0];
  }
  if (counts.han > 0) {
    if (page === 'ja') return 'ja';
    if (page === 'zh-hant') return 'zh-hant';
    return 'zh-hans';
  }
  // Latin text can be any Western language; only trust the page language when it is Latin.
  if (counts.latin > 0) return isLatinLanguage(page) ? page : undefined;
  return undefined;
}
