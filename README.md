# agent-browser

**Token-efficient web browsing for AI agents.**

Your agent doesn't need 50,000 tokens of HTML. It needs 500 tokens of content.

```bash
npm install agent-browser
```

---

## The Problem

When an AI agent needs to read a web page, the naive approach is to dump the raw HTML into context. This is wasteful:

| Approach | Typical Token Count |
|---|---|
| Raw HTML | ~50,000 tokens |
| After Readability extraction | ~5,000 tokens |
| **Agent Browser (with budget)** | **~500 tokens** |

Raw HTML is 99% noise: nav bars, footers, scripts, ads, inline styles, ARIA attributes, tracking pixels. None of it helps your agent answer the question.

## Solution

Agent Browser is a **context engine for the web**. It:

1. **Fetches** the page (auto-detects JS-rendered SPAs, uses Playwright when needed)
2. **Extracts** the real content (Mozilla Readability strips all the noise)
3. **Converts** to clean markdown (human-readable, token-efficient)
4. **Budgets** the output to your token limit (query-aware prioritization)
5. **Caches** results (avoid refetching within 1 hour)

The result: your agent gets clean, relevant content that fits in its context window.

---

## Install

```bash
npm install agent-browser

# Install Playwright browser (first time only)
npx playwright install chromium
```

## CLI Usage

```bash
# Basic fetch — clean markdown
agent-browser fetch https://example.com

# With a token budget (default: unlimited)
agent-browser fetch https://example.com --budget 2000

# Query-aware: prioritize sections relevant to your question
agent-browser fetch https://example.com --query "pricing plans"

# Multiple URLs in parallel
agent-browser fetch https://a.com https://b.com https://c.com --budget 1000

# Output formats
agent-browser fetch https://example.com --format markdown   # default
agent-browser fetch https://example.com --format json
agent-browser fetch https://example.com --format text       # plain text, no markdown

# Skip cache
agent-browser fetch https://example.com --no-cache

# Always use headless browser (for JS-heavy SPAs)
agent-browser fetch https://example.com --force-playwright

# Cache management
agent-browser cache stats
agent-browser cache clear

# Verbose: see fetch method, token counts
agent-browser fetch https://example.com --verbose
```

## API Usage

```typescript
import { browse, browseMany } from 'agent-browser';

// Simple fetch — returns full clean markdown
const { content, text } = await browse('https://example.com');
console.log(text); // clean markdown

// With token budget
const { text } = await browse('https://example.com', {
  maxTokens: 2000,
});

// Query-aware: sections relevant to the query are prioritized within budget
const { text } = await browse('https://example.com', {
  maxTokens: 1000,
  query: 'pricing plans',
});

// Multiple URLs in parallel
const results = await browseMany([
  'https://a.com',
  'https://b.com',
  'https://c.com',
], {
  maxTokens: 1000,
  concurrency: 3,
});

for (const r of results) {
  if (r.error) console.error(r.url, r.error);
  else console.log(r.content?.markdown);
}
```

### Low-Level API

```typescript
import { fetchPage, extractContent, budgetContent, ContentCache } from 'agent-browser';

// Fetch raw page (auto-detects Playwright vs. fetch)
const page = await fetchPage('https://example.com', {
  timeout: 15_000,
  noPlaywright: true, // force simple HTTP fetch
});

// Extract structured content from HTML
const content = await extractContent(page.html, {
  url: page.url,
  query: 'install instructions',
});

console.log(content.title);           // page title
console.log(content.markdown);        // full clean markdown
console.log(content.sections);        // parsed sections with headings
console.log(content.tables);          // tables as JSON arrays
console.log(content.links);           // outbound links
console.log(content.metadata);        // author, date, description
console.log(content.tokenEstimate);   // estimated token count

// Apply a token budget
const text = budgetContent(content, 1000);

// Cache
const cache = new ContentCache();
cache.set('https://example.com', content);
const cached = cache.get('https://example.com');
cache.clear();
```

---

## Philosophy

AI agents need **context**, not data. The difference matters enormously when you're paying per token or working within a context window.

The typical web fetch pipeline for AI looks like:

```
URL → raw HTML → agent context
```

That's like asking someone to read a book by staring at the printer's raw press plates. The information is technically there — buried under formatting directives, whitespace, metadata, and mechanical noise.

Agent Browser interposes a **context layer**:

```
URL → raw HTML → Readability → Markdown → Budget → agent context
```

Each stage removes noise. The output is semantically dense: every token carries meaning.

This is the same philosophy behind the **Context Engine** — the idea that what AI agents need isn't access to raw data, but intelligently pre-processed, relevance-ranked, budget-aware context packets. Agent Browser applies that philosophy to the open web.

---

## Architecture

```
agent-browser/
├── src/
│   ├── fetcher.ts      — fetch pages (auto Playwright vs HTTP)
│   ├── extractor.ts    — Readability + Turndown + section parsing
│   ├── budgeter.ts     — token budget enforcement
│   ├── cache.ts        — file-based LRU cache (~/.agent-browser/cache/)
│   ├── parallel.ts     — concurrent multi-URL fetching
│   ├── session.ts      — cookie persistence per session name
│   ├── cli.ts          — Commander CLI
│   └── index.ts        — public API exports
└── bin/
    └── agent-browser.js — CLI entry point
```

### Key Design Decisions

- **Playwright auto-detection**: simple `fetch()` first, Playwright only if the page looks like a SPA (detects React, Next.js, Vue, Angular, Nuxt, Svelte signatures)
- **Readability first**: Mozilla's battle-tested algorithm, same as Firefox Reader Mode
- **Query-aware budgeting**: when you provide `--query`, relevant sections are scored by keyword overlap and prioritized within the token budget
- **File-based cache**: no Redis, no database — just JSON files in `~/.agent-browser/cache/`. 100MB LRU eviction. 1-hour TTL.
- **ESM + TypeScript strict**: modern, type-safe, no CommonJS legacy

---

## Requirements

- Node.js 20+
- For JS-rendered pages: `npx playwright install chromium`

## License

MIT
