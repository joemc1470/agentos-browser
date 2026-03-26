#!/usr/bin/env node

import { Command } from 'commander';
import { writeFileSync, readFileSync } from 'node:fs';
import { fetchPage } from './fetcher.js';
import { extractContent } from './extractor.js';
import { budgetContent, estimateTokens } from './budgeter.js';
import { ContentCache } from './cache.js';
import { fetchMany } from './parallel.js';
import { VoxtralTTS } from './tts.js';
import type { FetchOptions, AudioFormat } from './types.js';

const program = new Command();

program
  .name('agent-browser')
  .description('Token-efficient web browsing for AI agents')
  .version('0.1.0');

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
  .option('--timeout <ms>', 'Request timeout in milliseconds', parseInt)
  .option('--concurrency <n>', 'Max parallel fetches (multi-URL)', parseInt)
  .option('--show-links', 'Include links in JSON output')
  .option('--show-tables', 'Include tables in JSON output')
  .option('--verbose', 'Print fetch metadata to stderr')
  .action(async (urls: string[], opts) => {
    const fetchOpts: FetchOptions & { maxTokens?: number } = {
      noCache: !opts.cache,
      forcePlaywright: opts.forcePlaywright,
      noPlaywright: !opts.playwright,
      query: opts.query,
      session: opts.session,
      timeout: opts.timeout,
      maxTokens: opts.budget,
    };

    const cache = new ContentCache();

    if (urls.length === 1) {
      const url = urls[0];

      // Single URL — direct path
      let content;

      if (!fetchOpts.noCache) {
        const cached = cache.get(url);
        if (cached) {
          if (opts.verbose) {
            process.stderr.write(`[cache hit] ${url}\n`);
          }
          content = cached.content;
        }
      }

      if (!content) {
        if (opts.verbose) {
          process.stderr.write(`Fetching ${url}...\n`);
        }

        const page = await fetchPage(url, fetchOpts);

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

      // Format output
      if (opts.format === 'json') {
        const out: Record<string, unknown> = {
          title: content.title,
          url: content.url,
          tokenEstimate: content.tokenEstimate,
          metadata: content.metadata,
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
          out['text'] = budgetContent(content, opts.budget);
          out['budgetedTokens'] = estimateTokens(out['text'] as string);
        } else {
          out['markdown'] = content.markdown;
        }

        process.stdout.write(JSON.stringify(out, null, 2) + '\n');

      } else if (opts.format === 'text') {
        // Plain text: strip markdown syntax
        const md = opts.budget ? budgetContent(content, opts.budget) : content.markdown;
        const text = md
          .replace(/^#{1,6}\s+/gm, '')
          .replace(/\*\*(.*?)\*\*/g, '$1')
          .replace(/\*(.*?)\*/g, '$1')
          .replace(/`([^`]+)`/g, '$1')
          .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
          .replace(/^\s*[-*+]\s+/gm, '• ')
          .replace(/\|[^\n]+\|/g, '') // strip table rows
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        process.stdout.write(text + '\n');

      } else {
        // markdown (default)
        const out = opts.budget ? budgetContent(content, opts.budget) : content.markdown;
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

// ── parse ────────────────────────────────────────────────────────────────────

program.parseAsync(process.argv).catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(1);
});
