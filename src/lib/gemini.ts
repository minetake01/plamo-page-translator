import { candidateLanguagesForText, languageLabel } from './languages';
import type { RegionAction, RegionInfo, Settings } from './types';

export interface GeminiRegionResult {
  action: RegionAction;
  confidence: number;
}

export class GeminiError extends Error {
  override name = 'GeminiError';
  readonly status: number;
  readonly retryAfterMs?: number;

  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number.parseInt(trimmed, 10) * 1_000;
    return Math.max(1_000, Math.min(300_000, ms));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(1_000, Math.min(300_000, dateMs - Date.now()));
  }
  return undefined;
}

export function sanitizePageUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl.replace(/[?#].*$/, '');
  }
}

async function post(settings: Settings, body: unknown): Promise<Record<string, unknown>> {
  if (!settings.geminiApiKey) throw new GeminiError(0, 'Gemini API key is not configured');
  const response = await fetch(settings.geminiEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': settings.geminiApiKey,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.max(5_000, settings.timeoutMs)),
  });
  if (!response.ok) {
    const retryAfterMs = response.status === 429
      ? parseRetryAfterMs(response.headers.get('retry-after'))
      : undefined;
    throw new GeminiError(response.status, `Gemini returned HTTP ${response.status}`, retryAfterMs);
  }
  return (await response.json()) as Record<string, unknown>;
}

function answersOf(raw: Record<string, unknown>): Record<string, unknown> {
  const answers = raw.answers;
  if (typeof answers !== 'object' || answers === null) {
    throw new GeminiError(0, 'Gemini returned no answers');
  }
  return answers as Record<string, unknown>;
}

export async function geminiDetectLanguage(
  settings: Settings,
  text: string,
): Promise<{ lang?: string; confidence: number }> {
  const sample = text.slice(0, 800);
  const criteria: Record<string, string> = {};
  for (const language of candidateLanguagesForText(sample)) criteria[language.code] = language.label;
  const raw = await post(settings, {
    model: 'gemini-decision-1',
    input: [{ type: 'text', text: sample }],
    questions: {
      lang: {
        type: 'choice',
        instructions: 'What is the primary language of the main readable content?',
        criteria,
      },
    },
  });
  const answer = answersOf(raw).lang;
  if (!answer || typeof answer !== 'object') return { confidence: 0 };
  const choice = (answer as { choice?: unknown }).choice;
  const confidence = (answer as { confidence?: unknown }).confidence;
  return {
    lang: typeof choice === 'string' ? choice : undefined,
    confidence: typeof confidence === 'number' ? confidence : 0,
  };
}

export async function geminiClassifyRegions(
  settings: Settings,
  imageDataUrl: string | undefined,
  page: { title: string; url: string; lang?: string },
  regions: RegionInfo[],
  context: { targetLang?: string; pageLang?: string } = {},
): Promise<Map<string, GeminiRegionResult>> {
  if (regions.length === 0) return new Map();
  const target = context.targetLang ? languageLabel(context.targetLang) : 'the target language';
  const pageLang = context.pageLang ?? page.lang ?? '';
  const lines = [
    `Page: ${page.title || '(untitled)'}`,
    `URL: ${sanitizePageUrl(page.url)}`,
    `Reader language (translate into): ${target}`,
    pageLang ? `Detected page language: ${languageLabel(pageLang)}` : 'Detected page language: unknown',
    'Decision criteria:',
    '- YES (translate): Primary readable content such as article body, headings, descriptions, captions, quotes, comments.',
    '- NO (skip): Navigation, tabs, menus, buttons, UI labels, file names, code, timestamps, metadata, ads, cookie banners, or mixed containers.',
    'Regions (viewport coordinates; screenshot shows the currently visible viewport, regions outside it are described by text outline):',
    'A region that repeats in a list or table is outlined once per item with the same label.',
    ...regions.map((region) => {
      const boxes = region.boxes
        .map(([x, y, width, height]) => `${Math.round(x)},${Math.round(y)},${Math.round(width)},${Math.round(height)}`)
        .join(' ');
      return `${region.id.toUpperCase()}: <${region.tag}>${region.role ? ` role=${region.role}` : ''}${region.repeat ? ` repeat="${region.repeat}"` : ''} box=${boxes} linkDensity=${region.linkDensity.toFixed(2)} codeDensity=${region.codeDensity.toFixed(2)} text="${region.text.replace(/\s+/g, ' ').slice(0, 80)}"`;
    }),
  ];
  const input: Array<Record<string, unknown>> = [{ type: 'text', text: lines.join('\n') }];
  if (imageDataUrl) {
    const data = imageDataUrl.replace(/^data:image\/[a-z]+;base64,/i, '');
    input.push({
      type: 'image',
      data,
      mime_type: imageDataUrl.startsWith('data:image/png') ? 'image/png' : 'image/jpeg',
      resolution: 'medium',
    });
  }
  const questions: Record<string, unknown> = {};
  for (const region of regions) {
    const label = region.id.toUpperCase();
    questions[region.id] = {
      type: 'noul',
      instructions: `Region ${label} (<${region.tag}>${region.role ? ` role=${region.role}` : ''}${region.repeat ? `, ${region.repeat}` : ''}): should its text be translated for a ${target} reader?`,
    };
  }
  const raw = await post(settings, { model: 'gemini-decision-1', input, questions });
  const answers = answersOf(raw);
  const result = new Map<string, GeminiRegionResult>();
  for (const region of regions) {
    const answer = answers[region.id];
    if (!answer || typeof answer !== 'object') continue;
    const noul = (answer as { noul?: unknown }).noul;
    if (typeof noul !== 'number') continue;
    const probability = Math.max(0, Math.min(1, noul));
    if (probability >= 0.5) {
      result.set(region.id, { action: 'translate', confidence: probability });
    } else {
      result.set(region.id, { action: 'skip', confidence: 1 - probability });
    }
  }
  return result;
}
