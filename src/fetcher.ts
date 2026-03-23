import type { FetchOptions, PageResult } from './types.js';

// Signatures that suggest a JS framework / SPA
const JS_FRAMEWORK_PATTERNS = [
  /__NEXT_DATA__/,
  /ng-version=/,
  /data-reactroot/,
  /data-v-[a-f0-9]+/,   // Vue
  /<script[^>]+type="module"/,
  /window\.__nuxt__/,
  /window\.__INITIAL_STATE__/,
  /window\.Ember/,
  /svelte-/,
  /window\.__r\b/,           // Reddit
  /reddit\.com/,             // Reddit URLs in scripts
  /data-faceplate-/,         // Reddit Faceplate components
  /shreddit-/,               // Reddit Shreddit components
  /_reddit_/i,               // Any reddit reference
  /tailwindcss/i,            // Tailwind (common in SPAs)
  /createRoot\b/,            // React 18 createRoot
  /hydrateRoot\b/,           // React 18 hydration
];

// Domains known to be SPAs that need Playwright
const KNOWN_SPA_DOMAINS = [
  'reddit.com',
  'twitter.com',
  'x.com',
  'instagram.com',
  'facebook.com',
  'linkedin.com',
  'tiktok.com',
  'discord.com',
  'notion.so',
  'figma.com',
  'canva.com',
  'app.slack.com',
];

function isKnownSPA(url: string): boolean {
  try {
    const hostname = new URL(url).hostname;
    return KNOWN_SPA_DOMAINS.some((d) => hostname === d || hostname.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

// Realistic User-Agent pool — rotated per request
const USER_AGENTS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:125.0) Gecko/20100101 Firefox/125.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36 Edg/123.0.0.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64; rv:125.0) Gecko/20100101 Firefox/125.0',
];

function randomUA(): string {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

/** Random delay between requests to look human */
function humanDelay(): Promise<void> {
  return new Promise((r) => setTimeout(r, 300 + Math.random() * 1200));
}

function looksLikeSpA(html: string): boolean {
  return JS_FRAMEWORK_PATTERNS.some((re) => re.test(html));
}

/**
 * Detect if the fetched content is mostly CSS/JS garbage.
 * If the ratio of visible text to total HTML is very low, it's garbage.
 */
function looksLikeGarbage(html: string): boolean {
  // Strip all tags
  const textOnly = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  // Strip CSS-like content (long runs of selectors/properties)
  const withoutCss = textOnly.replace(/[.#][a-z][\w-]*\s*\{[^}]*\}/gi, '').trim();
  
  // If the original HTML is big but extracted text is tiny → garbage
  if (html.length > 10_000 && withoutCss.length < html.length * 0.05) {
    return true;
  }
  
  // High ratio of CSS class-like patterns
  const cssClassCount = (html.match(/class="[^"]{100,}"/g) || []).length;
  if (cssClassCount > 50) {
    return true;
  }
  
  // Tailwind dump: tons of utility classes
  const tailwindDump = (html.match(/(?:flex|grid|text-|bg-|p-|m-|w-|h-|rounded|shadow|border){3,}/g) || []).length;
  if (tailwindDump > 20) {
    return true;
  }

  return false;
}

function extractTitleFromHtml(html: string): string {
  const match = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  return match ? match[1].trim() : '';
}

/**
 * Fetch a page using simple HTTP (no JS execution).
 * Fast and lightweight — preferred for static pages.
 */
async function fetchSimple(url: string, options: FetchOptions = {}): Promise<PageResult> {
  const controller = new AbortController();
  const timeout = options.timeout ?? 15_000;
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': randomUA(),
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        'Cache-Control': 'no-cache',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1',
        ...options.headers,
      },
      redirect: 'follow',
    });

    const contentType = resp.headers.get('content-type') ?? '';
    const html = await resp.text();
    const title = extractTitleFromHtml(html);

    return {
      url: resp.url ?? url,
      html,
      title,
      status: resp.status,
      contentType,
      fetchedAt: new Date(),
      fetchMethod: 'fetch',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch a page using Playwright with stealth mode.
 * Defeats most bot detection (Cloudflare, DataDome, etc.)
 */
async function fetchWithPlaywright(url: string, options: FetchOptions = {}): Promise<PageResult> {
  let chromium: any;
  let stealthPlugin: any;

  try {
    // Try stealth-enhanced Playwright first
    const pwExtra = await import('playwright-extra');
    const stealthMod = await import('puppeteer-extra-plugin-stealth');
    stealthPlugin = stealthMod.default();
    chromium = pwExtra.chromium;
    chromium.use(stealthPlugin);
  } catch {
    // Fall back to vanilla Playwright if stealth deps not available
    const pw = await import('playwright');
    chromium = pw.chromium;
  }

  const ua = randomUA();
  const timeout = options.timeout ?? 15_000;

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
    ],
  });

  try {
    const context = await browser.newContext({
      userAgent: ua,
      viewport: { width: 1920, height: 1080 },
      locale: 'en-US',
      timezoneId: 'America/New_York',
      extraHTTPHeaders: {
        'Accept-Language': 'en-US,en;q=0.9',
        ...options.headers,
      },
    });

    const page = await context.newPage();
    page.setDefaultTimeout(timeout);
    page.setDefaultNavigationTimeout(timeout);

    const response = await page.goto(url, { waitUntil: 'domcontentloaded' });

    // Human-like wait for JS hydration (randomized)
    await page.waitForTimeout(800 + Math.floor(Math.random() * 700));

    const html = await page.content();
    const title = await page.title();
    const finalUrl = page.url();
    const status = response?.status() ?? 200;
    const contentType = response?.headers()['content-type'] ?? 'text/html';

    return {
      url: finalUrl,
      html,
      title,
      status,
      contentType,
      fetchedAt: new Date(),
      fetchMethod: 'playwright-stealth',
    };
  } finally {
    await browser.close();
  }
}

/**
 * Fetch a web page. Auto-selects between simple fetch and Playwright.
 *
 * Strategy:
 *  1. If noPlaywright → always use simple fetch
 *  2. If forcePlaywright → always use Playwright
 *  3. Otherwise: try simple fetch first; if the page looks like a SPA, retry with Playwright
 */
export async function fetchPage(url: string, options: FetchOptions = {}): Promise<PageResult> {
  if (options.noPlaywright) {
    return fetchSimple(url, options);
  }

  // Known SPA domains → skip simple fetch entirely, go straight to Playwright
  if (options.forcePlaywright || isKnownSPA(url)) {
    try {
      return await fetchWithPlaywright(url, options);
    } catch (err) {
      // Log the error so silent fallbacks are visible
      console.error(`[agent-browser] Playwright failed for ${url}: ${(err as Error).message ?? err}`);
      console.error('[agent-browser] Falling back to simple fetch — content quality may be degraded');
      return fetchSimple(url, options);
    }
  }

  // Small random delay to avoid burst patterns
  await humanDelay();

  // Auto-detect: start with the cheap path
  const result = await fetchSimple(url, options);

  const isHtml = result.contentType.includes('text/html');
  const contentIsEmpty = result.html.length < 500;

  // Retry with Playwright if:
  // 1. Content is empty (< 500 chars)
  // 2. HTML looks like a SPA framework
  // 3. Content is mostly CSS/JS garbage (Tailwind dumps, etc.)
  const needsPlaywright =
    contentIsEmpty ||
    looksLikeSpA(result.html) ||
    looksLikeGarbage(result.html);

  if (isHtml && needsPlaywright) {
    try {
      return await fetchWithPlaywright(url, options);
    } catch {
      // Playwright failed — fall back to what we already have
      return result;
    }
  }

  return result;
}
