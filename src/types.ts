// Core types for agent-browser

export interface FetchOptions {
  /** Use Playwright even for static pages */
  forcePlaywright?: boolean;
  /** Skip Playwright, always use simple fetch */
  noPlaywright?: boolean;
  /** Connect to user's Chrome via CDP for authenticated sessions */
  useChrome?: boolean;
  /** Chrome DevTools Protocol endpoint (default: http://localhost:9222) */
  chromeCdpUrl?: string;
  /** Request timeout in ms (default: 15000) */
  timeout?: number;
  /** Extra HTTP headers */
  headers?: Record<string, string>;
  /** Session name for cookie persistence */
  session?: string;
  /** Persistent browser profile name for authenticated site sessions */
  profile?: string;
  /** Run persistent profile browser headed instead of headless */
  headed?: boolean;
  /** Skip cache */
  noCache?: boolean;
  /** Max age for cached content in ms (default: 3600000 = 1hr) */
  cacheMaxAge?: number;
  /** Query string to focus extraction */
  query?: string;
  /** Max tokens to return */
  maxTokens?: number;
  /** Max retries on transient failures (default: 2) */
  maxRetries?: number;
  /** Enable debug logging to stderr */
  debug?: boolean;
}

export interface PageResult {
  url: string;
  html: string;
  title: string;
  status: number;
  contentType: string;
  fetchedAt: Date;
  fetchMethod: 'playwright' | 'playwright-stealth' | 'fetch';
  // Telemetry (2026-06-10): which strategy actually served the result, and —
  // when the cheap path was abandoned — why. Makes "why was this slow/empty"
  // answerable from the response instead of needing --debug logs.
  via?: 'fetch' | 'playwright' | 'chrome-cdp' | 'profile';
  escalationReason?: 'empty' | 'spa' | 'garbage' | 'known-spa' | 'forced'
    | 'auth-domain' | 'profile' | null;
}

export interface QualitySignal {
  name: string;
  level: 'info' | 'warning' | 'error';
  detail: string;
}

export interface ContentQualityReport {
  score: number;
  status: 'green' | 'yellow' | 'red';
  signals: QualitySignal[];
}

export interface BrowserReceipt {
  requestedUrl: string;
  finalUrl: string;
  status: number | null;
  fetchMethod: PageResult['fetchMethod'] | 'cache';
  // Telemetry (2026-06-10): high-level strategy + why the cheap path was left.
  via?: PageResult['via'] | 'cache';
  escalationReason?: PageResult['escalationReason'];
  contentType?: string;
  fetchedAt: string;
  cacheHit: boolean;
  cacheAgeMs?: number;
  rawTokens: number;
  outputTokens?: number;
  sectionCount: number;
  linkCount: number;
  tableCount: number;
  quality: ContentQualityReport;
  warnings: string[];
}

export interface Section {
  level: number;         // heading level (1-6), 0 = no heading
  heading: string;       // heading text (empty if no heading)
  content: string;       // section content as markdown
  tokenEstimate: number;
  relevanceScore?: number; // set when query provided
}

export interface Table {
  heading: string;       // nearest preceding heading
  headers: string[];
  rows: string[][];
  tokenEstimate: number;
}

export interface Link {
  text: string;
  url: string;
  isExternal: boolean;
}

export interface PageMetadata {
  description?: string;
  author?: string;
  publishedDate?: string;
  siteName?: string;
  ogImage?: string;
}

export interface ExtractedContent {
  title: string;
  url: string;
  markdown: string;
  sections: Section[];
  tables: Table[];
  links: Link[];
  metadata: PageMetadata;
  tokenEstimate: number;
  recipe?: string;
  recipeWarnings?: string[];
  quality?: ContentQualityReport;
}

export interface ExtractOptions {
  url?: string;
  query?: string;
}

export interface ParallelOptions extends FetchOptions {
  /** Max concurrent fetches (default: 3) */
  concurrency?: number;
  /** Min ms between requests to same domain (default: 1000) */
  domainDelay?: number;
}

export interface CachedResult {
  content: ExtractedContent;
  cachedAt: number;
  url: string;
}

export interface Cookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

// ── TTS Types ────────────────────────────────────────────────────────────────

/** Supported audio output formats */
export type AudioFormat = 'mp3' | 'wav' | 'pcm' | 'flac' | 'opus';

/** Configuration for VoxtralTTS client */
export interface TTSConfig {
  /** Mistral API key (or env MISTRAL_API_KEY) */
  apiKey?: string;
  /** Base URL — defaults to https://api.mistral.ai, override for self-hosted vLLM */
  baseUrl?: string;
  /** Default voice ID or preset name */
  defaultVoice?: string;
  /** Default audio format (default: mp3) */
  defaultFormat?: AudioFormat;
  /** Default language code (default: en) */
  defaultLanguage?: string;
  /** Request timeout in ms (default: 30000) */
  timeout?: number;
}

/** Options for a single speak() or speakStream() call */
export interface SpeakOptions {
  /** Voice ID or preset name (overrides config default) */
  voice?: string;
  /** Audio format (overrides config default) */
  format?: AudioFormat;
  /** Language code: en, fr, de, es, nl, pt, it, hi, ar */
  language?: string;
  /** Model identifier (default: mistral-tts-latest) */
  model?: string;
  /** Speed multiplier (0.5 – 2.0, default: 1.0) */
  speed?: number;
}

/** Result from speak() */
export interface TTSResult {
  /** Raw audio buffer */
  audio: Buffer;
  /** Audio format */
  format: AudioFormat;
  /** Duration in seconds (estimated from buffer size, not always exact) */
  durationEstimate?: number;
  /** Voice used */
  voice: string;
  /** Characters synthesized */
  charCount: number;
}

/** Options when creating a custom voice */
export interface VoiceCreateOptions {
  /** URL-friendly slug */
  slug?: string;
  /** Languages this voice supports */
  languages?: string[];
  /** Gender label */
  gender?: string;
  /** Approximate speaker age */
  age?: number;
  /** Arbitrary tags for filtering */
  tags?: string[];
}

/** A registered voice */
export interface Voice {
  /** Unique voice ID */
  id: string;
  /** Display name */
  name: string;
  /** URL-friendly slug */
  slug?: string;
  /** Languages */
  languages?: string[];
  /** Gender */
  gender?: string;
  /** Age */
  age?: number;
  /** Tags */
  tags?: string[];
  /** When the voice was created */
  createdAt?: string;
}

/** Error from the TTS API */
export class TTSError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number,
    public readonly body?: unknown
  ) {
    super(message);
    this.name = 'TTSError';
  }
}
