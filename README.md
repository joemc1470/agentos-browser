# agent-browser

**Token-efficient web browsing and text-to-speech for AI agents.**

Your agent doesn't need 50,000 tokens of HTML. It needs 500 tokens of content.
Now it can speak that content aloud.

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
│   ├── tts.ts          — Voxtral TTS integration (speak, stream, voices)
│   ├── cli.ts          — Commander CLI
│   └── index.ts        — public API exports
└── bin/
    └── agent-browser.js — CLI entry point
```

---

## Text-to-Speech (Voxtral TTS)

**v0.2.0** adds speech synthesis powered by [Mistral's Voxtral TTS](https://mistral.ai/news/voxtral-tts) — a 4B parameter open-weight model that beats ElevenLabs in human preference tests.

Works with both **Mistral's cloud API** and **self-hosted vLLM** instances.

### Setup

```bash
# Cloud API (Mistral)
export MISTRAL_API_KEY=your-key-here

# OR self-hosted (vLLM on your own hardware)
export VOXTRAL_BASE_URL=http://localhost:8091
```

### CLI: Speak Text

```bash
# Basic — speaks to stdout (pipe to player or file)
agent-browser speak "Hello, I'm your AI agent" --output hello.mp3

# Choose voice, format, language
agent-browser speak "Bonjour le monde" --voice french-female --format wav --language fr --output bonjour.wav

# Streaming mode (lowest latency)
agent-browser speak "Real-time speech" --stream --format pcm --output stream.pcm

# Self-hosted vLLM
agent-browser speak "Running locally" --base-url http://localhost:8091 --output local.mp3
```

### CLI: Speak a Web Page (the killer feature)

Browse + extract + speak in one pipeline:

```bash
# Fetch a URL, extract content, speak it
agent-browser speak-page https://example.com/article --output article.mp3

# With token budget (don't read the whole page, just the highlights)
agent-browser speak-page https://news.ycombinator.com --budget 500 --output hn.mp3

# Query-focused: only speak sections relevant to your question
agent-browser speak-page https://docs.example.com --query "install instructions" --output install.mp3

# Verbose: see extraction stats
agent-browser speak-page https://example.com --output out.mp3 --verbose
# → Fetching https://example.com...
# → Title: Example Domain
# → Extracted: ~1200 tokens → Speaking: ~800 tokens (3200 chars)
# → Spoke "Example Domain" → out.mp3 (~12.5s)
```

### CLI: Voice Management

```bash
# List available voices
agent-browser voices

# Create a custom voice from a 3-25 second audio sample
agent-browser voice-create "my-agent" ./voice-sample.wav --languages en,fr --gender female

# Delete a voice
agent-browser voice-delete voice_abc123
```

### API: Programmatic Usage

```typescript
import { VoxtralTTS, browse } from 'agent-browser';

// Initialize TTS
const tts = new VoxtralTTS({
  // apiKey: 'sk-...',          // or set MISTRAL_API_KEY env
  // baseUrl: 'http://localhost:8091',  // for self-hosted vLLM
  defaultVoice: 'vivian',
  defaultFormat: 'mp3',
});

// Simple text-to-speech
const result = await tts.speak('Hello from AgentOS');
writeFileSync('hello.mp3', result.audio);
console.log(`Duration: ~${result.durationEstimate}s`);

// Streaming (for real-time playback)
for await (const chunk of tts.speakStream('Streaming audio in real time')) {
  process.stdout.write(chunk); // pipe to audio player
}

// Browse + Speak pipeline
const { text } = await browse('https://example.com', { maxTokens: 1000 });
const speech = await tts.speak(text);
writeFileSync('page.mp3', speech.audio);

// Voice cloning
const voice = await tts.createVoice('my-agent', './sample.wav', {
  languages: ['en'],
  gender: 'female',
  tags: ['agent', 'friendly'],
});
const personalized = await tts.speak('I have my own voice now', { voice: voice.id });
```

### Supported Languages

English, French, German, Spanish, Dutch, Portuguese, Italian, Hindi, Arabic.

Cross-lingual voice adaptation: clone a French voice, speak English with a French accent.

### Audio Formats

| Format | Use Case |
|--------|----------|
| `mp3`  | Default, compressed, good for storage |
| `wav`  | Uncompressed, highest quality |
| `pcm`  | Raw float32, lowest latency streaming (~0.8s TTFA) |
| `flac` | Lossless compression |
| `opus` | Low bitrate, good for streaming |

---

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
