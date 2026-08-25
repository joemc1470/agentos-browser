/**
 * estimateTokens: real cl100k_base tiktoken for normal strings, a
 * length/4 heuristic fast-path above 500k chars.
 *
 * smartTruncate / budgetContent: sentence-boundary truncation that respects
 * a token budget. smartTruncate is exported as a test seam (was module-
 * private) so the truncation contract is pinned directly rather than only
 * observed obliquely through budgetContent's section-assembly logic.
 */
import { expect, test } from "bun:test";
import { budgetContent, estimateTokens, smartTruncate } from "./budgeter.ts";
import type { ExtractedContent, Section } from "./types.ts";

// ── estimateTokens ───────────────────────────────────────────────────────────

test("estimateTokens('') is 0", () => {
  expect(estimateTokens("")).toBe(0);
});

test("estimateTokens uses the real tokenizer, not a length/4 heuristic, for normal strings", () => {
  const text = "The quick brown fox jumps over the lazy dog.";
  // Ground truth verified independently against js-tiktoken's cl100k_base
  // encoder (encodingForModel('gpt-4')) directly: 10 tokens.
  const heuristic = Math.ceil(text.length / 4); // 44 chars -> 11
  expect(heuristic).toBe(11);
  expect(estimateTokens(text)).toBe(10);
  expect(estimateTokens(text)).not.toBe(heuristic);
});

test("estimateTokens: a second known string also matches real-tokenizer ground truth, not the heuristic", () => {
  const text = "antidisestablishmentarianism";
  expect(Math.ceil(text.length / 4)).toBe(7);
  expect(estimateTokens(text)).toBe(6);
});

test("estimateTokens falls back to the ceil(len/4) heuristic for strings over 500k chars", () => {
  const big = "The quick brown fox jumps over the lazy dog. ".repeat(20_000); // ~940k chars
  expect(big.length).toBeGreaterThan(500_000);
  expect(estimateTokens(big)).toBe(Math.ceil(big.length / 4));
});

// ── smartTruncate ────────────────────────────────────────────────────────────

test("smartTruncate returns text unchanged when it already fits the budget", () => {
  const text = "short text well within budget";
  expect(smartTruncate(text, 100)).toBe(text);
});

test("smartTruncate cuts at the last sentence boundary at/before the token budget, and marks truncation", () => {
  const text = "One. Two. Three. Four five six seven eight nine ten eleven twelve thirteen fourteen fifteen.";
  const result = smartTruncate(text, 5);
  expect(result).toBe("One. Two. Three.\n\n*[content truncated to fit token budget]*");
  expect(estimateTokens(text)).toBeGreaterThan(5); // sanity: input really did need truncating
});

test("smartTruncate hard-cuts at the char budget when no sentence boundary exists", () => {
  const noPunctuation = "a".repeat(60);
  const result = smartTruncate(noPunctuation, 5); // maxChars = 20, hard cut at 21 chars (no boundary found)
  expect(result).toBe("a".repeat(21) + "\n\n*[content truncated to fit token budget]*");
  // The run of 'a's itself was genuinely cut short, even though the marker
  // text makes the final string longer than a naive slice would be.
  expect(result).not.toContain("a".repeat(22));
});

// ── budgetContent ────────────────────────────────────────────────────────────

function section(partial: Partial<Section> & Pick<Section, "content">): Section {
  return { level: 0, heading: "", tokenEstimate: estimateTokens(partial.content), ...partial };
}

function content(overrides: Partial<ExtractedContent> & Pick<ExtractedContent, "sections">): ExtractedContent {
  const markdown = overrides.markdown ?? overrides.sections.map((s) => (s.heading ? `## ${s.heading}\n\n${s.content}` : s.content)).join("\n\n");
  return {
    title: "Test Article",
    url: "https://example.com/test-article",
    markdown,
    tables: [],
    links: [],
    metadata: {},
    tokenEstimate: estimateTokens(markdown),
    ...overrides,
    markdown,
  };
}

test("budgetContent returns the full markdown verbatim when it already fits the budget", () => {
  const c = content({ sections: [section({ content: "Short content that easily fits." })] });
  expect(budgetContent(c, 10_000)).toBe(c.markdown);
});

test("budgetContent always includes a header block (title + URL)", () => {
  const big = section({ heading: "Big", content: "word ".repeat(2000).trim() });
  const c = content({ sections: [big] });
  const out = budgetContent(c, 60);
  expect(out).toContain("# Test Article");
  expect(out).toContain("URL: https://example.com/test-article");
});

test("budgetContent: an extremely tight budget (smaller than the header) truncates even the header", () => {
  const big = section({ heading: "Big", content: "word ".repeat(2000).trim() });
  const c = content({
    sections: [big],
    metadata: { description: "A short test description that adds header length." },
  });
  const out = budgetContent(c, 8);
  expect(out).toContain("*[content truncated to fit token budget]*");
  expect(out).not.toContain("URL:"); // budget ran out before the header finished
});

test("budgetContent truncates an oversized section and respects the token budget within a reasonable margin", () => {
  const big = section({ heading: "Big", content: "The wolf ran through the forest at night. ".repeat(200).trim() });
  const c = content({ sections: [big] });
  const maxTokens = 100;
  const out = budgetContent(c, maxTokens);

  expect(out).not.toBe(c.markdown);
  expect(out.length).toBeLessThan(c.markdown.length);
  expect(out).toContain("*[content truncated to fit token budget]*");
  // Generous margin: the marker text and join newlines add a handful of
  // tokens on top of the budgeted section content, but output must stay
  // in the same ballpark as the requested budget, not silently return
  // everything.
  expect(estimateTokens(out)).toBeLessThan(maxTokens + 20);
});

test("budgetContent (query mode): higher-relevance sections are emitted before lower-relevance ones", () => {
  const intro = section({ content: "Intro paragraph with context." });
  const alpha = section({ heading: "Alpha Section", content: "Alpha detail text here.", relevanceScore: 1 });
  const beta = section({ heading: "Beta Section", content: "Beta detail text here.", relevanceScore: 9 });
  // tokenEstimate is deliberately set above maxTokens below so budgetContent
  // is forced through its section-reassembly path instead of taking the
  // "already fits, return markdown verbatim" early return (which would
  // return the sections in their original, unsorted order and never
  // exercise the relevance sort at all). The real per-section content is
  // still tiny, so everything comfortably fits inside the reassembly path.
  const c = content({ sections: [intro, alpha, beta], tokenEstimate: 999_999 });

  const out = budgetContent(c, 5_000);
  expect(out).toContain("Alpha Section");
  expect(out).toContain("Beta Section");
  expect(out.indexOf("Beta Section")).toBeLessThan(out.indexOf("Alpha Section"));
  // Intro (no relevanceScore) stays pinned first regardless of relevance ordering
  expect(out.indexOf("Intro paragraph")).toBeLessThan(out.indexOf("Beta Section"));
});

test("budgetContent appends tables when section budget is exhausted but table budget remains", () => {
  const small = section({ content: "Small intro." });
  // Same forced-reassembly trick as above: inflate tokenEstimate so the
  // early "fits verbatim" return (which never looks at content.tables at
  // all) is bypassed.
  const c = content({
    sections: [small],
    tokenEstimate: 999_999,
    tables: [
      {
        heading: "Stats",
        headers: ["A", "B"],
        rows: [["1", "2"]],
        tokenEstimate: estimateTokens("A B\n1 2"),
      },
    ],
  });
  const out = budgetContent(c, 5_000);
  expect(out).toContain("| A | B |");
  expect(out).toContain("| 1 | 2 |");
});
