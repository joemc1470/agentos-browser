#!/usr/bin/env node

import { Command } from 'commander';
import { writeFileSync, readFileSync } from 'node:fs';
import { fetchPage } from './fetcher.js';
import { extractContent } from './extractor.js';
import { budgetContent, estimateTokens } from './budgeter.js';
import { ContentCache } from './cache.js';
import { fetchMany } from './parallel.js';
import { BrowserAPI } from './browser-api.js';
import { VoxtralTTS } from './tts.js';
import { extractProductSpec } from './product-spec.js';
import { buildBrowserReceipt, formatReceipt } from './quality.js';
import { openProfile, profileStatus } from './profile.js';
import type { FetchOptions, AudioFormat, PageResult } from './types.js';

const program = new Command();

program
  .name('agent-browser')
  .description('Token-efficient web browsing for AI agents')
  .version('0.3.0');

// ── fetch command ────────────────────────────────────────────────────────────

program
  .command('fetch <urls...>')
  .description('Fetch one or more URLs and return clean, token-optimized content')
  .option('--budget <tokens>', 'Max tokens to return', parseInt)
  .option('--query <text>', 'Focus extraction on this query')
  .option('--format <type>', 'Output format: markdown | json | text', 'markdown')
  .option('--no-cache', 'Skip cache (always fetch fresh)')
  .option('--force-playwright', 'Always use Playwright (headless browser)')
  .option('--no-playwright', 'Never use Playwright (faster, static only)')
  .option('--session <name>', 'Use named session for cookie persistence')
  .option('--profile <name>', 'Use a named persistent browser profile')
  .option('--headed', 'Run persistent profile fetch headed instead of headless')
  .option('--use-chrome', 'Connect to Chrome via CDP for authenticated sessions')
  .option('--chrome-cdp <url>', 'Chrome CDP endpoint (default: http://localhost:9222)')
  .option('--timeout <ms>', 'Request timeout in milliseconds', parseInt)
  .option('--concurrency <n>', 'Max parallel fetches (multi-URL)', parseInt)
  .option('--show-links', 'Include links in JSON output')
  .option('--show-tables', 'Include tables in JSON output')
  .option('--receipt', 'Include provenance and quality receipt in markdown/text output')
  .option('--strict-quality', 'Exit non-zero when extraction quality is red')
  .option('--verbose', 'Print fetch metadata to stderr')
  .option('--debug', 'Print detailed fetch debugging to stderr (escalation reasons, retries, etc.)')
  .option('--max-retries <n>', 'Max retry attempts on transient failures (default: 2)', parseInt)
  .action(async (urls: string[], opts) => {
    const fetchOpts: FetchOptions & { maxTokens?: number } = {
      noCache: !opts.cache,
      forcePlaywright: opts.forcePlaywright,
      noPlaywright: !opts.playwright,
      useChrome: opts.useChrome,
      chromeCdpUrl: opts.chromeCdp,
      query: opts.query,
      session: opts.session,
      profile: opts.profile,
      // Profile-mode defaults to headed since headless Chromium gets flagged
      // by PerimeterX/Akamai even with a persistent profile that already
      // passed a human check. Explicit --headed/--no-headed override.
      headed: opts.headed ?? !!opts.profile,
      timeout: opts.timeout,
      maxTokens: opts.budget,
      debug: opts.debug,
      maxRetries: opts.maxRetries,
    };

    const cache = new ContentCache();

    if (urls.length === 1) {
      const url = urls[0];

      // Single URL — direct path
      let content;
      let page: PageResult | undefined;
      let cacheHit = false;
      let cachedAt: number | undefined;

      if (!fetchOpts.noCache) {
        const cached = cache.get(url);
        if (cached) {
          if (opts.verbose) {
            process.stderr.write(`[cache hit] ${url}\n`);
          }
          content = cached.content;
          cacheHit = true;
          cachedAt = cached.cachedAt;
        }
      }

      if (!content) {
        if (opts.verbose) {
          process.stderr.write(`Fetching ${url}...\n`);
        }

        page = await fetchPage(url, fetchOpts);

        if (opts.verbose) {
          process.stderr.write(
            `Method: ${page.fetchMethod} | Status: ${page.status} | ` +
            `Content-Type: ${page.contentType}\n`
          );
        }

        content = await extractContent(page.html, {
          url: page.url,
          query: opts.query,
        });

        if (!fetchOpts.noCache) {
          cache.set(url, content);
        }
      }

      if (opts.verbose) {
        process.stderr.write(
          `Raw tokens: ${content.tokenEstimate} | Sections: ${content.sections.length}\n`
        );
      }

      const baseText = opts.budget ? budgetContent(content, opts.budget) : content.markdown;
      const receipt = buildBrowserReceipt({
        requestedUrl: url,
        page,
        content,
        cacheHit,
        cachedAt,
        query: opts.query,
        outputText: baseText,
      });

      if (opts.verbose) {
        process.stderr.write(
          `Quality: ${receipt.quality.status} (${receipt.quality.score}) | ` +
          `Warnings: ${receipt.warnings.length ? receipt.warnings.join(', ') : 'none'}\n`
        );
      }

      if (opts.strictQuality && receipt.quality.status === 'red') {
        process.stderr.write(`Extraction quality failed: ${receipt.warnings.join(', ') || 'red'}\n`);
        process.exitCode = 2;
      }

      // Format output
      if (opts.format === 'json') {
        const out: Record<string, unknown> = {
          title: content.title,
          url: content.url,
          tokenEstimate: content.tokenEstimate,
          metadata: content.metadata,
          recipe: content.recipe,
          recipeWarnings: content.recipeWarnings,
          receipt,
          sections: content.sections.map((s) => ({
            level: s.level,
            heading: s.heading,
            tokenEstimate: s.tokenEstimate,
            ...(s.relevanceScore !== undefined ? { relevanceScore: s.relevanceScore } : {}),
            content: opts.budget
              ? undefined
              : s.content,
          })),
        };

        if (opts.showTables) out['tables'] = content.tables;
        if (opts.showLinks) out['links'] = content.links;

        // Budgeted full text
        if (opts.budget) {
          out['text'] = baseText;
          out['budgetedTokens'] = estimateTokens(out['text'] as string);
        } else {
          out['markdown'] = content.markdown;
        }

        process.stdout.write(JSON.stringify(out, null, 2) + '\n');

      } else if (opts.format === 'text') {
        // Plain text: strip markdown syntax
        const text = baseText
          .replace(/^#{1,6}\s+/gm, '')
          .replace(/\*\*(.*?)\*\*/g, '$1')
          .replace(/\*(.*?)\*/g, '$1')
          .replace(/`([^`]+)`/g, '$1')
          .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
          .replace(/^\s*[-*+]\s+/gm, '• ')
          .replace(/\|[^\n]+\|/g, '') // strip table rows
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        process.stdout.write(text + (opts.receipt ? '\n\n' + formatReceipt(receipt) : '') + '\n');

      } else {
        // markdown (default)
        const out = opts.receipt ? baseText + '\n\n' + formatReceipt(receipt) : baseText;
        process.stdout.write(out + '\n');

        if (opts.verbose) {
          const finalTokens = estimateTokens(out);
          process.stderr.write(`Output tokens: ~${finalTokens}\n`);
        }
      }

    } else {
      // Multiple URLs — parallel fetch
      if (opts.verbose) {
        process.stderr.write(`Fetching ${urls.length} URLs (concurrency: ${opts.concurrency ?? 3})...\n`);
      }

      const results = await fetchMany(urls, {
        ...fetchOpts,
        concurrency: opts.concurrency,
      });

      if (opts.format === 'json') {
        const out = results.map((r) => ({
          url: r.url,
          error: r.error,
          title: r.content?.title,
          tokenEstimate: r.content?.tokenEstimate,
          text: r.content
            ? (opts.budget ? budgetContent(r.content, opts.budget) : r.content.markdown)
            : undefined,
        }));
        process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      } else {
        for (const r of results) {
          if (r.error) {
            process.stdout.write(`\n# ERROR: ${r.url}\n${r.error}\n`);
          } else if (r.content) {
            const text = opts.budget
              ? budgetContent(r.content, opts.budget)
              : r.content.markdown;
            process.stdout.write(`\n---\n\n${text}\n`);
          }
        }
      }
    }
  });

// ── summarize command ────────────────────────────────────────────────────────

const LLM_URL = process.env['LLM_URL'] ?? 'http://localhost:8199';

program
  .command('summarize <urls...>')
  .description('Fetch one or more URLs and return AI-generated summaries via local LLM')
  .option('--query <text>', 'Focus the summary on this question or topic')
  .option('--budget <tokens>', 'Max tokens of source content to feed to LLM', (v: string) => parseInt(v, 10), 2000)
  .option('--max-tokens <n>', 'Max tokens for the summary response', (v: string) => parseInt(v, 10), 500)
  .option('--format <type>', 'Output format: markdown | json | text', 'markdown')
  .option('--no-cache', 'Skip cache (always fetch fresh)')
  .option('--force-playwright', 'Always use Playwright (headless browser)')
  .option('--no-playwright', 'Never use Playwright (faster, static only)')
  .option('--use-chrome', 'Connect to Chrome via CDP for authenticated sessions')
  .option('--chrome-cdp <url>', 'Chrome CDP endpoint (default: http://localhost:9222)')
  .option('--llm-url <url>', 'Override LLM endpoint URL')
  .option('--model <name>', 'Model name for the LLM', 'default')
  .option('--verbose', 'Print fetch and LLM metadata to stderr')
  .action(async (urls: string[], opts) => {
    const llmBase = opts.llmUrl ?? LLM_URL;
    const cache = new ContentCache();

    const fetchOpts: FetchOptions = {
      noCache: !opts.cache,
      forcePlaywright: opts.forcePlaywright,
      noPlaywright: !opts.playwright,
      useChrome: opts.useChrome,
      chromeCdpUrl: opts.chromeCdp,
      query: opts.query,
    };

    const summaries: Array<{ url: string; title: string; summary: string; error?: string }> = [];

    for (const url of urls) {
      try {
        // Step 1: Fetch + extract
        let content;
        if (!fetchOpts.noCache) {
          const cached = cache.get(url);
          if (cached) {
            if (opts.verbose) process.stderr.write(`[cache hit] ${url}\n`);
            content = cached.content;
          }
        }

        if (!content) {
          if (opts.verbose) process.stderr.write(`Fetching ${url}...\n`);
          const page = await fetchPage(url, fetchOpts);
          content = await extractContent(page.html, { url: page.url, query: opts.query });
          if (!fetchOpts.noCache) cache.set(url, content);
        }

        // Step 2: Budget the content
        const sourceText = budgetContent(content, opts.budget);
        if (opts.verbose) {
          process.stderr.write(
            `${content.title}: ~${content.tokenEstimate} raw tokens → ~${estimateTokens(sourceText)} budgeted\n`
          );
        }

        // Step 3: Build prompt
        const queryInstruction = opts.query
          ? `Focus specifically on: ${opts.query}\n`
          : '';

        const systemPrompt = 'You are a concise summarizer. Return only the summary, no preamble.';
        const userPrompt =
          `${queryInstruction}Summarize the following web page content in 1-3 paragraphs. ` +
          `Be specific and factual. Include key numbers, names, and conclusions.\n\n` +
          `Title: ${content.title}\nURL: ${url}\n\n${sourceText}`;

        // Step 4: Call local LLM
        if (opts.verbose) process.stderr.write(`Calling LLM at ${llmBase}...\n`);

        const llmResp = await fetch(`${llmBase}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: opts.model,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
            max_tokens: opts.maxTokens,
            temperature: 0.3,
          }),
          signal: AbortSignal.timeout(60_000),
        });

        if (!llmResp.ok) {
          const errBody = await llmResp.text().catch(() => '');
          throw new Error(`LLM returned HTTP ${llmResp.status}: ${errBody.slice(0, 200)}`);
        }

        const llmData = (await llmResp.json()) as {
          choices: Array<{ message: { content: string } }>;
          usage?: { prompt_tokens: number; completion_tokens: number };
        };

        const summary = llmData.choices?.[0]?.message?.content?.trim() ?? '(no summary returned)';

        if (opts.verbose && llmData.usage) {
          process.stderr.write(
            `LLM usage: ${llmData.usage.prompt_tokens} prompt + ${llmData.usage.completion_tokens} completion tokens\n`
          );
        }

        summaries.push({ url, title: content.title, summary });

      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        summaries.push({ url, title: '(failed)', summary: '', error: msg });
        if (opts.verbose) process.stderr.write(`Error for ${url}: ${msg}\n`);
      }
    }

    // Output
    if (opts.format === 'json') {
      process.stdout.write(JSON.stringify(summaries, null, 2) + '\n');

    } else if (opts.format === 'text') {
      for (const s of summaries) {
        if (s.error) {
          process.stdout.write(`ERROR: ${s.url}\n${s.error}\n\n`);
        } else {
          process.stdout.write(`${s.title}\n${s.url}\n\n${s.summary}\n\n`);
        }
      }

    } else {
      // markdown
      for (const s of summaries) {
        if (s.error) {
          process.stdout.write(`## ❌ ${s.url}\n\n${s.error}\n\n`);
        } else {
          if (urls.length > 1) {
            process.stdout.write(`## ${s.title}\n\n${s.summary}\n\n---\n\n`);
          } else {
            process.stdout.write(`${s.summary}\n`);
          }
        }
      }
    }
  });

// ── search command ───────────────────────────────────────────────────────────

const SEARXNG_URL = process.env['SEARXNG_URL'] ?? 'http://192.168.68.121:8888';

program
  .command('search <query>')
  .description('Search the web via SearXNG and return clean results')
  .option('--limit <n>', 'Number of results to return', parseInt, 5)
  .option('--format <type>', 'Output format: markdown | json | text', 'markdown')
  .option('--engines <list>', 'Comma-separated engine filter (google, bing, duckduckgo, etc.)')
  .option('--categories <list>', 'Comma-separated category filter (general, news, images, etc.)')
  .option('--language <code>', 'Search language (e.g. en, de, fr)', 'en')
  .option('--time-range <range>', 'Time filter: day, week, month, year')
  .option('--searxng-url <url>', 'Override SearXNG instance URL')
  .action(async (query: string, opts) => {
    const baseUrl = opts.searxngUrl ?? SEARXNG_URL;
    const params = new URLSearchParams({
      q: query,
      format: 'json',
      language: opts.language,
    });

    if (opts.engines) {
      params.set('engines', opts.engines);
    }
    if (opts.categories) {
      params.set('categories', opts.categories);
    }
    if (opts.timeRange) {
      params.set('time_range', opts.timeRange);
    }

    const url = `${baseUrl}/search?${params.toString()}`;

    try {
      const resp = await fetch(url, {
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'agentos-browser/0.2.0',
        },
        signal: AbortSignal.timeout(10_000),
      });

      if (!resp.ok) {
        process.stderr.write(`SearXNG error: HTTP ${resp.status}\n`);
        process.exit(1);
      }

      const data = (await resp.json()) as {
        results: Array<{
          title: string;
          url: string;
          content?: string;
          engine?: string;
          engines?: string[];
          score?: number;
          category?: string;
          publishedDate?: string;
        }>;
        number_of_results?: number;
        query?: string;
      };

      const results = (data.results ?? []).slice(0, opts.limit);

      if (results.length === 0) {
        process.stdout.write('No results found.\n');
        return;
      }

      if (opts.format === 'json') {
        const out = results.map((r) => ({
          title: r.title,
          url: r.url,
          snippet: r.content ?? '',
          engines: r.engines ?? (r.engine ? [r.engine] : []),
          ...(r.publishedDate ? { date: r.publishedDate } : {}),
        }));
        process.stdout.write(JSON.stringify(out, null, 2) + '\n');

      } else if (opts.format === 'text') {
        for (let i = 0; i < results.length; i++) {
          const r = results[i];
          process.stdout.write(
            `${i + 1}. ${r.title}\n` +
            `   ${r.url}\n` +
            (r.content ? `   ${r.content.slice(0, 200)}\n` : '') +
            '\n'
          );
        }

      } else {
        // markdown (default)
        for (let i = 0; i < results.length; i++) {
          const r = results[i];
          process.stdout.write(
            `${i + 1}. **${r.title}**\n` +
            `   ${r.url}\n` +
            (r.content ? `   ${r.content.slice(0, 300)}\n` : '') +
            '\n'
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Search failed: ${msg}\n`);
      process.exit(1);
    }
  });

// ── cache command ────────────────────────────────────────────────────────────

const cacheCmd = program.command('cache').description('Manage the content cache');

cacheCmd
  .command('clear')
  .description('Delete all cached content')
  .action(() => {
    const cache = new ContentCache();
    cache.clear();
  });

cacheCmd
  .command('stats')
  .description('Show cache statistics')
  .action(() => {
    const cache = new ContentCache();
    const stats = cache.stats();
    process.stdout.write(`Cache entries: ${stats.entries}\n`);
    process.stdout.write(`Cache size: ${stats.sizeMb} MB\n`);
  });

// ── product-spec command ─────────────────────────────────────────────────────

program
  .command('product <url>')
  .description('Extract structured product data (name, price, SKU, specs) from a vendor URL')
  .option('--format <type>', 'Output format: json | text', 'json')
  .option('--debug', 'Print detailed extraction debugging to stderr')
  .action(async (url: string, opts) => {
    try {
      const spec = await extractProductSpec(url, { debug: opts.debug });
      if (opts.format === 'text') {
        process.stdout.write(`${spec.name}\n`);
        if (spec.brand) process.stdout.write(`Brand: ${spec.brand}\n`);
        if (spec.sku) process.stdout.write(`SKU: ${spec.sku}\n`);
        if (spec.price !== undefined) {
          process.stdout.write(`Price: ${spec.currency ?? ''}${spec.price}${spec.priceUnit ?? ''}\n`);
        }
        if (spec.availability) process.stdout.write(`Availability: ${spec.availability}\n`);
        if (Object.keys(spec.specs).length) {
          process.stdout.write('\nSpecs:\n');
          for (const [k, v] of Object.entries(spec.specs)) {
            process.stdout.write(`  ${k}: ${v}\n`);
          }
        }
        if (spec.description) {
          process.stdout.write(`\n${spec.description.slice(0, 300)}\n`);
        }
        process.stderr.write(`\n[source: ${spec.source}, confidence: ${spec.confidence.toFixed(2)}]\n`);
      } else {
        process.stdout.write(JSON.stringify(spec, null, 2) + '\n');
      }
    } catch (err) {
      process.stderr.write(`Error: ${(err as Error).message}\n`);
      process.exit(1);
    }
  });

// ── api command ──────────────────────────────────────────────────────────────

// Main: agent-browser api <site> <endpoint> [--param key=value...]
program
  .command('api <site> <endpoint>')
  .description('Call a named endpoint on a site adapter')
  .option('--param <pair...>', 'URL/form params as key=value pairs (repeatable)')
  .option('--params <json>', 'URL/form params as JSON object')
  .option('--headless <bool>', 'Run browser headless (default: true)', 'true')
  .option('--adapters-dir <dir>', 'Load additional adapters from directory')
  .option('--format <type>', 'Output format: json | pretty', 'json')
  .action(async (site: string, endpoint: string, opts) => {
    // Support both --param key=value and --params '{"key":"value"}'
    let params: Record<string, string>;
    if (opts.params) {
      try {
        params = JSON.parse(opts.params);
      } catch {
        process.stderr.write('Error: --params must be valid JSON\n');
        process.exit(1);
      }
    } else {
      params = parseParamPairs(opts.param ?? []);
    }

    const api = new BrowserAPI({
      headless: opts.headless !== 'false',
      adaptersDir: opts.adaptersDir,
    });

    if (opts.adaptersDir) {
      await api.loadAdapters(opts.adaptersDir);
    }

    try {
      const result = await api.call(site, endpoint, params);

      if (opts.format === 'pretty') {
        if (!result.ok) {
          process.stderr.write(`Error: ${result.error}\n`);
          process.exit(1);
        }
        process.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
        process.stderr.write(`[${result.timing}ms] ${result.url}\n`);
      } else {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      }
    } finally {
      await api.close();
    }
  });

// agent-browser api:extract <url> --query <text>
program
  .command('api:extract <url>')
  .description('Extract structured data from any URL using LLM')
  .requiredOption('--query <text>', 'What to extract (natural language)')
  .option('--schema <json>', 'JSON schema for output structure')
  .option('--headless <bool>', 'Run browser headless (default: true)', 'true')
  .option('--format <type>', 'Output format: json | pretty', 'json')
  .action(async (url: string, opts) => {
    const api = new BrowserAPI({ headless: opts.headless !== 'false' });
    let schema: unknown;
    if (opts.schema) {
      try {
        schema = JSON.parse(opts.schema);
      } catch {
        process.stderr.write('Warning: --schema is not valid JSON, ignoring\n');
      }
    }

    try {
      const result = await api.extract(url, opts.query, schema);

      if (opts.format === 'pretty') {
        if (!result.ok) {
          process.stderr.write(`Error: ${result.error}\n`);
          process.exit(1);
        }
        process.stdout.write(JSON.stringify(result.data, null, 2) + '\n');
        process.stderr.write(`[${result.timing}ms] source: ${result.source}\n`);
      } else {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      }
    } finally {
      await api.close();
    }
  });

// agent-browser api:login <site>
program
  .command('api:login <site>')
  .description("Run a site adapter's login flow")
  .option('--credential <pair...>', 'Credentials as KEY=VALUE pairs')
  .option('--headless <bool>', 'Run browser headless (default: false for login)', 'false')
  .action(async (site: string, opts) => {
    const credentials = parseParamPairs(opts.credential ?? []);
    const api = new BrowserAPI({ headless: opts.headless !== 'false' });

    try {
      const ok = await api.login(site, credentials);
      if (ok) {
        process.stdout.write(`Login to "${site}" succeeded. Session saved.\n`);
      } else {
        process.stderr.write(`Login to "${site}" failed or could not be verified.\n`);
        process.exit(1);
      }
    } finally {
      await api.close();
    }
  });

// agent-browser api:list
program
  .command('api:list')
  .description('List all available site adapters')
  .option('--adapters-dir <dir>', 'Include adapters from this directory')
  .action(async (opts) => {
    const api = new BrowserAPI();
    if (opts.adaptersDir) {
      await api.loadAdapters(opts.adaptersDir);
    }
    const names = api.listAdapters();
    if (names.length === 0) {
      process.stdout.write('No adapters loaded.\n');
    } else {
      process.stdout.write(`Available adapters (${names.length}):\n`);
      for (const name of names) {
        process.stdout.write(`  - ${name}\n`);
      }
    }
    await api.close();
  });

// agent-browser api:adapters
program
  .command('api:adapters')
  .description('Show all adapters and their available endpoints')
  .option('--adapters-dir <dir>', 'Include adapters from this directory')
  .option('--format <type>', 'Output format: table | json', 'table')
  .action(async (opts) => {
    const api = new BrowserAPI();
    if (opts.adaptersDir) {
      await api.loadAdapters(opts.adaptersDir);
    }
    const info = api.getAdaptersInfo();

    if (opts.format === 'json') {
      process.stdout.write(JSON.stringify(info, null, 2) + '\n');
    } else {
      for (const adapter of info) {
        process.stdout.write(`\n${adapter.name} (${adapter.baseUrl})\n`);
        for (const ep of adapter.endpoints) {
          process.stdout.write(`  ${ep}\n`);
        }
      }
      process.stdout.write('\n');
    }
    await api.close();
  });

// agent-browser auth:open <profile>
program
  .command('auth:open <profile>')
  .description('Open a named persistent browser profile for manual login')
  .option('--url <url>', 'URL to open', 'about:blank')
  .option('--hold <seconds>', 'How long to keep the login window open', (v: string) => parseInt(v, 10), 600)
  .action(async (profile: string, opts) => {
    process.stderr.write('Opening profile "' + profile + '" for manual login. Close the window or wait for hold timeout.\n');
    const result = await openProfile(profile, {
      url: opts.url,
      holdSeconds: opts.hold,
    });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  });

// agent-browser auth:status <profile>
program
  .command('auth:status <profile>')
  .description('Check whether a named persistent browser profile appears logged in')
  .option('--url <url>', 'URL to check', 'https://example.com')
  .option('--indicator <text...>', 'Text that indicates logged-in state')
  .option('--timeout <ms>', 'Navigation timeout', (v: string) => parseInt(v, 10), 15000)
  .option('--headless', 'Run headless (default: false — headed evades PerimeterX/Akamai re-challenge)')
  .action(async (profile: string, opts) => {
    const result = await profileStatus(profile, {
      url: opts.url,
      indicators: opts.indicator ?? [],
      timeoutMs: opts.timeout,
      headless: opts.headless ?? false,
    });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (!result.authenticatedLikely && (opts.indicator ?? []).length > 0) {
      process.exitCode = 2;
    }
  });

// ── speak command ────────────────────────────────────────────────────────────

program
  .command('speak <text>')
  .description('Convert text to speech using Voxtral TTS')
  .option('--voice <name>', 'Voice ID or preset name')
  .option('--format <fmt>', 'Audio format: mp3 | wav | pcm | flac | opus', 'mp3')
  .option('--language <code>', 'Language code: en, fr, de, es, nl, pt, it, hi, ar', 'en')
  .option('--output <path>', 'Output file path (default: stdout as base64)')
  .option('--speed <n>', 'Speed multiplier (0.5 – 2.0)', parseFloat)
  .option('--base-url <url>', 'API base URL (for self-hosted vLLM)')
  .option('--stream', 'Stream audio chunks')
  .action(async (text: string, opts) => {
    const tts = new VoxtralTTS({
      baseUrl: opts.baseUrl,
      defaultVoice: opts.voice,
      defaultFormat: opts.format as AudioFormat,
      defaultLanguage: opts.language,
    });

    if (opts.stream) {
      const chunks: Buffer[] = [];
      for await (const chunk of tts.speakStream(text, { speed: opts.speed })) {
        if (opts.output) {
          chunks.push(chunk);
        } else {
          process.stdout.write(chunk);
        }
      }
      if (opts.output && chunks.length) {
        writeFileSync(opts.output, Buffer.concat(chunks));
        process.stderr.write(`Wrote streaming audio to ${opts.output}\n`);
      }
    } else {
      const result = await tts.speak(text, { speed: opts.speed });

      if (opts.output) {
        writeFileSync(opts.output, result.audio);
        process.stderr.write(
          `Wrote ${result.format} audio to ${opts.output}` +
          (result.durationEstimate ? ` (~${result.durationEstimate.toFixed(1)}s)` : '') +
          `\n`
        );
      } else {
        // Write raw binary to stdout (pipe to file or player)
        process.stdout.write(result.audio);
      }
    }
  });

// ── speak-page command ───────────────────────────────────────────────────────

program
  .command('speak-page <url>')
  .description('Fetch a URL, extract content, and speak it — browse + TTS in one pipeline')
  .option('--voice <name>', 'Voice ID or preset name')
  .option('--format <fmt>', 'Audio format: mp3 | wav | pcm | flac | opus', 'mp3')
  .option('--language <code>', 'Language code', 'en')
  .option('--output <path>', 'Output file path (required)')
  .option('--budget <tokens>', 'Max tokens of content to speak', parseInt)
  .option('--query <text>', 'Focus extraction on this query before speaking')
  .option('--speed <n>', 'Speed multiplier (0.5 – 2.0)', parseFloat)
  .option('--base-url <url>', 'API base URL (for self-hosted vLLM)')
  .option('--no-playwright', 'Skip Playwright (faster, static only)')
  .option('--verbose', 'Print extraction metadata to stderr')
  .action(async (url: string, opts) => {
    // Step 1: Fetch + Extract
    if (opts.verbose) {
      process.stderr.write(`Fetching ${url}...\n`);
    }

    const fetchOpts: FetchOptions = {
      noPlaywright: !opts.playwright,
      query: opts.query,
    };

    const page = await fetchPage(url, fetchOpts);
    const content = await extractContent(page.html, {
      url: page.url,
      query: opts.query,
    });

    // Step 2: Budget the text
    let textToSpeak: string;
    if (opts.budget) {
      textToSpeak = budgetContent(content, opts.budget);
    } else {
      textToSpeak = content.markdown;
    }

    // Strip markdown syntax for cleaner speech
    textToSpeak = textToSpeak
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/\*\*(.*?)\*\*/g, '$1')
      .replace(/\*(.*?)\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/^\s*[-*+]\s+/gm, '  ')
      .replace(/\|[^\n]+\|/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (opts.verbose) {
      const tokens = estimateTokens(textToSpeak);
      process.stderr.write(
        `Title: ${content.title}\n` +
        `Extracted: ~${content.tokenEstimate} tokens → Speaking: ~${tokens} tokens (${textToSpeak.length} chars)\n`
      );
    }

    // Step 3: Speak
    const tts = new VoxtralTTS({
      baseUrl: opts.baseUrl,
      defaultVoice: opts.voice,
      defaultFormat: opts.format as AudioFormat,
      defaultLanguage: opts.language,
    });

    const result = await tts.speak(textToSpeak, { speed: opts.speed });

    if (opts.output) {
      writeFileSync(opts.output, result.audio);
      process.stderr.write(
        `Spoke "${content.title}" → ${opts.output}` +
        (result.durationEstimate ? ` (~${result.durationEstimate.toFixed(1)}s)` : '') +
        `\n`
      );
    } else {
      process.stdout.write(result.audio);
    }
  });

// ── voices command ───────────────────────────────────────────────────────────

program
  .command('voices')
  .description('List available Voxtral TTS voices')
  .option('--base-url <url>', 'API base URL (for self-hosted vLLM)')
  .action(async (opts) => {
    const tts = new VoxtralTTS({ baseUrl: opts.baseUrl });
    const voices = await tts.listVoices();

    if (voices.length === 0) {
      process.stdout.write('No voices found.\n');
      return;
    }

    for (const v of voices) {
      const tags = [
        v.gender,
        v.languages?.join(', '),
        v.tags?.join(', '),
      ].filter(Boolean).join(' · ');

      process.stdout.write(
        `${v.id}  ${v.name}${tags ? `  (${tags})` : ''}\n`
      );
    }
  });

// ── voice-create command ─────────────────────────────────────────────────────

program
  .command('voice-create <name> <audio-file>')
  .description('Create a custom voice from an audio sample (3–25 seconds)')
  .option('--languages <codes>', 'Comma-separated language codes', (v: string) => v.split(','))
  .option('--gender <g>', 'Gender label')
  .option('--age <n>', 'Approximate speaker age', parseInt)
  .option('--tags <t>', 'Comma-separated tags', (v: string) => v.split(','))
  .option('--slug <s>', 'URL-friendly slug')
  .option('--base-url <url>', 'API base URL (for self-hosted vLLM)')
  .action(async (name: string, audioFile: string, opts) => {
    const tts = new VoxtralTTS({ baseUrl: opts.baseUrl });
    const voice = await tts.createVoice(name, audioFile, {
      languages: opts.languages,
      gender: opts.gender,
      age: opts.age,
      tags: opts.tags,
      slug: opts.slug,
    });

    process.stdout.write(
      `Created voice: ${voice.name} (${voice.id})\n`
    );
  });

// ── voice-delete command ─────────────────────────────────────────────────────

program
  .command('voice-delete <voice-id>')
  .description('Delete a custom voice')
  .option('--base-url <url>', 'API base URL (for self-hosted vLLM)')
  .action(async (voiceId: string, opts) => {
    const tts = new VoxtralTTS({ baseUrl: opts.baseUrl });
    await tts.deleteVoice(voiceId);
    process.stdout.write(`Deleted voice: ${voiceId}\n`);
  });

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Parse ["key=value", ...] into a Record<string, string> */
function parseParamPairs(pairs: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    result[pair.slice(0, idx)] = pair.slice(idx + 1);
  }
  return result;
}

// ── parse ────────────────────────────────────────────────────────────────────

program
  .parseAsync(process.argv)
  .then(() => {
    // Some libraries (BrowserAPI's deps) leave live handles behind, so the
    // process never exits on its own after the action resolves — api:extract
    // finished its work but hung every MCP call at the wrapper's 90s timeout
    // (2026-08-25; terminal pipelines masked it via SIGPIPE from `head`).
    // Exit explicitly — but only after stdout flushes: process.exit() drops
    // un-flushed pipe output, which would truncate large fetch results.
    const code = process.exitCode ?? 0;
    process.stdout.write('', () => process.exit(code));
  })
  .catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${msg}\n`);
    process.exit(1);
  });
