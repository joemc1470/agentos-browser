/**
 * LLM extraction parsing (browse_extract's fallback path in BrowserAPI.extract()).
 *
 * tryLLMExtraction and validateAgainstSchema were module-private; both are
 * exported as test seams (no behavior change) so this suite can exercise
 * JSON response parsing, the schema-mismatch corrective-retry loop, and the
 * no-LLM-configured raw-content fallback directly, via a stubbed
 * globalThis.fetch — mirroring agentos-browser-mcp/src/browser.test.ts's
 * pattern. BrowserAPI.extract() itself is NOT tested here: it requires a
 * real playwright page, which this suite must not launch.
 *
 * No real network calls: every test stubs globalThis.fetch and restores the
 * original in afterEach.
 */
import { afterEach, expect, test } from "bun:test";
import { tryLLMExtraction, validateAgainstSchema } from "./browser-api.ts";

const realFetch = globalThis.fetch;

interface Call {
  url: string;
  body: any;
  signal?: AbortSignal;
}

let calls: Call[] = [];

/** Stub globalThis.fetch to serve queued Responses in order, recording each call. */
function stubFetch(responses: Array<() => Response>) {
  calls = [];
  const queue = [...responses];
  globalThis.fetch = (async (input: any, init?: any) => {
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ url: String(input), body, signal: init?.signal ?? undefined });
    const next = queue.shift();
    if (!next) throw new Error("stubFetch: no queued response left for call " + calls.length);
    return next();
  }) as typeof fetch;
}

function chatResponse(content: string, status = 200): () => Response {
  return () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status });
}

afterEach(() => {
  globalThis.fetch = realFetch;
  calls = [];
  delete process.env.LLM_URL;
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.LLM_MODEL;
});

// ── No LLM configured: raw-content fallback, no network call ───────────────

test("no LLM configured: returns the raw markdown with a note, and never calls fetch", async () => {
  stubFetch([]);
  const result: any = await tryLLMExtraction("raw markdown here", "find the price");

  expect(calls.length).toBe(0);
  expect(result.raw).toBe("raw markdown here");
  expect(result.query).toBe("find the price");
  expect(result.note).toContain("No LLM configured");
});

// ── Local LLM JSON parsing (no schema) ──────────────────────────────────────

test("local LLM (LLM_URL set): parses a direct JSON response and returns it as-is when no schema given", async () => {
  process.env.LLM_URL = "http://fake-llm.invalid:9999";
  stubFetch([chatResponse('{"price": 42, "name": "Widget"}')]);

  const result = await tryLLMExtraction("markdown with a widget priced at $42", "extract price and name");

  expect(result).toEqual({ price: 42, name: "Widget" });
  expect(calls.length).toBe(1);
  expect(calls[0].url).toBe("http://fake-llm.invalid:9999/v1/chat/completions");
});

test("local LLM: JSON wrapped in a markdown code fence is still recovered", async () => {
  process.env.LLM_URL = "http://fake-llm.invalid:9999";
  stubFetch([chatResponse('Sure, here you go:\n```json\n{"a":1}\n```')]);

  const result = await tryLLMExtraction("md", "q");

  expect(result).toEqual({ a: 1 });
});

test("local LLM: totally unparseable content falls back to {raw: content}", async () => {
  process.env.LLM_URL = "http://fake-llm.invalid:9999";
  stubFetch([chatResponse("not json at all, sorry")]);

  const result = await tryLLMExtraction("md", "q");

  expect(result).toEqual({ raw: "not json at all, sorry" });
});

// ── Schema enforcement + corrective retry ───────────────────────────────────

const PRICE_SCHEMA = {
  type: "object",
  properties: { price: { type: "number" } },
  required: ["price"],
};

test("schema mismatch triggers exactly one corrective retry, and adopts the retry when it's strictly better", async () => {
  process.env.LLM_URL = "http://fake-llm.invalid:9999";
  stubFetch([
    chatResponse('{"name":"Widget"}'), // missing required "price"
    chatResponse('{"price": 42}'), // retry: now valid
  ]);

  const result = await tryLLMExtraction("md", "q", PRICE_SCHEMA);

  expect(calls.length).toBe(2);
  expect(result).toEqual({ data: { price: 42 }, schemaValid: true });
  // The retry prompt must actually embed the validation failure, not just resend the original prompt
  const retryPrompt = calls[1].body.messages[0].content as string;
  expect(retryPrompt).toContain("did NOT match the schema");
  expect(retryPrompt).toContain('missing required "price"');
});

test("schema mismatch persisting after retry: returns the FIRST attempt's data (not adopted) with schemaValid:false", async () => {
  process.env.LLM_URL = "http://fake-llm.invalid:9999";
  stubFetch([
    chatResponse('{"name":"Widget"}'), // missing "price"
    chatResponse('{"name":"WidgetV2"}'), // retry: still missing "price", not strictly better
  ]);

  const result: any = await tryLLMExtraction("md", "q", PRICE_SCHEMA);

  expect(calls.length).toBe(2);
  expect(result.schemaValid).toBe(false);
  // Retry only replaces the result when it has STRICTLY fewer errors than the
  // first attempt; here both attempts have exactly 1 error, so the first
  // attempt's data is what's returned.
  expect(result.data).toEqual({ name: "Widget" });
  expect(result.schemaErrors).toEqual(['$: missing required "price"']);
});

test("schema mismatch: does not retry a second time even if the retry itself throws", async () => {
  process.env.LLM_URL = "http://fake-llm.invalid:9999";
  calls = [];
  const queue = [chatResponse('{"name":"Widget"}')];
  globalThis.fetch = (async (input: any, init?: any) => {
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ url: String(input), body, signal: init?.signal ?? undefined });
    const next = queue.shift();
    if (!next) throw new Error("network down");
    return next();
  }) as typeof fetch;

  const result: any = await tryLLMExtraction("md", "q", PRICE_SCHEMA);

  expect(calls.length).toBe(2); // initial + one retry attempt (which threw and was swallowed)
  expect(result.schemaValid).toBe(false);
  expect(result.data).toEqual({ name: "Widget" }); // first attempt kept since retry failed
});

// ── LLM call failure -> raw-content fallback (not a schema failure) ────────

test("LLM backend failure (e.g. 500) falls back to raw content with an explanatory note", async () => {
  process.env.LLM_URL = "http://fake-llm.invalid:9999";
  stubFetch([chatResponse("ignored", 500)]);

  const result: any = await tryLLMExtraction("raw content here", "q2");

  expect(result.raw).toBe("raw content here");
  expect(result.query).toBe("q2");
  expect(result.note).toContain("LLM extraction failed");
  expect(result.note).toContain("500");
});

// ── validateAgainstSchema (direct unit tests) ───────────────────────────────

test("every LLM call carries an abort signal (bounded — a wedged backend can't stall past the wrapper)", async () => {
  process.env.LLM_URL = "http://stub-llm.test";
  try {
    stubFetch([chatResponse('{"a":1}')]);
    await tryLLMExtraction("content here.", "get a");
    expect(calls.length).toBe(1);
    expect(calls[0].signal).toBeInstanceOf(AbortSignal);
  } finally {
    delete process.env.LLM_URL;
  }
});

test("extract input is token-budgeted at a sentence boundary (LLM_EXTRACT_TOKENS), not a blind char slice", async () => {
  process.env.LLM_URL = "http://stub-llm.test";
  // Budget of 60 tokens: the early sentences fit, the tail sentinel must not.
  process.env.LLM_EXTRACT_TOKENS = "60";
  try {
    const early = "The opening sentence carries the headline fact. ";
    const filler = "This filler sentence pads the document with more words to spend the budget. ".repeat(30);
    const content = early + filler + "ZZTAILSENTINELZZ is only in the final sentence.";

    stubFetch([chatResponse('{"a":1}')]);
    await tryLLMExtraction(content, "get a");
    const prompt: string = calls[0].body.messages[0].content;
    expect(prompt).toContain("The opening sentence carries the headline fact.");
    expect(prompt).not.toContain("ZZTAILSENTINELZZ");
    // Truncation is explicit, not silent: smartTruncate appends a marker so
    // the model knows the page was cut — and the text right before that
    // marker ends on a sentence boundary, not mid-word.
    expect(prompt).toContain("*[content truncated to fit token budget]*");
    const beforeMarker = prompt.split("*[content truncated")[0].trimEnd();
    expect(beforeMarker).toMatch(/[.!?]$/);

    // And with a generous budget the tail IS present — proving the cap is
    // what excluded it, not some unrelated filtering.
    process.env.LLM_EXTRACT_TOKENS = "50000";
    stubFetch([chatResponse('{"a":1}')]);
    await tryLLMExtraction(content, "get a");
    expect(calls[0].body.messages[0].content).toContain("ZZTAILSENTINELZZ");
  } finally {
    delete process.env.LLM_URL;
    delete process.env.LLM_EXTRACT_TOKENS;
  }
});

test("validateAgainstSchema: flags a top-level type mismatch and does not cascade into properties", () => {
  const errors = validateAgainstSchema(42, { type: "string" });
  expect(errors).toEqual(["$: expected string, got number"]);
});

test("validateAgainstSchema: flags a missing required property", () => {
  const errors = validateAgainstSchema({}, { type: "object", required: ["x"] });
  expect(errors).toEqual(['$: missing required "x"']);
});

test("validateAgainstSchema: validates nested object properties with a path-qualified error", () => {
  const errors = validateAgainstSchema(
    { a: { b: "not a number" } },
    { type: "object", properties: { a: { type: "object", properties: { b: { type: "number" } } } } }
  );
  expect(errors).toEqual(["$.a.b: expected number, got string"]);
});

test("validateAgainstSchema: validates array items with index-qualified errors", () => {
  const errors = validateAgainstSchema([1, "x", 3], { type: "array", items: { type: "number" } });
  expect(errors).toEqual(["$[1]: expected number, got string"]);
});

test("validateAgainstSchema: a fully conforming value produces no errors", () => {
  const errors = validateAgainstSchema(
    { x: 1 },
    { type: "object", required: ["x"], properties: { x: { type: "number" } } }
  );
  expect(errors).toEqual([]);
});
