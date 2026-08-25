import type { ExtractedContent, Section } from './types.js';
import { encodingForModel, getEncoding, type Tiktoken } from 'js-tiktoken';

// ── Tokenizer: real tiktoken, lazy-loaded, cached ──────────────────────────

let _encoder: Tiktoken | null = null;

function getEncoder(): Tiktoken {
  if (_encoder) return _encoder;
  try {
    // cl100k_base matches GPT-4, GPT-3.5, Claude (close enough) — good default
    _encoder = encodingForModel('gpt-4');
  } catch {
    _encoder = getEncoding('cl100k_base');
  }
  return _encoder;
}

/**
 * Count tokens accurately using cl100k_base (GPT-4 / Claude-compatible).
 * For very long strings, falls back to the 4-chars-per-token heuristic
 * to avoid tiktoken's O(n) cost on multi-MB pages — the inaccuracy is
 * acceptable when we're already over budget anyway.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  // Fast path for huge pages: tiktoken is O(n) and slow on MB-scale text
  if (text.length > 500_000) {
    return Math.ceil(text.length / 4);
  }
  try {
    return getEncoder().encode(text).length;
  } catch {
    return Math.ceil(text.length / 4);
  }
}

/**
 * Build a minimal header block that's always included in budget output.
 */
function buildHeader(content: ExtractedContent): string {
  const parts = [`# ${content.title}`, `URL: ${content.url}`];

  if (content.metadata.description) {
    parts.push(`\n${content.metadata.description}`);
  }
  if (content.metadata.author) {
    parts.push(`Author: ${content.metadata.author}`);
  }
  if (content.metadata.publishedDate) {
    parts.push(`Published: ${content.metadata.publishedDate}`);
  }

  return parts.join('\n');
}

/**
 * Truncate a string to fit within a token budget without cutting mid-sentence.
 *
 * Exported (test seam only, 2026-08-25): no behavior change, lets the test
 * suite pin the sentence-boundary truncation contract directly instead of
 * only indirectly through budgetContent's section-assembly logic.
 */
export function smartTruncate(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;

  const maxChars = maxTokens * 4;
  // Walk back from maxChars to find a sentence boundary
  let cutAt = maxChars;
  while (cutAt > 0 && !/[.!?\n]/.test(text[cutAt])) {
    cutAt--;
  }
  if (cutAt === 0) cutAt = maxChars; // no sentence boundary found — hard cut

  return text.slice(0, cutAt + 1).trimEnd() + '\n\n*[content truncated to fit token budget]*';
}

/**
 * Produce a budget-respecting string from extracted content.
 *
 * Strategy:
 *  1. Always include: header block (title, URL, description)
 *  2. If fits in budget → return full markdown
 *  3. If query provided → sort sections by relevance; greedily include highest-scoring first
 *  4. Otherwise → include sections in order until budget exhausted
 *  5. Append tables if budget remains
 */
export function budgetContent(content: ExtractedContent, maxTokens: number): string {
  const header = buildHeader(content);
  const headerTokens = estimateTokens(header);

  // Full content fits?
  if (content.tokenEstimate <= maxTokens) {
    return content.markdown;
  }

  let remaining = maxTokens - headerTokens - 20; // 20-token cushion

  if (remaining <= 0) {
    // Budget is extremely tight — just return the header
    return smartTruncate(header, maxTokens);
  }

  // Order sections
  let sections: Section[];
  if (content.sections.some((s) => s.relevanceScore !== undefined)) {
    // Query mode: most relevant first, but keep intro (first section) pinned at top
    const [intro, ...rest] = content.sections;
    const sorted = rest.sort((a, b) => (b.relevanceScore ?? 0) - (a.relevanceScore ?? 0));
    sections = intro ? [intro, ...sorted] : sorted;
  } else {
    sections = content.sections;
  }

  const included: string[] = [];

  for (const section of sections) {
    if (remaining <= 0) break;

    const sectionText = section.heading
      ? `${'#'.repeat(section.level || 1)} ${section.heading}\n\n${section.content}`
      : section.content;

    const tokens = estimateTokens(sectionText);

    if (tokens <= remaining) {
      included.push(sectionText);
      remaining -= tokens;
    } else if (remaining > 50) {
      // Partial section — truncate it
      included.push(smartTruncate(sectionText, remaining));
      remaining = 0;
    }
  }

  // Append tables if room remains
  if (remaining > 0) {
    for (const table of content.tables) {
      if (table.tokenEstimate > remaining) continue;

      const tableLines = [
        table.heading ? `\n### ${table.heading}\n` : '\n',
        `| ${table.headers.join(' | ')} |`,
        `| ${table.headers.map(() => '---').join(' | ')} |`,
        ...table.rows.map((r) => `| ${r.join(' | ')} |`),
      ];
      const tableText = tableLines.join('\n');
      included.push(tableText);
      remaining -= table.tokenEstimate;
    }
  }

  const body = included.join('\n\n').trim();
  return `${header}\n\n---\n\n${body}`;
}
