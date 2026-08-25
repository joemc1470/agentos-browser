/**
 * adapters/index.ts — Adapter loader
 *
 * Discovers and loads SiteAdapters from:
 *   1. Built-in adapters bundled with the package
 *   2. A user-specified directory of custom adapters
 *
 * Each adapter file must have a default export of type SiteAdapter.
 */

import { readdir } from 'fs/promises';
import { join, resolve, extname } from 'path';
import { pathToFileURL } from 'url';
import type { SiteAdapter } from './types.js';
import hackernewsAdapter from './hackernews.js';
import redditAdapter from './reddit.js';

// ── Built-in adapters ────────────────────────────────────────────────────────

/** All adapters shipped with agent-browser */
const BUILT_IN_ADAPTERS: SiteAdapter[] = [hackernewsAdapter, redditAdapter];

// ── Adapter registry ─────────────────────────────────────────────────────────

export class AdapterRegistry {
  private adapters = new Map<string, SiteAdapter>();

  constructor() {
    // Always register built-ins
    for (const adapter of BUILT_IN_ADAPTERS) {
      this.register(adapter);
    }
  }

  /** Register a single adapter */
  register(adapter: SiteAdapter): void {
    this.adapters.set(adapter.name, adapter);
  }

  /** Get an adapter by name */
  get(name: string): SiteAdapter | undefined {
    return this.adapters.get(name);
  }

  /** List all registered adapter names */
  list(): string[] {
    return Array.from(this.adapters.keys());
  }

  /** Get all adapters */
  all(): SiteAdapter[] {
    return Array.from(this.adapters.values());
  }

  /**
   * Load all adapters from a directory.
   * Files must export a default SiteAdapter object.
   * Supports .js, .ts, and .mjs files.
   */
  async loadDirectory(dir: string): Promise<{
    loaded: string[];
    errors: Array<{ file: string; error: string }>;
  }> {
    const loaded: string[] = [];
    const errors: Array<{ file: string; error: string }> = [];

    let files: string[];
    try {
      files = await readdir(dir);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Cannot read adapter directory "${dir}": ${msg}`);
    }

    const adapterFiles = files.filter(
      (f) =>
        ['.js', '.ts', '.mjs'].includes(extname(f)) &&
        f !== 'index.js' &&
        f !== 'index.ts' &&
        f !== 'types.js' &&
        f !== 'types.ts'
    );

    for (const file of adapterFiles) {
      const filePath = resolve(join(dir, file));
      try {
        const fileUrl = pathToFileURL(filePath).href;
        const mod = await import(fileUrl);
        const adapter: SiteAdapter = mod.default ?? mod;

        if (!isValidAdapter(adapter)) {
          errors.push({
            file,
            error:
              'Default export is not a valid SiteAdapter (missing name, baseUrl, or endpoints)',
          });
          continue;
        }

        this.register(adapter);
        loaded.push(adapter.name);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push({ file, error: msg });
      }
    }

    return { loaded, errors };
  }
}

// ── Validation ───────────────────────────────────────────────────────────────

function isValidAdapter(obj: unknown): obj is SiteAdapter {
  if (typeof obj !== 'object' || obj === null) return false;
  const a = obj as Record<string, unknown>;
  return (
    typeof a['name'] === 'string' &&
    typeof a['baseUrl'] === 'string' &&
    typeof a['endpoints'] === 'object' &&
    a['endpoints'] !== null
  );
}

export type {
  SiteAdapter,
  Endpoint,
  ExtractRule,
  FieldExtractor,
  LoginFlow,
  LoginStep,
  APIResponse,
} from './types.js';

export { hackernewsAdapter, redditAdapter };
