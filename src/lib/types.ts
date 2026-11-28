export type Protocol = 'plamo' | 'openai-chat';

export type TranslationForm = 'polite' | 'plain';

export type RegionAction = 'translate' | 'skip' | 'labels_only' | 'descend';

export type SitePolicy = 'always' | 'never';

export type ViewportClass = 'narrow' | 'wide';

export interface Settings {
  protocol: Protocol;
  endpoint: string;
  model: string;
  apiKey: string;
  targetLang: string;
  form: TranslationForm;
  autoTranslate: boolean;
  sitePolicies: Record<string, SitePolicy>;
  timeoutMs: number;
  concurrency: number;
  addSpecialTokens: boolean;
  langChange: boolean;
  shortTextMin: number;
  geminiEnabled: boolean;
  geminiApiKey: string;
  geminiEndpoint: string;
  geminiScreenshot: boolean;
  testMode: boolean;
}

export interface TranslationRequest {
  text: string;
  context?: string;
  sourceLang?: string;
  targetLang: string;
  form?: TranslationForm;
  glossary?: Array<{ source: string; target: string }>;
}

/** x, y, width, height in viewport coordinates at collection time. */
export type Box = [number, number, number, number];

/**
 * What a rule applies to. A selector may match many elements (the same part of every
 * item in a list); a column is resolved through the table grid so spans are honored.
 */
export type RegionTarget =
  | { kind: 'selector'; selector: string }
  | { kind: 'column'; table: string; column: number };

export interface RegionInfo {
  id: string;
  target: RegionTarget;
  tag: string;
  role?: string;
  level: number;
  /** One box per outlined occurrence; a repeated part is outlined on each item. */
  boxes: Box[];
  /** How the region spans a repeated structure, e.g. a table column. */
  repeat?: string;
  text: string;
  linkDensity: number;
  codeDensity: number;
  action: RegionAction;
  confidence: number;
  mixed: boolean;
}

export interface RegionRule {
  target: RegionTarget;
  action: RegionAction;
  source: 'manual' | 'gemini' | 'heuristic';
  confidence: number;
  scope: 'profile' | 'url';
  urlPattern?: string;
}

export interface SiteProfile {
  id: string;
  origin: string;
  pathPattern: string;
  viewportClass: ViewportClass;
  skeletonHash: string;
  features: number[];
  pageLang?: string;
  regions: RegionRule[];
  createdAt: number;
  updatedAt: number;
  hits: number;
}

export interface Status {
  state: 'idle' | 'translating' | 'done' | 'error' | 'already-target';
  translated: number;
  total: number;
  /** Units the last pass could not translate; a retry can attempt exactly these again. */
  failed: number;
  message?: string;
}
