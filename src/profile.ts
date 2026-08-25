import { join } from 'path';
import { homedir } from 'os';
import { mkdir } from 'fs/promises';

function sanitizeProfileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_.-]/g, '_');
}

export function getProfileDir(name: string): string {
  return join(homedir(), '.agent-browser', 'profiles', sanitizeProfileName(name));
}

async function loadChromium() {
  // Prefer patchright (community Chromium fork with CDP-detection patches
  // scrubbed at the binary level — Canvas/WebGL/navigator fingerprint patched
  // upstream of any JS-side stealth plugin). Used by anti-bot scraper community
  // as the 2026 baseline against PerimeterX / Akamai / Cloudflare.
  try {
    const pr = await import('patchright');
    return pr.chromium;
  } catch {
    // continue to next fallback
  }
  // Fallback: playwright-extra with stealth plugin (JS-side patching only)
  try {
    const pwExtra = await import('playwright-extra');
    const stealthMod = await import('puppeteer-extra-plugin-stealth');
    const chromium = pwExtra.chromium;
    chromium.use(stealthMod.default());
    return chromium;
  } catch {
    const pw = await import('playwright');
    return pw.chromium;
  }
}

export async function openProfile(
  name: string,
  opts: { url?: string; holdSeconds?: number } = {},
): Promise<{ profile: string; profileDir: string; url: string; holdSeconds: number }> {
  const dir = getProfileDir(name);
  await mkdir(dir, { recursive: true });
  const chromium = await loadChromium();
  const context = await chromium.launchPersistentContext(dir, {
    headless: false,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage'],
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
    timezoneId: 'America/New_York',
  });
  const page = await context.newPage();
  const url = opts.url ?? 'about:blank';
  await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
  const holdSeconds = opts.holdSeconds ?? 600;
  await page.waitForTimeout(holdSeconds * 1000);
  await context.close().catch(() => undefined);
  return { profile: name, profileDir: dir, url, holdSeconds };
}

export async function profileStatus(
  name: string,
  opts: { url?: string; indicators?: string[]; timeoutMs?: number; headless?: boolean } = {},
): Promise<{
  profile: string;
  profileDir: string;
  url: string;
  title: string;
  finalUrl: string;
  matchedIndicators: string[];
  authenticatedLikely: boolean;
}> {
  const dir = getProfileDir(name);
  await mkdir(dir, { recursive: true });
  const chromium = await loadChromium();
  // Default to headed because PerimeterX/Akamai treat headless Chromium as a
  // separate (new) session and re-fire challenges even when the persistent
  // profile already has the human-cookie. Override with --headless if needed.
  const context = await chromium.launchPersistentContext(dir, {
    headless: opts.headless ?? false,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage'],
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
    timezoneId: 'America/New_York',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(opts.timeoutMs ?? 15_000);
  const url = opts.url ?? 'https://example.com';
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1000);
    const title = await page.title();
    const body = await page.locator('body').innerText({ timeout: 3000 }).catch(() => '');
    const haystack = (title + '\n' + body).toLowerCase();
    const indicators = opts.indicators ?? [];
    const matchedIndicators = indicators.filter((indicator) => haystack.includes(indicator.toLowerCase()));
    const blocker = /javascript is not available|new to x\?|sign up|log in|create account/i.test(body);
    return {
      profile: name,
      profileDir: dir,
      url,
      title,
      finalUrl: page.url(),
      matchedIndicators,
      authenticatedLikely: matchedIndicators.length > 0 && !blocker,
    };
  } finally {
    await context.close().catch(() => undefined);
  }
}
