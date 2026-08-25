/**
 * agent-browser — Token-efficient web browsing for AI agents
 *
 * Main public API. Import this in your TypeScript/JavaScript project:
 *
 *   import { fetch, fetchMany } from 'agent-browser';
 *
 * Note: We re-export `fetch` as `fetchUrl` to avoid shadowing the global `fetch`.
 */

export type {
  FetchOptions,
  PageResult,
  ExtractedContent,
  ExtractOptions,
  Section,
  Table,
  Link,
  PageMetadata,
  BrowserReceipt,
  ContentQualityReport,
  QualitySignal,
  ParallelOptions,
  CachedResult,
  Cookie,
  // TTS types
  TTSConfig,
  SpeakOptions,
  TTSResult,
  Voice,
  VoiceCreateOptions,
  AudioFormat,
} from './types.js';
export { TTSError } from './types.js';

export { fetchPage } from './fetcher.js';
export { extractContent } from './extractor.js';
export { budgetContent, estimateTokens } from './budgeter.js';
export { ContentCache } from './cache.js';
export { assessContentQuality, buildBrowserReceipt, formatReceipt } from './quality.js';
export { SessionManager } from './session.js';
export { fetchMany } from './parallel.js';
export type { FetchResult } from './parallel.js';
export { VoxtralTTS } from './tts.js';

// ── High-level convenience API ───────────────────────────────────────────────

import { fetchPage } from './fetcher.js';
import { extractContent } from './extractor.js';
import { budgetContent } from './budgeter.js';
import { ContentCache } from './cache.js';
import { fetchMany as _fetchMany } from './parallel.js';
import { buildBrowserReceipt } from './quality.js';
import type { FetchOptions, ExtractedContent, ParallelOptions } from './types.js';

const _cache = new ContentCache();

/**
 * Fetch a URL and return clean, token-optimized content.
 *
 * @param url     - Page URL to fetch
 * @param options - FetchOptions (maxTokens, query, noCache, session, ...)
 * @returns Extracted content, optionally budget-trimmed
 */
export async function browse(
  url: string,
  options: FetchOptions & { maxTokens?: number } = {}
): Promise<{ content: ExtractedContent; text: string; receipt: import('./types.js').BrowserReceipt }> {
  // Cache check
  if (!options.noCache) {
    const cached = _cache.get(url, options.cacheMaxAge);
    if (cached) {
      const text = options.maxTokens
        ? budgetContent(cached.content, options.maxTokens)
        : cached.content.markdown;
      const receipt = buildBrowserReceipt({
        requestedUrl: url,
        content: cached.content,
        cacheHit: true,
        cachedAt: cached.cachedAt,
        query: options.query,
        outputText: text,
      });
      return { content: cached.content, text, receipt };
    }
  }

  const pageResult = await fetchPage(url, options);
  const content = await extractContent(pageResult.html, {
    url: pageResult.url,
    query: options.query,
  });

  if (!options.noCache) {
    _cache.set(url, content);
  }

  const text = options.maxTokens
    ? budgetContent(content, options.maxTokens)
    : content.markdown;
  const receipt = buildBrowserReceipt({
    requestedUrl: url,
    page: pageResult,
    content,
    cacheHit: false,
    query: options.query,
    outputText: text,
  });

  return { content, text, receipt };
}

/**
 * Fetch multiple URLs in parallel.
 */
export async function browseMany(
  urls: string[],
  options: ParallelOptions = {}
) {
  return _fetchMany(urls, options);
}
