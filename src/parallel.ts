import type { ExtractedContent, ParallelOptions } from './types.js';
import { fetchPage } from './fetcher.js';
import { extractContent } from './extractor.js';
import { budgetContent } from './budgeter.js';
import { ContentCache } from './cache.js';

interface FetchResult {
  url: string;
  content?: ExtractedContent;
  budgeted?: string;
  error?: string;
}

/**
 * Extract hostname from URL for rate limiting.
 */
function hostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/**
 * Sleep for ms milliseconds.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetch and extract multiple URLs in parallel with:
 *  - Configurable concurrency limit (default: 3)
 *  - Per-domain rate limiting (default: 1 req/sec)
 *  - Partial results: failures reported, not thrown
 */
export async function fetchMany(
  urls: string[],
  options: ParallelOptions = {}
): Promise<FetchResult[]> {
  const concurrency = options.concurrency ?? 3;
  const domainDelay = options.domainDelay ?? 1000;
  const cache = new ContentCache();

  // Track last request time per domain
  const domainLastRequest = new Map<string, number>();

  const results: FetchResult[] = new Array(urls.length);
  let index = 0;

  async function worker(): Promise<void> {
    while (index < urls.length) {
      const i = index++;
      const url = urls[i];

      try {
        // Cache check
        if (!options.noCache) {
          const cached = cache.get(url, options.cacheMaxAge);
          if (cached) {
            let budgeted: string | undefined;
            if (options.maxTokens) {
              budgeted = budgetContent(cached.content, options.maxTokens);
            }
            results[i] = { url, content: cached.content, budgeted };
            continue;
          }
        }

        // Rate limiting per domain
        const host = hostname(url);
        const lastReq = domainLastRequest.get(host) ?? 0;
        const elapsed = Date.now() - lastReq;
        if (elapsed < domainDelay) {
          await sleep(domainDelay - elapsed);
        }
        domainLastRequest.set(host, Date.now());

        // Fetch + extract
        const pageResult = await fetchPage(url, options);
        const content = await extractContent(pageResult.html, {
          url: pageResult.url,
          query: options.query,
        });

        // Cache the result
        if (!options.noCache) {
          cache.set(url, content);
        }

        let budgeted: string | undefined;
        if (options.maxTokens) {
          budgeted = budgetContent(content, options.maxTokens);
        }

        results[i] = { url, content, budgeted };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        results[i] = { url, error: message };
      }
    }
  }

  // Spawn workers
  const workers = Array.from({ length: Math.min(concurrency, urls.length) }, worker);
  await Promise.all(workers);

  return results;
}

export type { FetchResult };
