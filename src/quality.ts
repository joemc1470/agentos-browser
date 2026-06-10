import type {
  BrowserReceipt,
  ContentQualityReport,
  ExtractedContent,
  PageResult,
  QualitySignal,
} from './types.js';
import { estimateTokens } from './budgeter.js';

interface ReceiptOptions {
  requestedUrl: string;
  page?: PageResult;
  content: ExtractedContent;
  cacheHit?: boolean;
  cachedAt?: number;
  query?: string;
  outputText?: string;
}

const BOILERPLATE_PATTERNS = [
  /subscribe to (our|the) .{0,40}newsletter/i,
  /by submitting, i agree/i,
  /cookie policy/i,
  /privacy statement/i,
  /sign up/i,
  /log in/i,
];

function push(signals: QualitySignal[], name: string, level: QualitySignal['level'], detail: string): void {
  signals.push({ name, level, detail });
}

function queryCoverage(content: ExtractedContent, query?: string): number | null {
  if (!query) return null;
  const terms = query
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 2);
  if (terms.length === 0) return null;
  const haystack = (content.title + '\n' + content.markdown).toLowerCase();
  const hits = terms.filter((term) => haystack.includes(term)).length;
  return hits / terms.length;
}

export function assessContentQuality(
  content: ExtractedContent,
  opts: { query?: string } = {},
): ContentQualityReport {
  let score = 1;
  const signals: QualitySignal[] = [];

  if (content.tokenEstimate < 80) {
    score -= 0.25;
    push(signals, 'content_short', 'warning', 'Only ' + content.tokenEstimate + ' tokens extracted.');
  }

  if (content.sections.length === 0) {
    score -= 0.2;
    push(signals, 'no_sections', 'warning', 'No parseable content sections were extracted.');
  }

  if (/javascript is not available/i.test(content.markdown) && /enable javascript/i.test(content.markdown)) {
    score -= 0.75;
    push(
      signals,
      'javascript_required_fallback',
      'error',
      'The page returned a JavaScript-required fallback instead of target content.',
    );
  }

  if (/new to x\?/i.test(content.markdown) && /sign up/i.test(content.markdown) && /create account/i.test(content.markdown)) {
    score -= 0.65;
    push(
      signals,
      'auth_signup_wall',
      'error',
      'The page returned an X signup/auth wall instead of target content.',
    );
  }

  if (/something went wrong/i.test(content.markdown) && /privacy related extensions/i.test(content.markdown)) {
    score -= 0.7;
    push(
      signals,
      'x_error_fallback',
      'error',
      'X returned an error/fallback page instead of target content.',
    );
  }

  const boilerplateHits = BOILERPLATE_PATTERNS.filter((pattern) => pattern.test(content.markdown));
  if (boilerplateHits.length >= 2) {
    score -= 0.3;
    push(signals, 'boilerplate_heavy', 'warning', 'Extracted text contains multiple boilerplate markers.');
  }

  if (content.links.length > 20 && content.tokenEstimate < 250) {
    score -= 0.25;
    push(
      signals,
      'link_text_mismatch',
      'warning',
      'Page exposed ' + content.links.length + ' links but only ' + content.tokenEstimate + ' body tokens.',
    );
  }

  if (content.recipe) {
    score += 0.15;
    push(signals, 'domain_recipe_applied', 'info', 'Applied recipe: ' + content.recipe + '.');
  }

  for (const warning of content.recipeWarnings ?? []) {
    const level = warning.includes('not_enough') ? 'warning' : 'info';
    push(signals, warning, level, warning.replace(/_/g, ' '));
  }

  const coverage = queryCoverage(content, opts.query);
  if (coverage !== null && coverage < 0.34) {
    score -= 0.2;
    push(signals, 'query_low_match', 'warning', 'Only ' + Math.round(coverage * 100) + '% of query terms appeared in extracted content.');
  }

  score = Math.max(0, Math.min(1, Math.round(score * 100) / 100));
  const status = score >= 0.75 ? 'green' : score >= 0.45 ? 'yellow' : 'red';
  return { score, status, signals };
}

export function buildBrowserReceipt(opts: ReceiptOptions): BrowserReceipt {
  const quality = assessContentQuality(opts.content, { query: opts.query });
  opts.content.quality = quality;
  const page = opts.page;
  const outputTokens = opts.outputText ? estimateTokens(opts.outputText) : undefined;
  const warnings = quality.signals
    .filter((signal) => signal.level !== 'info')
    .map((signal) => signal.name);

  return {
    requestedUrl: opts.requestedUrl,
    finalUrl: page?.url ?? opts.content.url,
    status: page?.status ?? null,
    fetchMethod: page?.fetchMethod ?? 'cache',
    via: page?.via ?? (opts.cacheHit ? 'cache' : undefined),
    escalationReason: page?.escalationReason ?? null,
    contentType: page?.contentType,
    fetchedAt: page?.fetchedAt?.toISOString?.() ?? new Date().toISOString(),
    cacheHit: opts.cacheHit ?? false,
    cacheAgeMs: opts.cachedAt ? Date.now() - opts.cachedAt : undefined,
    rawTokens: opts.content.tokenEstimate,
    outputTokens,
    sectionCount: opts.content.sections.length,
    linkCount: opts.content.links.length,
    tableCount: opts.content.tables.length,
    quality,
    warnings,
  };
}

export function formatReceipt(receipt: BrowserReceipt): string {
  const warn = receipt.warnings.length ? receipt.warnings.join(', ') : 'none';
  let cache = 'fresh';
  if (receipt.cacheHit) {
    cache = 'cache hit';
    if (receipt.cacheAgeMs !== undefined) {
      cache += ' age=' + Math.round(receipt.cacheAgeMs / 1000) + 's';
    }
  }
  const tokens = 'Tokens: raw ' + receipt.rawTokens + (receipt.outputTokens !== undefined ? ', output ' + receipt.outputTokens : '');
  return [
    '---',
    '',
    'AgentOS Browser receipt',
    'URL: ' + receipt.finalUrl,
    'Method: ' + receipt.fetchMethod
      + (receipt.via ? ' (via ' + receipt.via + ')' : '')
      + (receipt.escalationReason ? ' [escalated: ' + receipt.escalationReason + ']' : '')
      + ' | Status: ' + (receipt.status ?? 'cache') + ' | ' + cache,
    'Quality: ' + receipt.quality.status + ' (' + receipt.quality.score + ') | Warnings: ' + warn,
    tokens,
  ].join('\n');
}
