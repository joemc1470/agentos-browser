import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import type { Cookie } from './types.js';

const DEFAULT_SESSION_DIR = join(homedir(), '.agent-browser', 'sessions');

function ensureSessionDir(sessionDir: string): void {
  if (!existsSync(sessionDir)) {
    mkdirSync(sessionDir, { recursive: true });
  }
}

function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_.-]/g, '_');
}

function sessionFilePath(sessionDir: string, name: string): string {
  return join(sessionDir, `${sanitizeName(name)}.json`);
}

interface SessionData {
  name: string;
  cookies: Cookie[];
  updatedAt: number;
}

export class SessionManager {
  private readonly sessionDir: string;

  constructor(opts: { rootDir?: string } = {}) {
    this.sessionDir = opts.rootDir ? join(opts.rootDir, 'sessions') : DEFAULT_SESSION_DIR;
  }

  getCookies(name: string): Cookie[] {
    const path = sessionFilePath(this.sessionDir, name);
    if (!existsSync(path)) return [];

    try {
      const data: SessionData = JSON.parse(readFileSync(path, 'utf-8'));

      // Filter out expired cookies
      const now = Date.now() / 1000;
      return data.cookies.filter((c) => !c.expires || c.expires > now);
    } catch {
      return [];
    }
  }

  setCookies(name: string, cookies: Cookie[]): void {
    ensureSessionDir(this.sessionDir);

    const data: SessionData = {
      name,
      cookies,
      updatedAt: Date.now(),
    };

    try {
      writeFileSync(sessionFilePath(this.sessionDir, name), JSON.stringify(data, null, 2), 'utf-8');
    } catch {
      // Non-fatal
    }
  }

  clearSession(name: string): void {
    const path = sessionFilePath(this.sessionDir, name);
    if (existsSync(path)) {
      unlinkSync(path);
    }
  }

  /**
   * Returns cookies in the format Playwright's context.addCookies() expects.
   */
  toPlaywrightCookies(name: string): Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: 'Strict' | 'Lax' | 'None';
  }> {
    return this.getCookies(name);
  }
}
