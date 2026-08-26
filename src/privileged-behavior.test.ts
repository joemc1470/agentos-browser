import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { buildBrowserReceipt } from './quality.ts';
import { budgetContent, estimateTokens } from './budgeter.ts';
import { benefitsFromAuth, fetchPage, isKnownSPA } from './fetcher.ts';
import { getProfileDir } from './profile.ts';
import { SessionManager } from './session.ts';
import type { ExtractedContent } from './types.ts';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

function content(markdown = 'A useful public page with stable content.'): ExtractedContent {
  return {
    title: 'Fixture',
    url: 'https://public.example.test/page',
    markdown,
    sections: [{ level: 1, heading: 'Body', content: markdown, tokenEstimate: estimateTokens(markdown) }],
    tables: [],
    links: [],
    metadata: {},
    tokenEstimate: estimateTokens(markdown),
  };
}

test('URL classification: public domains stay off auth routing; authenticated domains are recognized', () => {
  expect(benefitsFromAuth('https://example.com/account')).toBe(false);
  expect(benefitsFromAuth('https://github.com/org/private-repo')).toBe(true);
  expect(isKnownSPA('https://private.example.test/app')).toBe(false);
  expect(isKnownSPA('https://app.slack.com/client/T000/C000')).toBe(true);
});

test('budget enforcement never returns oversized source content', () => {
  const page = content('Sentence one. '.repeat(300));
  const output = budgetContent(page, 150);
  expect(output).toContain('*[content truncated to fit token budget]*');
  expect(estimateTokens(output)).toBeLessThan(180);
});

test('browser receipt records the actual backend method, route, status, and output budget', () => {
  const page = {
    url: 'https://public.example.test/final',
    html: '<html><body>fixture</body></html>',
    title: 'Fixture',
    status: 200,
    contentType: 'text/html',
    fetchedAt: new Date('2026-08-26T12:00:00.000Z'),
    fetchMethod: 'fetch' as const,
    via: 'fetch' as const,
    escalationReason: null,
  };
  const receipt = buildBrowserReceipt({ requestedUrl: 'https://public.example.test', page, content: content(), outputText: 'short output' });
  expect(receipt.finalUrl).toBe(page.url);
  expect(receipt.status).toBe(200);
  expect(receipt.fetchMethod).toBe('fetch');
  expect(receipt.via).toBe('fetch');
  expect(receipt.outputTokens).toBe(2);
  expect(receipt.cacheHit).toBe(false);
});

test('fetch timeout aborts the fake backend and does not retry after the budget expires', async () => {
  let calls = 0;
  let aborted = false;
  globalThis.fetch = ((_: RequestInfo | URL, init?: RequestInit) => {
    calls++;
    const signal = init?.signal as AbortSignal;
    return new Promise<Response>((_, reject) => {
      signal.addEventListener('abort', () => {
        aborted = true;
        reject(new DOMException('timed out', 'AbortError'));
      }, { once: true });
    });
  }) as typeof fetch;

  await expect(fetchPage('https://offline.example.test/slow', { noPlaywright: true, timeout: 10, maxRetries: 0 })).rejects.toThrow();
  expect(calls).toBe(1);
  expect(aborted).toBe(true);
});

test('named sessions are isolated and profile names cannot escape their profile root', () => {
  const root = mkdtempSync(join(import.meta.dir, '.session-test-'));
  try {
    const first = new SessionManager({ rootDir: root });
    const second = new SessionManager({ rootDir: root });
    first.setCookies('alpha', [{ name: 'sid', value: 'a', domain: 'example.test', path: '/' }]);
    second.setCookies('beta', [{ name: 'sid', value: 'b', domain: 'example.test', path: '/' }]);
    expect(first.getCookies('alpha')[0]?.value).toBe('a');
    expect(first.getCookies('beta')[0]?.value).toBe('b');
    expect(getProfileDir('../real-chrome')).toMatch(/profiles\/.._real-chrome$/);
    expect(getProfileDir('user profile')).toMatch(/profiles\/user_profile$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The TinyFish/hosted-provider fallback decision function is not present in
// this checkout; this suite intentionally does not invent or bypass that gate.
