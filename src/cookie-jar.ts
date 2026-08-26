/**
 * Per-domain cookie jar (2026-06-10, roadmap #12).
 *
 * Headless fetches re-authenticate on every call; a persistent per-domain jar
 * lets recurring authenticated sources (e.g. Costco / Sam's order history for
 * the nutrition scrape) stay logged in across runs.
 *
 * SECURITY: opt-in only. A domain receives cookie persistence ONLY if it is on
 * the allowlist — set via env `AGENT_BROWSER_COOKIE_DOMAINS` (comma-separated)
 * or `~/.agent-browser/cookie-allowlist.json` (JSON array). Empty allowlist =
 * no cookies stored or sent, the safe default. Cookies live at
 * `~/.agent-browser/cookies/<domain>.json`, mode 0600.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

const DEFAULT_ROOT_DIR = join(homedir(), '.agent-browser');

interface StoredCookie {
  name: string;
  value: string;
  expires?: number; // epoch seconds
}

function sanitizeDomain(host: string): string {
  return host.toLowerCase().replace(/[^a-z0-9_.-]/g, '_');
}

function loadAllowlist(allowlistFile: string): Set<string> {
  const out = new Set<string>();
  const env = process.env['AGENT_BROWSER_COOKIE_DOMAINS'];
  if (env) for (const d of env.split(',')) { const t = d.trim().toLowerCase(); if (t) out.add(t); }
  try {
    if (existsSync(allowlistFile)) {
      const arr = JSON.parse(readFileSync(allowlistFile, 'utf-8'));
      if (Array.isArray(arr)) for (const d of arr) { const t = String(d).trim().toLowerCase(); if (t) out.add(t); }
    }
  } catch { /* ignore malformed allowlist */ }
  return out;
}

export class CookieJar {
  private allow: Set<string>;
  private readonly cookieDir: string;

  constructor(opts: { rootDir?: string } = {}) {
    const rootDir = opts.rootDir ?? DEFAULT_ROOT_DIR;
    this.cookieDir = join(rootDir, 'cookies');
    this.allow = loadAllowlist(join(rootDir, 'cookie-allowlist.json'));
  }

  /** A host is allowed if it equals or is a subdomain of any allowlist entry. */
  isAllowed(hostname: string): boolean {
    const host = hostname.toLowerCase();
    for (const d of this.allow) {
      if (host === d || host.endsWith(`.${d}`)) return true;
    }
    return false;
  }

  private path(host: string): string {
    return join(this.cookieDir, `${sanitizeDomain(host)}.json`);
  }

  private read(host: string): StoredCookie[] {
    try {
      const data = JSON.parse(readFileSync(this.path(host), 'utf-8')) as StoredCookie[];
      const now = Date.now() / 1000;
      return Array.isArray(data) ? data.filter((c) => !c.expires || c.expires > now) : [];
    } catch {
      return [];
    }
  }

  /** "k=v; k2=v2" for the host, or '' if not allowlisted / no cookies. */
  cookieHeader(hostname: string): string {
    if (!this.isAllowed(hostname)) return '';
    return this.read(hostname).map((c) => `${c.name}=${c.value}`).join('; ');
  }

  /** Parse Set-Cookie response headers and persist (allowlisted hosts only). */
  capture(hostname: string, setCookieHeaders: string[]): void {
    if (!this.isAllowed(hostname) || !setCookieHeaders.length) return;
    const existing = new Map(this.read(hostname).map((c) => [c.name, c]));
    for (const raw of setCookieHeaders) {
      const parts = raw.split(';');
      const [nv, ...attrs] = parts;
      const eq = nv.indexOf('=');
      if (eq < 0) continue;
      const name = nv.slice(0, eq).trim();
      const value = nv.slice(eq + 1).trim();
      if (!name) continue;
      let expires: number | undefined;
      for (const attr of attrs) {
        const [k, v] = attr.split('=').map((s) => s.trim());
        const key = k.toLowerCase();
        if (key === 'max-age') { const s = parseInt(v, 10); if (!isNaN(s)) expires = Math.floor(Date.now() / 1000) + s; }
        else if (key === 'expires' && expires === undefined) { const t = Date.parse(v); if (!isNaN(t)) expires = Math.floor(t / 1000); }
      }
      // A Set-Cookie with an immediate/past expiry is a delete.
      if (expires !== undefined && expires <= Date.now() / 1000) existing.delete(name);
      else existing.set(name, { name, value, expires });
    }
    try {
      if (!existsSync(this.cookieDir)) mkdirSync(this.cookieDir, { recursive: true, mode: 0o700 });
      writeFileSync(this.path(hostname), JSON.stringify([...existing.values()], null, 2), { encoding: 'utf-8', mode: 0o600 });
    } catch { /* non-fatal */ }
  }

  clear(hostname: string): void {
    try { if (existsSync(this.path(hostname))) unlinkSync(this.path(hostname)); } catch { /* ignore */ }
  }

  allowlist(): string[] {
    return [...this.allow];
  }
}

// Shared instance — re-reads allowlist per process start.
export const cookieJar = new CookieJar();
