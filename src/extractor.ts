import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import * as cheerio from 'cheerio';
import type { ExtractedContent, ExtractOptions, Section, Table, Link, PageMetadata } from './types.js';
import { estimateTokens } from './budgeter.js';

// Cheerio node type shims (avoid relying on internal cheerio type exports)
type AnyCheerioNode = { previousSibling: AnyCheerioNode | null; name?: string };
type CheerioElement = { name: string };

// ── Turndown setup ───────────────────────────────────────────────────────────

function buildTurndown(): TurndownService {
  const td = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    hr: '---',
  });

  // Keep tables as markdown
  td.addRule('table', {
    filter: 'table',
    replacement(_content, node) {
      const el = node as Element;
      const rows = Array.from(el.querySelectorAll('tr'));
      if (rows.length === 0) return '';

      const toText = (cell: Element) =>
        cell.textContent?.replace(/\n/g, ' ').trim() ?? '';

      const headerCells = Array.from(rows[0].querySelectorAll('th, td'));
      const headers = headerCells.map(toText);
      const separator = headers.map(() => '---');

      const bodyRows = rows.slice(headerCells[0]?.tagName === 'TH' ? 1 : 0).map((row) =>
        Array.from(row.querySelectorAll('td, th')).map(toText)
      );

      const lines = [
        `| ${headers.join(' | ')} |`,
        `| ${separator.join(' | ')} |`,
        ...bodyRows.map((r) => `| ${r.join(' | ')} |`),
      ];
      return '\n\n' + lines.join('\n') + '\n\n';
    },
  });

  return td;
}

const td = buildTurndown();

// ── Metadata extraction ──────────────────────────────────────────────────────

function extractMetadata(html: string): PageMetadata {
  const $ = cheerio.load(html);
  const meta = (name: string) =>
    $(`meta[name="${name}"]`).attr('content') ??
    $(`meta[property="${name}"]`).attr('content') ??
    undefined;

  return {
    description: meta('description') ?? meta('og:description'),
    author: meta('author') ?? meta('article:author'),
    publishedDate: meta('article:published_time') ?? meta('date'),
    siteName: meta('og:site_name'),
    ogImage: meta('og:image'),
  };
}

// ── Link extraction ──────────────────────────────────────────────────────────

function extractLinks(html: string, baseUrl: string): Link[] {
  const $ = cheerio.load(html);
  const base = (() => {
    try { return new URL(baseUrl); } catch { return null; }
  })();

  const links: Link[] = [];
  $('a[href]').each((_i, el) => {
    const href = $(el).attr('href') ?? '';
    const text = $(el).text().trim();
    if (!text || href.startsWith('#') || href.startsWith('javascript:')) return;

    let resolved = href;
    let isExternal = false;

    try {
      const u = new URL(href, baseUrl);
      resolved = u.toString();
      isExternal = base ? u.hostname !== base.hostname : true;
    } catch {
      return; // malformed URL, skip
    }

    links.push({ text, url: resolved, isExternal });
  });

  // Deduplicate by URL
  const seen = new Set<string>();
  return links.filter(({ url }) => {
    if (seen.has(url)) return false;
    seen.add(url);
    return true;
  });
}

// ── Section parsing ──────────────────────────────────────────────────────────

function parseSections(markdown: string): Section[] {
  const lines = markdown.split('\n');
  const sections: Section[] = [];
  let current: { level: number; heading: string; lines: string[] } = {
    level: 0,
    heading: '',
    lines: [],
  };

  const flush = () => {
    const content = current.lines.join('\n').trim();
    if (content || current.heading) {
      sections.push({
        level: current.level,
        heading: current.heading,
        content,
        tokenEstimate: estimateTokens(content),
      });
    }
  };

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,6})\s+(.+)/);
    if (headingMatch) {
      flush();
      current = {
        level: headingMatch[1].length,
        heading: headingMatch[2].trim(),
        lines: [],
      };
    } else {
      current.lines.push(line);
    }
  }
  flush();

  return sections;
}

// ── Table extraction ─────────────────────────────────────────────────────────

function extractTables(html: string): Table[] {
  const $ = cheerio.load(html);
  const tables: Table[] = [];

  $('table').each((_i, tableEl) => {
    const $table = $(tableEl);

    // Find nearest preceding heading
    let heading = '';
    let prev = tableEl.previousSibling as AnyCheerioNode | null;
    while (prev) {
      const name = (prev as CheerioElement).name;
      if (name && /^h[1-6]$/.test(name)) {
        heading = $(prev as Parameters<typeof $>[0]).text().trim();
        break;
      }
      prev = prev.previousSibling as AnyCheerioNode | null;
    }

    const headerCells = $table.find('thead th, thead td, tr:first-child th');
    const headers = headerCells.map((_i, el) => $(el).text().trim()).get();

    const rows: string[][] = [];
    $table.find('tbody tr, tr').each((_i, row) => {
      const cells = $(row).find('td, th').map((_i, el) => $(el).text().trim()).get();
      if (cells.length && cells.join('') !== headers.join('')) {
        rows.push(cells);
      }
    });

    if (headers.length || rows.length) {
      const tableText = [headers.join(' '), ...rows.map((r) => r.join(' '))].join('\n');
      tables.push({ heading, headers, rows, tokenEstimate: estimateTokens(tableText) });
    }
  });

  return tables;
}

// ── Relevance scoring ────────────────────────────────────────────────────────

function scoreSection(section: Section, queryTerms: string[]): number {
  const text = `${section.heading} ${section.content}`.toLowerCase();
  let score = 0;
  for (const term of queryTerms) {
    const count = (text.match(new RegExp(term, 'g')) ?? []).length;
    score += count;
    // Bonus: term appears in heading
    if (section.heading.toLowerCase().includes(term)) score += 3;
  }
  return score;
}

// ── Main extractor ───────────────────────────────────────────────────────────

/**
 * Strip style tags, CSS variables, and inline CSS noise from HTML
 * before passing to Readability. Sites like Reddit inline their entire
 * Tailwind CSS framework in <style> blocks that Readability doesn't remove.
 */
function stripCssNoise(html: string): string {
  // Remove <style> tags and their contents
  let cleaned = html.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
  // Remove <link rel="stylesheet"> tags
  cleaned = cleaned.replace(/<link[^>]+rel=["']stylesheet["'][^>]*\/?>/gi, '');
  // Remove inline style attributes (optional, aggressive)
  cleaned = cleaned.replace(/\sstyle="[^"]*"/gi, '');
  return cleaned;
}

export async function extractContent(
  html: string,
  options: ExtractOptions = {}
): Promise<ExtractedContent> {
  const url = options.url ?? '';

  // Stage 0: Strip CSS noise — Reddit, SPAs, etc. inline massive stylesheets
  const cleanedHtml = stripCssNoise(html);

  // Stage 1: Mozilla Readability — strips nav, ads, sidebars
  const dom = new JSDOM(cleanedHtml, { url: url || 'https://example.com' });
  const reader = new Readability(dom.window.document);
  const article = reader.parse();

  const cleanHtml = article?.content ?? html;
  const title = article?.title ?? dom.window.document.title ?? '';

  // Stage 2: HTML → markdown
  const markdown = td.turndown(cleanHtml);

  // Stage 3: Parse into sections
  const sections = parseSections(markdown);

  // Stage 4: Score sections by relevance if query given
  if (options.query) {
    const terms = options.query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 2);
    for (const s of sections) {
      s.relevanceScore = scoreSection(s, terms);
    }
  }

  // Stage 5: Extract tables + links + metadata from original HTML
  const tables = extractTables(html);
  const links = extractLinks(html, url);
  const metadata = extractMetadata(html);

  // Stage 6: Post-extraction quality check — detect CSS/JS garbage that survived
  let finalMarkdown = markdown;
  const cssGarbageRatio = (finalMarkdown.match(/[.#][\w-]+\{|var\(--[\w-]+\)|[\w-]+:\s*[\d.]+(?:rem|px|em)/g) || []).length;
  if (cssGarbageRatio > 50) {
    // Markdown is still full of CSS — aggressive cleanup
    finalMarkdown = finalMarkdown
      // Remove lines that look like CSS rules
      .replace(/^.*\{[^}]*\}.*$/gm, '')
      // Remove CSS variable references
      .replace(/var\(--[\w-]+\)/g, '')
      // Remove CSS property-value patterns
      .replace(/[\w-]+:\s*[\d.]+(?:rem|px|em|%|vh|vw)[^;\n]*/g, '')
      // Collapse excessive whitespace
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  const tokenEstimate = estimateTokens(finalMarkdown);

  return {
    title,
    url,
    markdown: finalMarkdown,
    sections: parseSections(finalMarkdown),
    tables,
    links,
    metadata,
    tokenEstimate,
  };
}
