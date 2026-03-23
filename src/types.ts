// Core types for agent-browser

export interface FetchOptions {
  /** Use Playwright even for static pages */
  forcePlaywright?: boolean;
  /** Skip Playwright, always use simple fetch */
  noPlaywright?: boolean;
  /** Request timeout in ms (default: 15000) */
  timeout?: number;
  /** Extra HTTP headers */
  headers?: Record<string, string>;
  /** Session name for cookie persistence */
  session?: string;
  /** Skip cache */
  noCache?: boolean;
  /** Max age for cached content in ms (default: 3600000 = 1hr) */
  cacheMaxAge?: number;
  /** Query string to focus extraction */
  query?: string;
  /** Max tokens to return */
  maxTokens?: number;
}

export interface PageResult {
  url: string;
  html: string;
  title: string;
  status: number;
  contentType: string;
  fetchedAt: Date;
  fetchMethod: 'playwright' | 'playwright-stealth' | 'fetch';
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
