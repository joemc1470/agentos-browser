/**
 * fetcher.ts: what's testable WITHOUT launching a real browser.
 *
 * isKnownSPA, benefitsFromAuth, looksLikeSpA, looksLikeGarbage,
 * extractTitleFromHtml, and randomUA were module-private; all are exported
 * as test seams (no behavior change) so the tier-decision predicates can be
 * pinned directly. fetchPage() itself is exercised only through the
 * options.noPlaywright:true path, which never touches playwright — its
 * fetchSimple() implementation calls the global fetch(), which is stubbed
 * here, so this suite makes no real network calls.
 *
 * GAP (reported, not faked): the SPA-escalation branch inside fetchPage()
 * (fetchSimple -> looksLikeSpA/looksLikeGarbage -> fetchWithPlaywright) is
 * NOT exercised end-to-end here, because exercising it would either launch
 * a real playwright browser or require deep-mocking the dynamic
 * `import('playwright-extra')` / `import('playwright')` module internals —
 * exactly the kind of mock this suite was told to avoid. The predicates
 * that DRIVE that decision (looksLikeSpA, looksLikeGarbage) are fully
 * covered directly below instead. Same for fetchWithChromeCDP / profile
 * paths (options.useChrome / options.profile) and x.com/twitter timeline
 * extraction (extractXTimelineHtml) — all require a live Page object.
 * "fxtwitter" does not appear anywhere in this repo (grepped); the
 * MCP-level description referencing it lives in a different layer
 * (agentos-browser-mcp), not agent-browser itself.
 */
import { afterEach, expect, test } from "bun:test";
import {
  benefitsFromAuth,
  extractTitleFromHtml,
  fetchPage,
  isKnownSPA,
  looksLikeGarbage,
  looksLikeSpA,
  randomUA,
} from "./fetcher.ts";

// ── isKnownSPA (forces Playwright, skips the cheap fetch tier) ─────────────

test("isKnownSPA: matches known SPA domains and their subdomains", () => {
  expect(isKnownSPA("https://www.reddit.com/r/test")).toBe(true);
  expect(isKnownSPA("https://old.reddit.com/r/test")).toBe(true);
  expect(isKnownSPA("https://x.com/someone/status/123")).toBe(true);
});

test("isKnownSPA: false for unrelated or malformed URLs", () => {
  expect(isKnownSPA("https://example.com/page")).toBe(false);
  expect(isKnownSPA("not a url at all")).toBe(false);
});

// ── benefitsFromAuth (Chrome-CDP auto-detect tier) ──────────────────────────

test("benefitsFromAuth: matches domains known to need an authenticated session", () => {
  expect(benefitsFromAuth("https://github.com/foo/bar")).toBe(true);
  expect(benefitsFromAuth("https://gist.github.com/someone")).toBe(true); // subdomain match
});

test("benefitsFromAuth: false for unrelated or malformed URLs", () => {
  expect(benefitsFromAuth("https://example.com")).toBe(false);
  expect(benefitsFromAuth("not a url")).toBe(false);
});

// ── looksLikeSpA / looksLikeGarbage (auto-escalation signal detectors) ─────

test("looksLikeSpA: true when known JS-framework signatures are present", () => {
  expect(looksLikeSpA('<html><script>window.__NEXT_DATA__={}</script></html>')).toBe(true);
  expect(looksLikeSpA('<div data-reactroot=""></div>')).toBe(true);
});

test("looksLikeSpA: false for plain server-rendered HTML", () => {
  expect(looksLikeSpA("<html><body><p>Hello world, a normal page.</p></body></html>")).toBe(false);
});

test("looksLikeGarbage: true when the page is mostly CSS class soup with a huge tag-to-text ratio", () => {
  const junkClass = "x".repeat(150);
  const garbage = `<div class="${junkClass}">` + ".foo{color:red}".repeat(5) + "</div>".repeat(3000);
  expect(garbage.length).toBeGreaterThan(10_000);
  expect(looksLikeGarbage(garbage)).toBe(true);
});

test("looksLikeGarbage: false for a normal text-heavy page", () => {
  const normal = "<html><body>" + "<p>This is a perfectly normal paragraph of readable text content.</p>".repeat(50) + "</body></html>";
  expect(looksLikeGarbage(normal)).toBe(false);
});

test("looksLikeGarbage: true when there's a heavy dump of Tailwind-style utility classes", () => {
  // The detector's regex requires 3+ *consecutive, unseparated* utility-class
  // tokens to count as one "dump" run (word boundaries/spaces break a run
  // into a fresh match) — 21+ such runs cross its threshold.
  const tailwindDump = Array(25).fill("flexgridtext-bgp-").join(" ");
  expect(looksLikeGarbage(tailwindDump)).toBe(true);
});

test("looksLikeGarbage: false when utility-class-like words are spaced out normally (not a dump)", () => {
  const normalClasses = '<div class="flex items-center gap-2">'.repeat(10) + "<p>Real readable sentence content goes here.</p>".repeat(10);
  expect(looksLikeGarbage(normalClasses)).toBe(false);
});

// ── extractTitleFromHtml ─────────────────────────────────────────────────────

test("extractTitleFromHtml: extracts and trims the <title> tag contents", () => {
  expect(extractTitleFromHtml("<html><head><title> My Page Title </title></head></html>")).toBe("My Page Title");
});

test("extractTitleFromHtml: returns '' when there is no <title> tag", () => {
  expect(extractTitleFromHtml("<html><head></head><body>no title here</body></html>")).toBe("");
});

// ── randomUA (header/user-agent construction) ───────────────────────────────

test("randomUA: always returns a plausible browser User-Agent string", () => {
  for (let i = 0; i < 20; i++) {
    expect(randomUA()).toMatch(/^Mozilla\/5\.0 /);
  }
});

test("randomUA: rotates across a pool of more than one value", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) seen.add(randomUA());
  expect(seen.size).toBeGreaterThan(1);
});

// ── fetchPage: noPlaywright path only (never touches playwright), stubbed fetch ─

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("fetchPage({noPlaywright:true}): returns the fetched page without any escalation", async () => {
  globalThis.fetch = (async () =>
    new Response("<html><head><title>Stub Page</title></head><body>hi</body></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    })) as typeof fetch;

  const result = await fetchPage("http://fake-test-host.invalid/page", { noPlaywright: true });

  expect(result.status).toBe(200);
  expect(result.title).toBe("Stub Page");
  expect(result.fetchMethod).toBe("fetch");
  expect(result.via).toBe("fetch");
  expect(result.escalationReason).toBe(null);
});

test("fetchPage({noPlaywright:true}): a 4xx response is returned immediately, not retried", async () => {
  let callCount = 0;
  globalThis.fetch = (async () => {
    callCount++;
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const result = await fetchPage("http://fake-test-host.invalid/missing", { noPlaywright: true, maxRetries: 2 });

  expect(result.status).toBe(404);
  expect(callCount).toBe(1);
});

test("fetchPage({noPlaywright:true}): a 5xx response is retried and a subsequent success is returned", async () => {
  let callCount = 0;
  globalThis.fetch = (async () => {
    callCount++;
    if (callCount === 1) return new Response("server error", { status: 500 });
    return new Response("<html><head><title>Recovered</title></head><body>ok</body></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  }) as typeof fetch;

  const result = await fetchPage("http://fake-test-host.invalid/flaky", { noPlaywright: true, maxRetries: 2 });

  expect(callCount).toBe(2);
  expect(result.status).toBe(200);
  expect(result.title).toBe("Recovered");
}, 10_000); // one retry backoff (~500-800ms) — comfortably under bun's default 5000ms, but explicit for clarity
