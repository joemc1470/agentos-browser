import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, unlinkSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import type { CachedResult, ExtractedContent } from './types.js';

const CACHE_DIR = join(homedir(), '.agent-browser', 'cache');
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 hour
const MAX_CACHE_BYTES = 100 * 1024 * 1024; // 100 MB

function ensureCacheDir(): void {
  if (!existsSync(CACHE_DIR)) {
    mkdirSync(CACHE_DIR, { recursive: true });
  }
}

function urlHash(url: string): string {
  return createHash('sha256').update(url).digest('hex').slice(0, 32);
}

function cacheFilePath(url: string): string {
  return join(CACHE_DIR, `${urlHash(url)}.json`);
}

function getCacheSize(): number {
  if (!existsSync(CACHE_DIR)) return 0;
  let total = 0;
  for (const f of readdirSync(CACHE_DIR)) {
    try {
      total += statSync(join(CACHE_DIR, f)).size;
    } catch {
      // ignore
    }
  }
  return total;
}

/**
 * LRU eviction: remove oldest files until we're under the size limit.
 */
function evictIfNeeded(): void {
  if (getCacheSize() < MAX_CACHE_BYTES) return;

  const files = readdirSync(CACHE_DIR)
    .map((f) => {
      const p = join(CACHE_DIR, f);
      return { path: p, mtime: statSync(p).mtimeMs, size: statSync(p).size };
    })
    .sort((a, b) => a.mtime - b.mtime); // oldest first

  let freed = 0;
  const excess = getCacheSize() - MAX_CACHE_BYTES * 0.8; // evict down to 80%
  for (const file of files) {
    if (freed >= excess) break;
    try {
      unlinkSync(file.path);
      freed += file.size;
    } catch {
      // ignore
    }
  }
}

export class ContentCache {
  get(url: string, maxAgeMs: number = DEFAULT_TTL_MS): CachedResult | null {
    const path = cacheFilePath(url);
    if (!existsSync(path)) return null;

    try {
      const raw = readFileSync(path, 'utf-8');
      const cached: CachedResult = JSON.parse(raw);
      const age = Date.now() - cached.cachedAt;

      if (age > maxAgeMs) {
        unlinkSync(path);
        return null;
      }

      return cached;
    } catch {
      return null;
    }
  }

  set(url: string, content: ExtractedContent): void {
    ensureCacheDir();
    evictIfNeeded();

    const cached: CachedResult = {
      url,
      content,
      cachedAt: Date.now(),
    };

    try {
      writeFileSync(cacheFilePath(url), JSON.stringify(cached), 'utf-8');
    } catch {
      // Cache write failure is non-fatal
    }
  }

  clear(): void {
    if (!existsSync(CACHE_DIR)) return;
    let count = 0;
    for (const f of readdirSync(CACHE_DIR)) {
      try {
        unlinkSync(join(CACHE_DIR, f));
        count++;
      } catch {
        // ignore
      }
    }
    console.error(`Cleared ${count} cached entries from ${CACHE_DIR}`);
  }

  stats(): { entries: number; sizeMb: number } {
    if (!existsSync(CACHE_DIR)) return { entries: 0, sizeMb: 0 };
    const entries = readdirSync(CACHE_DIR).length;
    const sizeMb = getCacheSize() / (1024 * 1024);
    return { entries, sizeMb: Math.round(sizeMb * 100) / 100 };
  }
}
