import type { FetchOptions, PageResult } from './types.js';
import { join } from 'path';
import { homedir } from 'os';
import { cookieJar } from './cookie-jar.js';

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

// Exported (test seam only, 2026-08-25): pure URL/HTML decision predicates,
// no behavior change — lets the test suite pin the tier-decision logic
// without launching playwright/patchright.
export function isKnownSPA(url: string): boolean {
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

export function randomUA(): string {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

function sanitizeProfileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_.-]/g, '_');
}

function profileDir(name: string): string {
  return join(homedir(), '.agent-browser', 'profiles', sanitizeProfileName(name));
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isXStatusUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.hostname === 'x.com' || u.hostname === 'twitter.com') && /\/status\//.test(u.pathname);
  } catch {
    return false;
  }
}

function isXUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.hostname === 'x.com' || u.hostname === 'twitter.com';
  } catch {
    return false;
  }
}

function cleanXArticleText(text: string): string {
  const noisyExact = new Set([
    'Ad',
    'Promoted',
    'Show more',
    'Translate post',
    'Quote',
    'Reply',
    'Repost',
    'Like',
    'View post analytics',
    'Bookmark',
    'Share',
    'Follow',
    'Following',
    'Verified',
  ]);

  const lines = text
    .split('\n')
    .map((line: string) => line.trim())
    .filter(Boolean)
    .filter((line: string) => !noisyExact.has(line))
    .filter((line: string) => !/^\d+\s*(replies|reposts|quotes|likes|bookmarks)$/i.test(line))
    .filter((line: string) => !/^show this thread$/i.test(line));

  return lines.join('\n').trim();
}

async function collectXArticles(page: any, maxArticles: number): Promise<string[]> {
  await page.waitForSelector('article, article[data-testid="tweet"]', { timeout: 10_000 }).catch(() => undefined);

  const seen = new Set<string>();
  const articles: string[] = [];

  for (let pass = 0; pass < 6 && articles.length < maxArticles; pass++) {
    const batch = await page
      .locator('article')
      .evaluateAll((els: Element[]) => els.map((e) => (e as HTMLElement).innerText).filter(Boolean))
      .catch(() => []);

    if (Array.isArray(batch)) {
      for (const raw of batch as string[]) {
        const clean = cleanXArticleText(raw);
        if (clean.length < 35) continue;
        const key = clean.replace(/\s+/g, ' ').slice(0, 220);
        if (seen.has(key)) continue;
        seen.add(key);
        articles.push(clean);
        if (articles.length >= maxArticles) break;
      }
    }

    if (articles.length >= maxArticles) break;
    await page.mouse.wheel(0, 1400).catch(() => undefined);
    await page.waitForTimeout(900).catch(() => undefined);
  }

  return articles;
}

function xPageHeading(url: string): string {
  try {
    const u = new URL(url);
    if (u.pathname === '/home') return 'X home timeline';
    if (u.pathname === '/explore') return 'X explore';
    if (u.pathname.startsWith('/search')) return 'X search';
    const handle = u.pathname.split('/').filter(Boolean)[0];
    if (handle && !['i', 'messages', 'notifications', 'settings'].includes(handle)) {
      return 'X profile/timeline: @' + handle;
    }
  } catch {
    // fall through
  }
  return 'X timeline';
}

async function extractXTimelineHtml(page: any): Promise<string | null> {
  if (!isXUrl(page.url())) return null;

  const maxArticles = isXStatusUrl(page.url()) ? 8 : 30;
  const articles = await collectXArticles(page, maxArticles);
  if (articles.length === 0 || articles[0].length < 35) {
    return null;
  }

  const blocks = articles.map((article: string, index: number) => {
    const lines = article
      .split('\n')
      .map((line: string) => line.trim())
      .filter(Boolean);
    const body = lines.map((line: string) => '<p>' + escapeHtml(line) + '</p>').join('\n');
    const heading = isXStatusUrl(page.url())
      ? (index === 0 ? 'Primary post' : 'Conversation item ' + (index + 1))
      : 'Timeline item ' + (index + 1);
    return '<article><h2>' + heading + '</h2>' + body + '</article>';
  });

  const heading = isXStatusUrl(page.url()) ? 'X conversation' : xPageHeading(page.url());
  return '<main><h1>' + escapeHtml(heading) + '</h1>' + blocks.join('\n') + '</main>';
}

/** Exponential backoff with jitter for retries. */
function backoffDelay(attempt: number): Promise<void> {
  const base = 500 * Math.pow(2, attempt);
  const jitter = Math.random() * 300;
  return new Promise((r) => setTimeout(r, base + jitter));
}

export function looksLikeSpA(html: string): boolean {
  return JS_FRAMEWORK_PATTERNS.some((re) => re.test(html));
}

/**
 * Detect if the fetched content is mostly CSS/JS garbage.
 * If the ratio of visible text to total HTML is very low, it's garbage.
 */
export function looksLikeGarbage(html: string): boolean {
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

export function extractTitleFromHtml(html: string): string {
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

  // Per-domain cookie jar (allowlist-gated, roadmap #12).
  let hostname = '';
  try { hostname = new URL(url).hostname; } catch { /* leave blank */ }
  const jarActive = hostname ? cookieJar.isAllowed(hostname) : false;

  const baseHeaders = (cookie: string): Record<string, string> => ({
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
    ...(cookie ? { Cookie: cookie } : {}),
    ...options.headers,
  });

  const grabSetCookie = (h: Headers): string[] =>
    typeof (h as any).getSetCookie === 'function'
      ? (h as any).getSetCookie()
      : (h.get('set-cookie') ? [h.get('set-cookie') as string] : []);

  try {
    // Allowlisted hosts: follow redirects MANUALLY so Set-Cookie on each 3xx
    // hop is captured (auth/login flows set the session cookie on a redirect,
    // which redirect:'follow' would swallow). Non-allowlisted: unchanged.
    if (jarActive) {
      let current = url;
      let resp: Response | undefined;
      for (let hop = 0; hop < 8; hop++) {
        const host = (() => { try { return new URL(current).hostname; } catch { return hostname; } })();
        resp = await fetch(current, {
          signal: controller.signal,
          headers: baseHeaders(cookieJar.cookieHeader(host)),
          redirect: 'manual',
        });
        const sc = grabSetCookie(resp.headers);
        if (sc.length) cookieJar.capture(host, sc);
        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.headers.get('location');
          if (loc) { current = new URL(loc, current).toString(); await resp.body?.cancel?.().catch(() => {}); continue; }
        }
        break;
      }
      const r = resp!;
      const contentType = r.headers.get('content-type') ?? '';
      const html = await r.text();
      return { url: current, html, title: extractTitleFromHtml(html), status: r.status, contentType, fetchedAt: new Date(), fetchMethod: 'fetch' };
    }

    const resp = await fetch(url, {
      signal: controller.signal,
      headers: baseHeaders(''),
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

    const xHtml = await extractXTimelineHtml(page);
    const html = xHtml ?? await page.content();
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
 * Fetch a page using Chrome DevTools Protocol — connects to the user's
 * running Chrome instance to reuse login sessions, cookies, and auth state.
 * This is the authenticated path: YouTube, Twitter, Reddit, etc. all Just Work.
 */
async function fetchWithChromeCDP(url: string, options: FetchOptions = {}): Promise<PageResult> {
  const pw = await import('playwright');
  // Try user's Chrome on 9222 first, fall back to OpenClaw's Chrome on 18800
  const cdpUrl = options.chromeCdpUrl ?? 'http://localhost:9222';
  const timeout = options.timeout ?? 15_000;

  const browser = await pw.chromium.connectOverCDP(cdpUrl);

  try {
    // Reuse the first browser context (shares cookies/sessions with user's Chrome)
    const context = browser.contexts()[0] ?? await browser.newContext();
    const page = await context.newPage();

    page.setDefaultTimeout(timeout);
    page.setDefaultNavigationTimeout(timeout);

    const response = await page.goto(url, { waitUntil: 'domcontentloaded' });

    // Wait for JS hydration
    await page.waitForTimeout(1000 + Math.floor(Math.random() * 500));

    const xHtml = await extractXTimelineHtml(page);
    const html = xHtml ?? await page.content();
    const title = await page.title();
    const finalUrl = page.url();
    const status = response?.status() ?? 200;
    const contentType = response?.headers()['content-type'] ?? 'text/html';

    // Close the tab we opened, then DISCONNECT (not close — it's the user's browser)
    await page.close();

    return {
      url: finalUrl,
      html,
      title,
      status,
      contentType,
      fetchedAt: new Date(),
      fetchMethod: 'playwright',
    };
  } finally {
    // Disconnect releases the CDP WebSocket without killing Chrome
    await browser.close();
  }
}

/**
 * Fetch using a named persistent Playwright profile. This is the preferred
 * authenticated path for agent-owned profiles such as x, reddit, github, etc.
 */
async function fetchWithProfile(url: string, options: FetchOptions = {}): Promise<PageResult> {
  let chromium: any;
  // Prefer patchright (CDP-detection patches scrubbed at Chromium binary level).
  // Falls back to playwright-extra+stealth, then plain playwright.
  try {
    const pr = await import('patchright');
    chromium = pr.chromium;
  } catch {
    try {
      const pwExtra = await import('playwright-extra');
      const stealthMod = await import('puppeteer-extra-plugin-stealth');
      chromium = pwExtra.chromium;
      chromium.use(stealthMod.default());
    } catch {
      const pw = await import('playwright');
      chromium = pw.chromium;
    }
  }

  const timeout = options.timeout ?? 15_000;
  // Anti-bot note: do NOT override userAgent in profile mode. The bundled
  // Chromium version is newer than the UA pool here, and a mismatched UA
  // string vs. the real fingerprint (Sec-CH-UA headers, navigator versions)
  // is the single biggest tell for PerimeterX / Akamai. Let the real UA
  // through and rely on the stealth plugin for the rest.
  const context = await chromium.launchPersistentContext(profileDir(options.profile ?? 'default'), {
    headless: !options.headed,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-dev-shm-usage',
    ],
    viewport: { width: 1920, height: 1080 },
    locale: 'en-US',
    timezoneId: 'America/New_York',
    extraHTTPHeaders: {
      'Accept-Language': 'en-US,en;q=0.9',
      ...options.headers,
    },
  });

  try {
    const page = await context.newPage();
    page.setDefaultTimeout(timeout);
    page.setDefaultNavigationTimeout(timeout);
    const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1200);
    const xHtml = await extractXTimelineHtml(page);
    const html = xHtml ?? await page.content();
    const title = await page.title();
    return {
      url: page.url(),
      html,
      title,
      status: response?.status() ?? 200,
      contentType: response?.headers()['content-type'] ?? 'text/html',
      fetchedAt: new Date(),
      fetchMethod: 'playwright-stealth',
    };
  } finally {
    await context.close().catch(() => undefined);
  }
}

/**
 * Check if Chrome CDP endpoint is reachable.
 */
/**
 * Check Chrome CDP endpoints in priority order:
 * 1. User's Chrome on port 9222 (has real logins)
 * 2. OpenClaw's managed Chrome on port 18800 (isolated but always running)
 * Returns the first available CDP URL, or null.
 */
async function findChromeCDP(preferredUrl?: string): Promise<string | null> {
  const candidates = [
    preferredUrl,
    'http://localhost:9222',
    'http://localhost:18800',
  ].filter(Boolean) as string[];

  for (const url of candidates) {
    try {
      const resp = await fetch(`${url}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (resp.ok) return url;
    } catch {
      // try next
    }
  }
  return null;
}

async function isChromeAvailable(cdpUrl: string = 'http://localhost:9222'): Promise<boolean> {
  return (await findChromeCDP(cdpUrl)) !== null;
}

/**
 * Domains that benefit from authenticated Chrome sessions.
 * When useChrome is 'auto', these domains trigger CDP connection.
 */
const AUTH_BENEFIT_DOMAINS = [
  'twitter.com', 'x.com',
  'reddit.com',
  'youtube.com',
  'instagram.com',
  'facebook.com',
  'linkedin.com',
  'tiktok.com',
  'medium.com',
  'substack.com',
  'notion.so',
  'github.com',
];

export function benefitsFromAuth(url: string): boolean {
  try {
    const hostname = new URL(url).hostname;
    return AUTH_BENEFIT_DOMAINS.some((d) => hostname === d || hostname.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

/**
 * Fetch a web page. Auto-selects between simple fetch, Playwright, and Chrome CDP.
 *
 * Strategy:
 *  1. If useChrome → connect to user's Chrome via CDP (authenticated sessions)
 *  2. If noPlaywright → always use simple fetch
 *  3. If forcePlaywright → always use Playwright
 *  4. If domain benefits from auth AND Chrome is available → use Chrome CDP
 *  5. Otherwise: try simple fetch first; if the page looks like a SPA, retry with Playwright
 */
/**
 * Wraps a fetch function with exponential backoff retry on transient failures.
 * Retries on: network errors, 5xx responses, and timeouts. Does NOT retry on 4xx.
 */
async function withRetry<T extends PageResult>(
  fn: () => Promise<T>,
  maxAttempts: number = 2,
  debug: boolean = false,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    try {
      const result = await fn();
      // Retry on 5xx
      if (result.status >= 500 && attempt < maxAttempts) {
        if (debug) console.error(`[agent-browser] ${result.status} on attempt ${attempt + 1}, retrying...`);
        await backoffDelay(attempt);
        continue;
      }
      return result;
    } catch (err) {
      lastError = err;
      const msg = (err as Error).message ?? String(err);
      // Don't retry on 4xx or permanent failures
      if (/40\d|401|403|404/.test(msg)) {
        throw err;
      }
      if (attempt < maxAttempts) {
        if (debug) console.error(`[agent-browser] fetch error on attempt ${attempt + 1}: ${msg}, retrying...`);
        await backoffDelay(attempt);
      }
    }
  }
  throw lastError;
}

// Stamp telemetry (via + escalationReason) onto a result without mutating the
// individual fetchers — fetchPage is the only place that knows the full story.
function stamp(
  r: PageResult,
  via: NonNullable<PageResult['via']>,
  escalationReason: PageResult['escalationReason'] = null,
): PageResult {
  r.via = via;
  r.escalationReason = escalationReason;
  return r;
}

export async function fetchPage(url: string, options: FetchOptions = {}): Promise<PageResult> {
  const debug = options.debug ?? false;
  const retries = options.maxRetries ?? 2;

  // ── Named persistent profile path ──────────────────────────────────────────
  if (options.profile) {
    return stamp(await withRetry(() => fetchWithProfile(url, options), retries, debug), 'profile', 'profile');
  }

  // ── Chrome CDP path (authenticated sessions) ──────────────────────────────
  if (options.useChrome) {
    try {
      return stamp(await withRetry(() => fetchWithChromeCDP(url, options), retries, debug), 'chrome-cdp', 'forced');
    } catch (err) {
      if (debug) console.error(`[agent-browser] Chrome CDP failed for ${url}: ${(err as Error).message ?? err}`);
      // Fall through to normal path
    }
  }

  // ── Auto-detect: use Chrome for auth-gated domains if available ───────────
  if (!options.noPlaywright && benefitsFromAuth(url)) {
    const cdpUrl = await findChromeCDP(options.chromeCdpUrl);
    if (cdpUrl) {
      try {
        if (debug) console.error(`[agent-browser] Using Chrome session (${cdpUrl}) for ${new URL(url).hostname}`);
        return stamp(await withRetry(() => fetchWithChromeCDP(url, { ...options, chromeCdpUrl: cdpUrl }), retries, debug), 'chrome-cdp', 'auth-domain');
      } catch (err) {
        if (debug) console.error(`[agent-browser] Chrome CDP failed: ${(err as Error).message ?? err}`);
      }
    }
  }

  // ── Simple fetch path (forced) ────────────────────────────────────────────
  if (options.noPlaywright) {
    return stamp(await withRetry(() => fetchSimple(url, options), retries, debug), 'fetch', null);
  }

  // Known SPA domains → skip simple fetch entirely
  if (options.forcePlaywright || isKnownSPA(url)) {
    const reason = options.forcePlaywright ? 'forced' : 'known-spa';
    try {
      return stamp(await withRetry(() => fetchWithPlaywright(url, options), retries, debug), 'playwright', reason);
    } catch (err) {
      if (debug) console.error(`[agent-browser] Playwright failed for ${url}: ${(err as Error).message ?? err}, falling back to simple fetch`);
      return stamp(await withRetry(() => fetchSimple(url, options), retries, debug), 'fetch', reason);
    }
  }

  // Auto-detect: start with the cheap path
  const result = await withRetry(() => fetchSimple(url, options), retries, debug);

  const isHtml = result.contentType.includes('text/html');
  const contentIsEmpty = result.html.length < 500;
  const escalationReason: PageResult['escalationReason'] =
    contentIsEmpty ? 'empty'
    : looksLikeSpA(result.html) ? 'spa'
    : looksLikeGarbage(result.html) ? 'garbage'
    : null;

  if (debug && escalationReason) {
    console.error(`[agent-browser] escalating to Playwright: reason=${escalationReason}`);
  }

  if (isHtml && escalationReason) {
    try {
      return stamp(await withRetry(() => fetchWithPlaywright(url, options), retries, debug), 'playwright', escalationReason);
    } catch {
      // Escalation failed — return the cheap result but record that we TRIED
      // to escalate and why (so an empty/garbage result is explained).
      return stamp(result, 'fetch', escalationReason);
    }
  }

  return stamp(result, 'fetch', null);
}
