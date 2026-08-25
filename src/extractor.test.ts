/**
 * extractContent: HTML -> clean markdown + sections + tables + links + metadata.
 *
 * Fixture is a self-contained article page (nav boilerplate + article body with
 * two named sections + a data table + assorted links). Behavior verified by
 * hand against the real Readability/Turndown/cheerio pipeline (no mocks) before
 * these assertions were written, so the expected values below are ground truth
 * from the actual dependency chain, not guesses.
 *
 * URL is example.com so no domain recipe (recipes.ts) rewrites the output —
 * those only trigger for github.blog/changelog and reddit.com/r/* listings.
 */
import { beforeAll, expect, test } from "bun:test";
import { extractContent } from "./extractor.ts";
import { estimateTokens } from "./budgeter.ts";
import type { ExtractedContent } from "./types.ts";

const FIXTURE_URL = "https://example.com/guides/cats-and-dogs";

const HTML = `<!DOCTYPE html>
<html>
<head><title>The Complete Guide to Cats and Dogs</title>
<meta name="description" content="A field guide comparing cats and dogs as pets.">
<meta name="author" content="Jane Smith">
<meta property="article:published_time" content="2026-01-15">
<meta property="og:site_name" content="Pet Guide Weekly">
</head>
<body>
<nav><a href="/home">Home</a><a href="/about">About</a></nav>
<article>
<h1>The Complete Guide to Cats and Dogs</h1>
<p>This guide compares two of the most popular household pets in the world today, covering everything a new owner needs to know before bringing one home. We look at temperament, cost, and daily care requirements in detail below.</p>
<h2>Cats as Pets</h2>
<p>Cats are independent animals that require moderate daily attention. A typical cat needs feeding twice a day, a clean litter box, and some playtime to stay healthy and happy. Most cats sleep between twelve and sixteen hours a day, which makes them well suited to owners who work long hours away from home.</p>
<p>Veterinary costs for a cat average around six hundred dollars a year when routine checkups and vaccinations are included in the total.</p>
<h2>Dogs as Pets</h2>
<p>Dogs are social animals that need daily walks, consistent training, and much more hands-on attention than cats typically require. A typical dog needs at least one long walk a day plus regular play sessions to stay mentally and physically healthy.</p>
<p>Veterinary costs for a dog average around eleven hundred dollars a year, noticeably higher than a cat due to larger vaccination and preventative care needs.</p>
<h2>Cost Comparison</h2>
<table>
<tr><th>Expense</th><th>Cat (per year)</th><th>Dog (per year)</th></tr>
<tr><td>Food</td><td>$250</td><td>$500</td></tr>
<tr><td>Vet care</td><td>$600</td><td>$1100</td></tr>
<tr><td>Grooming</td><td>$100</td><td>$400</td></tr>
</table>
<p>For more detail see <a href="/breeds/persian">Persian cat breed profile</a> and our <a href="https://external-example.test/dog-breeds">external dog breed directory</a>. Also check <a href="#top">back to top</a> and <a href="javascript:void(0)">this junk link</a> and <a href="/breeds/persian">the persian link again</a>.</p>
</article>
</body>
</html>`;

let withQuery: ExtractedContent;
let withoutQuery: ExtractedContent;

beforeAll(async () => {
  withQuery = await extractContent(HTML, { url: FIXTURE_URL, query: "dog training walks" });
  withoutQuery = await extractContent(HTML, { url: FIXTURE_URL });
});

// ── Title + markdown body ───────────────────────────────────────────────────

test("extracts the article title separately from the body (Readability strips the h1)", () => {
  expect(withoutQuery.title).toBe("The Complete Guide to Cats and Dogs");
  // The h1 duplicate of the title should not appear as a markdown heading in the body
  expect(withoutQuery.markdown).not.toContain("# The Complete Guide to Cats and Dogs");
});

test("markdown body contains the real section content", () => {
  expect(withoutQuery.markdown).toContain("## Cats as Pets");
  expect(withoutQuery.markdown).toContain("## Dogs as Pets");
  expect(withoutQuery.markdown).toContain("independent animals that require moderate daily attention");
  expect(withoutQuery.markdown).toContain("social animals that need daily walks");
});

test("nav boilerplate is stripped from the markdown body by Readability", () => {
  // "Home" / "About" nav links must not survive into the article body text
  expect(withoutQuery.markdown).not.toMatch(/^\s*\[?Home\]?\s*\[?About\]?/m);
});

// ── Metadata ─────────────────────────────────────────────────────────────────

test("extracts page metadata from <meta> tags", () => {
  expect(withoutQuery.metadata.description).toBe("A field guide comparing cats and dogs as pets.");
  expect(withoutQuery.metadata.author).toBe("Jane Smith");
  expect(withoutQuery.metadata.publishedDate).toBe("2026-01-15");
  expect(withoutQuery.metadata.siteName).toBe("Pet Guide Weekly");
  expect(withoutQuery.metadata.ogImage).toBeUndefined();
});

// ── Tables ───────────────────────────────────────────────────────────────────

test("extracts the table with headers, rows, and its nearest preceding heading", () => {
  expect(withoutQuery.tables.length).toBe(1);
  const table = withoutQuery.tables[0];
  expect(table.heading).toBe("Cost Comparison");
  expect(table.headers).toEqual(["Expense", "Cat (per year)", "Dog (per year)"]);
  expect(table.rows).toEqual([
    ["Food", "$250", "$500"],
    ["Vet care", "$600", "$1100"],
    ["Grooming", "$100", "$400"],
  ]);
  expect(table.tokenEstimate).toBeGreaterThan(0);
});

// ── Links ────────────────────────────────────────────────────────────────────

test("link extraction classifies internal vs external and resolves relative URLs", () => {
  const bySite = withoutQuery.links.find((l) => l.url === "https://example.com/home");
  expect(bySite).toBeDefined();
  expect(bySite?.isExternal).toBe(false);

  const external = withoutQuery.links.find((l) => l.url === "https://external-example.test/dog-breeds");
  expect(external).toBeDefined();
  expect(external?.isExternal).toBe(true);
});

test("link extraction excludes anchor-only and javascript: links, and dedupes by URL", () => {
  const urls = withoutQuery.links.map((l) => l.url);
  expect(urls.some((u) => u.includes("#top"))).toBe(false);
  expect(urls.filter((u) => u.startsWith("javascript:")).length).toBe(0);

  // "/breeds/persian" appears twice in the HTML with the same resolved URL — dedup keeps one
  const persianLinks = withoutQuery.links.filter((l) => l.url === "https://example.com/breeds/persian");
  expect(persianLinks.length).toBe(1);
});

// ── Sections ─────────────────────────────────────────────────────────────────

test("parses markdown into sections by heading level", () => {
  const headings = withoutQuery.sections.map((s) => s.heading);
  expect(headings).toEqual(["", "Cats as Pets", "Dogs as Pets", "Cost Comparison"]);
  const dogsSection = withoutQuery.sections.find((s) => s.heading === "Dogs as Pets");
  expect(dogsSection?.level).toBe(2);
  expect(dogsSection?.content).toContain("social animals that need daily walks");
});

// ── BM25 relevance scoring ───────────────────────────────────────────────────

test("relevanceScore is undefined on every section when no query is given", () => {
  expect(withoutQuery.sections.every((s) => s.relevanceScore === undefined)).toBe(true);
});

test("BM25: the section whose content matches the query terms outranks an unrelated section", () => {
  const dogs = withQuery.sections.find((s) => s.heading === "Dogs as Pets");
  const cats = withQuery.sections.find((s) => s.heading === "Cats as Pets");
  expect(dogs?.relevanceScore).toBeGreaterThan(0);
  // "Cats as Pets" shares no tokens with "dog training walks" -> BM25 term score of 0
  expect(cats?.relevanceScore).toBe(0);
  expect(dogs!.relevanceScore!).toBeGreaterThan(cats!.relevanceScore!);
});

// ── Token estimate wiring ────────────────────────────────────────────────────

test("tokenEstimate on the returned content matches estimateTokens(markdown)", () => {
  expect(withoutQuery.tokenEstimate).toBe(estimateTokens(withoutQuery.markdown));
  expect(withoutQuery.tokenEstimate).toBeGreaterThan(0);
});
