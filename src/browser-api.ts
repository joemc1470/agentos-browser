/**
 * browser-api.ts — BrowserAPI: execute Site Adapters against live websites.
 *
 * Lets agents call websites like APIs:
 *   - Navigate to structured endpoints
 *   - Extract clean JSON from DOM elements
 *   - Fill forms and submit actions
 *   - Persist sessions via browser profiles (cookies, localStorage)
 *   - Fallback to LLM-powered extraction for sites without adapters
 */

import { join } from 'path';
import { homedir } from 'os';
import { mkdir } from 'fs/promises';
import { AdapterRegistry } from './adapters/index.js';
import { smartTruncate } from './budgeter.js';
import type { SiteAdapter, Endpoint, ExtractRule, LoginStep, APIResponse } from './adapters/types.js';

// ── Types ────────────────────────────────────────────────────────────────────

interface BrowserAPIOptions {
  headless?: boolean;
  profileDir?: string;
  adaptersDir?: string;
  timeout?: number;
}

interface SiteContext {
  context: import('playwright').BrowserContext;
  profileDir: string;
}

// ── BrowserAPI ───────────────────────────────────────────────────────────────

export class BrowserAPI {
  private registry: AdapterRegistry;
  private profileRootDir: string;
  private headless: boolean;
  private timeout: number;
  private contexts = new Map<string, SiteContext>();
  private _anonymousContext?: import('playwright').BrowserContext;

  constructor(options: BrowserAPIOptions = {}) {
    this.registry = new AdapterRegistry();
    this.profileRootDir =
      options.profileDir ?? join(homedir(), '.agent-browser', 'profiles');
    this.headless = options.headless ?? true;
    this.timeout = options.timeout ?? 15_000;
  }

  /**
   * Load adapters from a directory (in addition to built-ins).
   * Returns a summary of what was loaded.
   */
  async loadAdapters(dir: string) {
    return this.registry.loadDirectory(dir);
  }

  /** List all available adapter names. */
  listAdapters(): string[] {
    return this.registry.list();
  }

  /** Get all adapters with their endpoint names. */
  getAdaptersInfo(): Array<{ name: string; baseUrl: string; endpoints: string[] }> {
    return this.registry.all().map((a) => ({
      name: a.name,
      baseUrl: a.baseUrl,
      endpoints: Object.keys(a.endpoints),
    }));
  }

  /**
   * Call a named endpoint on a site adapter.
   */
  async call(
    site: string,
    endpointName: string,
    params: Record<string, string> = {}
  ): Promise<APIResponse> {
    const start = Date.now();
    const adapter = this.registry.get(site);
    if (!adapter) {
      return {
        ok: false,
        data: null,
        source: 'adapter',
        timing: Date.now() - start,
        url: '',
        error: `No adapter found for site "${site}". Available: ${this.registry.list().join(', ')}`,
      };
    }

    const endpoint = adapter.endpoints[endpointName];
    if (!endpoint) {
      const available = Object.keys(adapter.endpoints).join(', ');
      return {
        ok: false,
        data: null,
        source: 'adapter',
        timing: Date.now() - start,
        url: '',
        error: `Endpoint "${endpointName}" not found in adapter "${site}". Available: ${available}`,
      };
    }

    // Build the full URL, substituting :param placeholders
    const url = buildUrl(adapter.baseUrl, endpoint.navigate, params);

    let page: import('playwright').Page | undefined;
    try {
      const ctx = await this.getContext(site);
      page = await ctx.context.newPage();
      page.setDefaultTimeout(this.timeout);
      page.setDefaultNavigationTimeout(this.timeout);

      // Navigate
      await page.goto(url, { waitUntil: 'domcontentloaded' });

      // Wait for content selector
      if (endpoint.waitFor) {
        await page.waitForSelector(endpoint.waitFor, { timeout: this.timeout });
      }

      let data: unknown = null;

      if (endpoint.method === 'read' && endpoint.extract) {
        data = await extractFromPage(page, endpoint.extract, adapter.baseUrl);
      } else if (
        (endpoint.method === 'write' || endpoint.method === 'action') &&
        endpoint.fill
      ) {
        await fillForm(page, endpoint.fill, params);
        if (endpoint.submit) {
          await page.click(endpoint.submit);
          await page
            .waitForLoadState('networkidle', { timeout: this.timeout })
            .catch(() => {
              // Some actions don't trigger navigation — that's fine
            });
        }
        data = { submitted: true };
      }

      return {
        ok: true,
        data,
        source: 'adapter',
        timing: Date.now() - start,
        url: page.url(),
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        data: null,
        source: 'adapter',
        timing: Date.now() - start,
        url: url,
        error,
      };
    } finally {
      if (page) {
        await page.close().catch(() => undefined);
      }
    }
  }

  /**
   * LLM-powered extraction fallback — navigate to any URL and extract
   * structured data using a natural language query.
   */
  async extract(
    url: string,
    query: string,
    schema?: unknown
  ): Promise<APIResponse> {
    const start = Date.now();
    let page: import('playwright').Page | undefined;
    try {
      const ctx = await this.getAnonymousContext();
      page = await ctx.newPage();
      page.setDefaultTimeout(this.timeout);
      page.setDefaultNavigationTimeout(this.timeout);
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(800);

      const html = await page.content();
      const finalUrl = page.url();

      const { extractContent } = await import('./extractor.js');
      const extracted = await extractContent(html, { url: finalUrl, query });

      const data = await tryLLMExtraction(extracted.markdown, query, schema);

      return {
        ok: true,
        data,
        source: 'llm-extraction',
        timing: Date.now() - start,
        url: finalUrl,
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        data: null,
        source: 'llm-extraction',
        timing: Date.now() - start,
        url,
        error,
      };
    } finally {
      if (page) {
        await page.close().catch(() => undefined);
      }
    }
  }

  /**
   * Execute the login flow for a site adapter.
   */
  async login(
    site: string,
    credentials: Record<string, string> = {}
  ): Promise<boolean> {
    const adapter = this.registry.get(site);
    if (!adapter) throw new Error(`No adapter found for site "${site}"`);
    if (!adapter.loginFlow) return true;

    const { loginFlow } = adapter;
    const ctx = await this.getContext(site);
    const page = await ctx.context.newPage();

    try {
      page.setDefaultTimeout(this.timeout);
      await page.goto(loginFlow.url, { waitUntil: 'domcontentloaded' });

      for (const step of loginFlow.steps) {
        await executeLoginStep(page, step, credentials);
      }

      if (loginFlow.successIndicator) {
        try {
          await page.waitForSelector(loginFlow.successIndicator, {
            timeout: 5_000,
          });
          return true;
        } catch {
          return false;
        }
      }
      return true;
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  /**
   * Check whether a stored session is still authenticated for a site.
   */
  async isAuthenticated(site: string): Promise<boolean> {
    const adapter = this.registry.get(site);
    if (!adapter) return false;
    if (!adapter.loginFlow?.successIndicator) return false;

    const ctx = await this.getContext(site);
    const page = await ctx.context.newPage();
    try {
      await page.goto(adapter.baseUrl, { waitUntil: 'domcontentloaded' });
      const found = await page.$(adapter.loginFlow.successIndicator);
      return found !== null;
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  /**
   * Close all browser contexts and release resources.
   */
  async close(): Promise<void> {
    const closers = Array.from(this.contexts.values()).map((c) =>
      c.context.close().catch(() => undefined)
    );
    if (this._anonymousContext) {
      closers.push(this._anonymousContext.close().catch(() => undefined));
    }
    await Promise.all(closers);
    this.contexts.clear();
    this._anonymousContext = undefined;
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  private async getContext(site: string): Promise<SiteContext> {
    const existing = this.contexts.get(site);
    if (existing) return existing;

    const profileDir = join(this.profileRootDir, site);
    await mkdir(profileDir, { recursive: true });

    const chromium = await loadPlaywright();
    const context = await chromium.launchPersistentContext(profileDir, {
      headless: this.headless,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        '--disable-dev-shm-usage',
      ],
      viewport: { width: 1920, height: 1080 },
      locale: 'en-US',
      timezoneId: 'America/New_York',
    });

    const siteCtx: SiteContext = { context, profileDir };
    this.contexts.set(site, siteCtx);
    return siteCtx;
  }

  private async getAnonymousContext(): Promise<import('playwright').BrowserContext> {
    if (this._anonymousContext) return this._anonymousContext;

    const chromium = await loadPlaywright();
    const browser = await chromium.launch({
      headless: this.headless,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    this._anonymousContext = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      locale: 'en-US',
    });
    return this._anonymousContext;
  }
}

// ── Playwright loader ────────────────────────────────────────────────────────

async function loadPlaywright() {
  try {
    const pwExtra = await import('playwright-extra');
    const stealthMod = await import('puppeteer-extra-plugin-stealth');
    const stealth = (stealthMod as any).default();
    const { chromium } = pwExtra;
    (chromium as any).use(stealth);
    return chromium;
  } catch {
    const pw = await import('playwright');
    return pw.chromium;
  }
}

// ── URL builder ──────────────────────────────────────────────────────────────

function buildUrl(
  baseUrl: string,
  navigate: string,
  params: Record<string, string>
): string {
  if (navigate.startsWith('http://') || navigate.startsWith('https://')) {
    return substituteParams(navigate, params);
  }
  const base = baseUrl.replace(/\/$/, '');
  const path = navigate.startsWith('/') ? navigate : `/${navigate}`;
  return substituteParams(`${base}${path}`, params);
}

function substituteParams(
  url: string,
  params: Record<string, string>
): string {
  return url.replace(/:([a-zA-Z_][a-zA-Z0-9_]*)/g, (_, key) => {
    return params[key] !== undefined ? encodeURIComponent(params[key]) : `:${key}`;
  });
}

// ── DOM extraction ───────────────────────────────────────────────────────────

async function extractFromPage(
  page: import('playwright').Page,
  rule: ExtractRule,
  baseUrl: string
): Promise<unknown[]> {
  const ruleJson = JSON.stringify(rule);
  const results = await page.evaluate(
    ({ ruleJson, baseUrl }: { ruleJson: string; baseUrl: string }) => {
      const rule = JSON.parse(ruleJson);
      const rows = Array.from(document.querySelectorAll(rule.selector));

      return rows.map((row: Element) => {
        const item: Record<string, unknown> = {};

        for (const [fieldName, spec] of Object.entries(rule.fields)) {
          const { selector, attribute, transform } =
            typeof spec === 'string'
              ? { selector: spec, attribute: undefined, transform: undefined }
              : {
                  selector: (spec as any).selector,
                  attribute: (spec as any).attribute,
                  transform: (spec as any).transform,
                };

          let el: Element | null;
          if (selector.startsWith('+')) {
            const sibling = row.nextElementSibling;
            el = sibling
              ? sibling.querySelector(
                  selector
                    .replace(/^\+\s*/, '')
                    .split(' ')
                    .slice(1)
                    .join(' ') || '*'
                )
              : null;
            if (!el && sibling) {
              const parts = selector.slice(1).trim().split(/\s+/);
              const subselector = parts.slice(1).join(' ');
              el = subselector ? sibling.querySelector(subselector) : sibling;
            }
          } else {
            el = row.querySelector(selector);
          }

          if (!el) {
            item[fieldName] = null;
            continue;
          }

          let raw: string;
          if (!attribute || attribute === 'textContent') {
            raw = el.textContent?.trim() ?? '';
          } else if (attribute === 'href') {
            const href = (el as HTMLAnchorElement).getAttribute('href') ?? '';
            try {
              raw = href.startsWith('http') ? href : new URL(href, baseUrl).href;
            } catch {
              raw = href;
            }
          } else {
            raw = el.getAttribute(attribute) ?? '';
          }

          if (transform === 'number') {
            const n = parseFloat(raw.replace(/[^0-9.-]/g, ''));
            item[fieldName] = isNaN(n) ? null : n;
          } else if (transform === 'date') {
            const d = new Date(raw);
            item[fieldName] = isNaN(d.getTime()) ? raw : d.toISOString();
          } else if (transform === 'currency') {
            const n = parseFloat(raw.replace(/[^0-9.-]/g, ''));
            item[fieldName] = isNaN(n) ? null : n;
          } else if (transform === 'trim') {
            item[fieldName] = raw.trim();
          } else {
            item[fieldName] = raw;
          }
        }
        return item;
      });
    },
    { ruleJson, baseUrl }
  );

  return results;
}

// ── Form filling ─────────────────────────────────────────────────────────────

async function fillForm(
  page: import('playwright').Page,
  fill: Record<string, string>,
  params: Record<string, string>
): Promise<void> {
  for (const [fieldName, selector] of Object.entries(fill)) {
    const value = params[fieldName];
    if (value === undefined) continue;
    try {
      await page.fill(selector, value);
    } catch {
      // Field might not exist for this request — skip
    }
  }
}

// ── Login step executor ──────────────────────────────────────────────────────

async function executeLoginStep(
  page: import('playwright').Page,
  step: LoginStep,
  credentials: Record<string, string>
): Promise<void> {
  if (step.fill) {
    for (const [selector, rawValue] of Object.entries(step.fill)) {
      const value = resolveValue(rawValue, credentials);
      await page.fill(selector, value);
    }
  }
  if (step.click) {
    await page.click(step.click);
  }
  if (step.waitFor) {
    await page.waitForSelector(step.waitFor);
  }
  if (step.delay && step.delay > 0) {
    await page.waitForTimeout(step.delay);
  }
}

function resolveValue(raw: string, credentials: Record<string, string>): string {
  return raw.replace(/\{\{env\.([^}]+)\}\}/g, (_match, varName) => {
    return credentials[varName] ?? process.env[varName] ?? '';
  });
}

// ── LLM extraction ───────────────────────────────────────────────────────────

/**
 * Minimal JSON-Schema validator for the subset browse_extract callers use
 * (type, properties, required, items). Returns a list of human-readable
 * errors — empty means valid. Deliberately dependency-free (Joe's npm
 * supply-chain guard); not a full Draft-2020 implementation.
 */
// Exported (test seam only, 2026-08-25): no behavior change — lets the test
// suite exercise schema validation and the LLM-extraction fallback/retry
// logic directly via a stubbed globalThis.fetch, without needing a real
// browser page (BrowserAPI.extract() requires playwright).
export function validateAgainstSchema(value: unknown, schema: any, path = '$'): string[] {
  if (!schema || typeof schema !== 'object') return [];
  const errors: string[] = [];
  const t = schema.type;
  const typeOf = (v: unknown) =>
    Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
  if (t) {
    const actual = typeOf(value);
    const ok = t === 'integer' ? actual === 'number' : actual === t;
    if (!ok) {
      errors.push(`${path}: expected ${t}, got ${actual}`);
      return errors; // type wrong → don't cascade into properties
    }
  }
  if ((t === 'object' || schema.properties) && value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const req of schema.required ?? []) {
      if (!(req in obj)) errors.push(`${path}: missing required "${req}"`);
    }
    for (const [key, propSchema] of Object.entries(schema.properties ?? {})) {
      if (key in obj) errors.push(...validateAgainstSchema(obj[key], propSchema, `${path}.${key}`));
    }
  }
  if ((t === 'array' || schema.items) && Array.isArray(value) && schema.items) {
    value.forEach((item, i) => errors.push(...validateAgainstSchema(item, schema.items, `${path}[${i}]`)));
  }
  return errors;
}

async function callExtractionLLM(prompt: string): Promise<unknown> {
  const llmUrl = process.env['LLM_URL'];
  const openaiKey = process.env['OPENAI_API_KEY'];
  const anthropicKey = process.env['ANTHROPIC_API_KEY'];
  if (llmUrl) {
    try {
      return await callLocalLLM(prompt, llmUrl);
    } catch (err) {
      if (!openaiKey && !anthropicKey) throw err;
      // fall through to cloud
    }
  }
  if (openaiKey) return callOpenAI(prompt, openaiKey);
  if (anthropicKey) return callAnthropic(prompt, anthropicKey);
  throw new Error('no LLM backend');
}

// Token budget for the page content fed to the extraction model. The old
// hard `slice(0, 12_000)` chars (~3k tokens) silently dropped the tail of
// long pages mid-word; smartTruncate cuts on a sentence boundary against a
// real token count, and LLM_EXTRACT_TOKENS lets a larger-context model
// (qwen3-30b etc.) see far more of the page. Default matches the old cap.
function extractInputTokens(): number {
  const n = Number(process.env['LLM_EXTRACT_TOKENS']);
  return Number.isFinite(n) && n > 0 ? n : 3000;
}

export async function tryLLMExtraction(
  markdown: string,
  query: string,
  schema?: unknown
): Promise<unknown> {
  const llmUrl = process.env['LLM_URL'];
  const openaiKey = process.env['OPENAI_API_KEY'];
  const anthropicKey = process.env['ANTHROPIC_API_KEY'];

  if (!llmUrl && !openaiKey && !anthropicKey) {
    return {
      raw: markdown,
      query,
      note: 'No LLM configured (LLM_URL or API key); returning raw content',
    };
  }

  const schemaHint = schema
    ? `\n\nReturn JSON matching this schema:\n${JSON.stringify(schema, null, 2)}`
    : '\n\nReturn a JSON array or object with the relevant data.';

  const basePrompt = `Extract the following from this web page content: ${query}${schemaHint}

Only return valid JSON. No explanation, no markdown fences.

Content:
${smartTruncate(markdown, extractInputTokens())}`;

  try {
    let result = await callExtractionLLM(basePrompt);

    // Schema enforcement (2026-06-10): when the caller passed a schema, hold
    // the model to it. One corrective retry with the validation errors fed
    // back makes browse_extract trustworthy for structured pipelines instead
    // of returning plausible-but-wrong shapes silently.
    if (schema) {
      let errors = validateAgainstSchema(result, schema);
      if (errors.length) {
        const retryPrompt = `${basePrompt}

Your previous answer did NOT match the schema. Fix these problems and return ONLY corrected JSON:
${errors.slice(0, 10).map((e) => `- ${e}`).join('\n')}`;
        try {
          const retry = await callExtractionLLM(retryPrompt);
          const retryErrors = validateAgainstSchema(retry, schema);
          if (retryErrors.length < errors.length) { result = retry; errors = retryErrors; }
        } catch { /* keep first result */ }
      }
      if (errors.length) {
        // Still nonconforming — return the data but flag it, never pretend.
        return { data: result, schemaValid: false, schemaErrors: errors.slice(0, 10) };
      }
      return { data: result, schemaValid: true };
    }
    return result;
  } catch (err) {
    return {
      raw: markdown,
      query,
      note: `LLM extraction failed (${err instanceof Error ? err.message : err}); returning raw content`,
    };
  }
}

// One bound for every LLM call. A wedged-but-accepting backend (flaky-Forge
// signature: ollama takes the connection, never answers) must degrade into
// tryLLMExtraction's raw-content fallback well inside the MCP wrapper's 90s
// kill, not stall past it. Tunable because bigger models legitimately need
// longer (LLM_TIMEOUT_MS), e.g. qwen3-30b vs llama3.1:8b.
function llmTimeoutMs(): number {
  const n = Number(process.env['LLM_TIMEOUT_MS']);
  return Number.isFinite(n) && n > 0 ? n : 60_000;
}

async function callLocalLLM(prompt: string, baseUrl: string): Promise<unknown> {
  const resp = await fetch(`${baseUrl.replace(/\/$/, '')}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      // Model name must exist on the target OpenAI-compat server. ollama 404s
      // an unknown name (the old hardcoded 'local' matched a llama-server proxy,
      // not ollama). Override via LLM_MODEL; default to a broadly-available one.
      model: process.env['LLM_MODEL'] ?? 'llama3.1:8b',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0,
      max_tokens: 2048,
      // Gemma-4 QAT on Forge needs thinking disabled or content comes back empty
      chat_template_kwargs: { enable_thinking: false },
    }),
    signal: AbortSignal.timeout(llmTimeoutMs()),
  });
  if (!resp.ok) throw new Error(`local LLM error: ${resp.status}`);
  const json = (await resp.json()) as any;
  const message = json.choices?.[0]?.message ?? {};
  const content = (message.content || message.reasoning_content || '{}').trim();
  try {
    return JSON.parse(content);
  } catch {
    // Models sometimes fence the JSON despite instructions
    const m = content.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch {
        /* fall through */
      }
    }
    return { raw: content };
  }
}

async function callOpenAI(prompt: string, apiKey: string): Promise<unknown> {
  const resp = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0,
    }),
    signal: AbortSignal.timeout(llmTimeoutMs()),
  });
  if (!resp.ok) throw new Error(`OpenAI API error: ${resp.status}`);
  const json = (await resp.json()) as any;
  const content = json.choices[0]?.message?.content ?? '{}';
  try {
    return JSON.parse(content);
  } catch {
    return { raw: content };
  }
}

async function callAnthropic(prompt: string, apiKey: string): Promise<unknown> {
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'claude-3-haiku-20240307',
      max_tokens: 2048,
      messages: [{ role: 'user', content: prompt }],
    }),
    signal: AbortSignal.timeout(llmTimeoutMs()),
  });
  if (!resp.ok) throw new Error(`Anthropic API error: ${resp.status}`);
  const json = (await resp.json()) as any;
  const content = json.content[0]?.text ?? '{}';
  try {
    return JSON.parse(content);
  } catch {
    return { raw: content };
  }
}

// ── Convenience factory ──────────────────────────────────────────────────────

export function createBrowserAPI(options: BrowserAPIOptions = {}): BrowserAPI {
  return new BrowserAPI(options);
}
