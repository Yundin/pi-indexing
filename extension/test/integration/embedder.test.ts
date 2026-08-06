// codebase-indexing spec: embeddings via OpenRouter — batching, token limits,
// retry on 429/5xx, base64 decoding — against a local mock server.
import { test, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { OpenRouterEmbedder } from "../../worker/embedder.ts"
import { startMockOpenRouter, type MockOpenRouter } from "../helpers/mock-openrouter.ts"
import { runWithFakeTime } from "../helpers/fake-clock.ts"
import { MAX_ITEM_TOKENS } from "../../worker/constants.ts"

const MODELS = new Map<string, number>() // model -> dim
const modelRequests: string[] = []

async function withMock(options: Parameters<typeof startMockOpenRouter>[0], fn: (mock: MockOpenRouter) => Promise<void>) {
  const prev = process.env.PI_EMBEDDING_BASE_URL
  const mock = await startMockOpenRouter(options)
  process.env.PI_EMBEDDING_BASE_URL = mock.url
  try {
    await fn(mock)
  } finally {
    if (prev === undefined) delete process.env.PI_EMBEDDING_BASE_URL
    else process.env.PI_EMBEDDING_BASE_URL = prev
    await mock.close()
  }
}

function embedder(apiKey = "test-key", model?: string) {
  return new OpenRouterEmbedder(apiKey, model)
}

beforeEach(() => modelRequests.length = 0)
afterEach(() => modelRequests.length = 0)

test("embeds texts in multiple token-bounded batches", async () => {
  await withMock({}, async (mock) => {
    // ~7500 tokens each; 14 items ≈ 105k tokens > MAX_BATCH_TOKENS → 2 requests
    const texts = Array.from({ length: 14 }, (_, i) => "a".repeat(30000) + " segment " + i)
    const e = embedder()
    const { embeddings } = await e.createEmbeddings(texts)
    assert.equal(embeddings.length, 14)
    assert.ok(mock.requestCount() >= 2, `expected >=2 batch requests, got ${mock.requestCount()}`)
    for (const vec of embeddings) {
      assert.equal(vec.length, 1024)
    }
  })
})

test("single batch when texts fit", async () => {
  await withMock({}, async (mock) => {
    const e = embedder()
    const { embeddings } = await e.createEmbeddings(["one", "two", "three"])
    assert.equal(embeddings.length, 3)
    assert.equal(mock.requestCount(), 1)
  })
})

test("items above the token limit throw instead of silently shifting indices", async () => {
  await withMock({}, async (mock) => {
    const e = embedder()
    const huge = "x".repeat(MAX_ITEM_TOKENS * 4 + 10)
    // Skipping the oversized text would silently shift every subsequent
    // embedding onto the wrong caller block — fail loudly instead.
    await assert.rejects(() => e.createEmbeddings(["short text", huge]), /exceeds the embedding token limit/)
    assert.equal(mock.requestCount(), 0) // nothing was sent
  })
})

test("retries on 429 with exponential backoff, then succeeds", async () => {
  await withMock({ rateLimitAttempts: 2 }, async (mock) => {
    const e = embedder()
    // The retry sleeps (client backoff + embedder's own) are real time sinks;
    // advance a fake clock instead of waiting them out.
    const { embeddings } = await runWithFakeTime(() => e.createEmbeddings(["rate limited request text"]))
    assert.equal(embeddings.length, 1)
    assert.ok(mock.requestCount() >= 3, `expected retries, got ${mock.requestCount()} requests`)
  })
})

test("retries on 5xx, then succeeds", async () => {
  await withMock({ serverErrorAttempts: 1 }, async (mock) => {
    const e = embedder()
    const { embeddings } = await runWithFakeTime(() => e.createEmbeddings(["server error text here"]))
    assert.equal(embeddings.length, 1)
    assert.ok(mock.requestCount() >= 2)
  })
})

test("gives up after max retries and surfaces an error", async () => {
  await withMock({ rateLimitAttempts: 99 }, async () => {
    const e = embedder()
    // Was ~17s of real backoff (2x 5s outer sleeps + client internal retries);
    // under the fake clock the whole retry ladder is advanced in milliseconds.
    await assert.rejects(
      () => runWithFakeTime(() => e.createEmbeddings(["always rate limited"])),
      /failed after/,
    )
  })
})

test("decodes base64-encoded embeddings", async () => {
  await withMock({ base64: true }, async (mock) => {
    const e = embedder()
    const { embeddings } = await e.createEmbeddings(["base64 encoded embedding text"])
    assert.equal(embeddings.length, 1)
    assert.equal(embeddings[0].length, 1024)
    for (const v of embeddings[0]) assert.ok(Number.isFinite(v))
  })
})

test("passes the configured model through to the API", async () => {
  await withMock({ onRequest: (body) => modelRequests.push(body.model ?? "") }, async () => {
    const e = embedder("k", "perplexity/pplx-embed-v1-0.6b")
    await e.createEmbeddings(["model check"])
    assert.ok(modelRequests.every((m) => m === "perplexity/pplx-embed-v1-0.6b"))
  })
})

test("sends input_type and dimensions on every request", async () => {
  const seen: Array<{ input_type?: string; dimensions?: number }> = []
  await withMock({ onRequest: (body) => seen.push({ input_type: body.input_type, dimensions: body.dimensions }) }, async () => {
    const e = embedder()
    await e.createEmbeddings(["document text"])
    await e.createEmbeddings(["query text"], { inputType: "search_query" })
    await e.createEmbeddings(["document text"], { inputType: "search_document" })
  })
  assert.equal(seen.length, 3)
  assert.equal(seen[0].input_type, "search_document") // default for indexing
  assert.equal(seen[0].dimensions, 1024) // default dimension
  assert.equal(seen[1].input_type, "search_query")
  assert.equal(seen[2].input_type, "search_document")
})

test("validateConfiguration reports success against a healthy endpoint", async () => {
  await withMock({}, async () => {
    const result = await embedder().validateConfiguration()
    assert.equal(result.valid, true)
  })
})

test("throws when no API key is provided", () => {
  assert.throws(() => new OpenRouterEmbedder(""), /API key is required/)
})
