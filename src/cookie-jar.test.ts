/**
 * CookieJar allowlist semantics (per-domain cookie persistence, roadmap #12).
 *
 * COOKIE_DIR and ALLOWLIST_FILE are computed from os.homedir() at module
 * top-level import time, so this suite redirects HOME to a fresh mkdtempSync
 * tmpdir *before* the first import of cookie-jar.ts (dynamic import inside
 * beforeAll, mirroring agentos-browser-mcp/src/browser.test.ts's pattern).
 * This guarantees the suite never touches Joe's real ~/.agent-browser/ —
 * critical since a real cookie-allowlist.json / cookie jar likely exists on
 * his machine (comments in cookie-jar.ts reference live Costco/Sam's Club
 * scrapes).
 */
import { afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let CookieJar: typeof import("./cookie-jar.ts").CookieJar;
let testRoot: string;

beforeAll(async () => {
  testRoot = mkdtempSync(join(tmpdir(), "agent-browser-cookiejar-test-"));
  ({ CookieJar } = await import("./cookie-jar.ts"));
});

afterEach(() => {
  delete process.env.AGENT_BROWSER_COOKIE_DOMAINS;
});

function jar(): InstanceType<typeof CookieJar> {
  return new CookieJar({ rootDir: testRoot });
}

test("empty allowlist denies every host (safe default)", () => {
  const cookies = jar();
  expect(cookies.allowlist()).toEqual([]);
  expect(cookies.isAllowed("example.com")).toBe(false);
  expect(cookies.isAllowed("anything.at.all")).toBe(false);
});

test("empty allowlist: capture() is a no-op and cookieHeader() stays empty", () => {
  const cookies = jar();
  cookies.capture("example.com", ["sid=abc123; Path=/"]);
  expect(cookies.cookieHeader("example.com")).toBe("");
});

test("allowlisted host (via AGENT_BROWSER_COOKIE_DOMAINS) is allowed; others are not", () => {
  process.env.AGENT_BROWSER_COOKIE_DOMAINS = "allowed.example.com";
  const cookies = jar();
  expect(cookies.isAllowed("allowed.example.com")).toBe(true);
  expect(cookies.isAllowed("not-allowed.com")).toBe(false);
});

test("allowlist matches subdomains of an allowlisted host", () => {
  process.env.AGENT_BROWSER_COOKIE_DOMAINS = "allowed.example.com";
  const cookies = jar();
  expect(cookies.isAllowed("checkout.allowed.example.com")).toBe(true);
  // must not match a host that merely *ends with* the same suffix without a dot boundary
  expect(cookies.isAllowed("notallowed.example.com")).toBe(false);
});

// Each capture()-performing test below uses its own subdomain of
// allowed.example.com (still allowlisted via subdomain matching) so the
// on-disk per-host cookie file is never shared/mutated across tests.

test("capture() persists cookies for an allowlisted host, reflected via cookieHeader()", () => {
  process.env.AGENT_BROWSER_COOKIE_DOMAINS = "allowed.example.com";
  const cookies = jar();
  cookies.capture("persist.allowed.example.com", ["sid=xyz789; Path=/; Max-Age=3600", "theme=dark; Path=/"]);
  const header = cookies.cookieHeader("persist.allowed.example.com");
  expect(header).toContain("sid=xyz789");
  expect(header).toContain("theme=dark");
});

test("roundtrip: a fresh CookieJar instance reloads persisted cookies from disk", () => {
  process.env.AGENT_BROWSER_COOKIE_DOMAINS = "allowed.example.com";
  const writer = jar();
  writer.capture("roundtrip.allowed.example.com", ["session=roundtrip-value; Path=/"]);

  const reader = jar();
  expect(reader.cookieHeader("roundtrip.allowed.example.com")).toBe("session=roundtrip-value");
});

test("a Set-Cookie with an immediate/past expiry (Max-Age=0) deletes the cookie", () => {
  process.env.AGENT_BROWSER_COOKIE_DOMAINS = "allowed.example.com";
  const cookies = jar();
  cookies.capture("expiry.allowed.example.com", ["logout_probe=v1; Path=/"]);
  expect(cookies.cookieHeader("expiry.allowed.example.com")).toContain("logout_probe=v1");

  cookies.capture("expiry.allowed.example.com", ["logout_probe=v1; Path=/; Max-Age=0"]);
  expect(cookies.cookieHeader("expiry.allowed.example.com")).not.toContain("logout_probe");
});

test("clear() removes all stored cookies for a host", () => {
  process.env.AGENT_BROWSER_COOKIE_DOMAINS = "allowed.example.com";
  const cookies = jar();
  cookies.capture("clear.allowed.example.com", ["a=1; Path=/"]);
  expect(cookies.cookieHeader("clear.allowed.example.com")).toBe("a=1");

  cookies.clear("clear.allowed.example.com");
  expect(cookies.cookieHeader("clear.allowed.example.com")).toBe("");
});
