// Regression test for the batch-queue poisoning bug in directory-scanner:
// when one batch permanently fails (retry exhaustion), `batchPromiseChain`
// stays rejected and every subsequently queued batch is silently dropped
// (`.then()` on a rejected chain never runs the handler). The scan then
// reports "Complete" while the index is silently truncated.
//
// Desired behavior: a failing batch must not poison the whole scan — later
// batches are still embedded/upserted, and the failure surfaces as an Error
// status instead of a false "Complete". The failing batch is identified by
// content (failTextSubstring) rather than by request index, so the property
// holds regardless of the embedding concurrency the scan runs with.
import { test } from "node:test"
import assert from "node:assert/strict"
import { WorkerHarness } from "../helpers/worker-harness.ts"
import { createProject, makeInit } from "../helpers/fixtures.ts"
import { startMockOpenRouter } from "../helpers/mock-openrouter.ts"

async function withEnvMock(fn: (mock: { url: string; requestCount: () => number }) => Promise<void>) {
  // Any request whose input contains the marker fails with 401: the batch
  // carrying fn0 (whatever its position in the queue) fails permanently —
  // every one of its retry attempts is rejected — while all other batches
  // succeed on their first attempt.
  const mock = await startMockOpenRouter({ failTextSubstring: "poisonedBatch", failStatus: 401 })
  const prev = process.env.PI_EMBEDDING_BASE_URL
  process.env.PI_EMBEDDING_BASE_URL = mock.url
  try {
    await fn(mock)
  } finally {
    if (prev === undefined) delete process.env.PI_EMBEDDING_BASE_URL
    else process.env.PI_EMBEDDING_BASE_URL = prev
    await mock.close()
  }
}

// 4 files x 6 functions = 24 blocks; with embeddingBatchSize=10 that's 3
// queued batches (10 + 10 + 4). fn0 carries the failure marker, so exactly
// one of those batches fails permanently; the other two must still be
// attempted (1 request each, plus the 3 failed attempts of the marker batch,
// plus validation: 1 + 3 + 2 = 6 requests).
function manyFunctions(): Record<string, string> {
  const files: Record<string, string> = {}
  for (let f = 0; f < 4; f++) {
    let body = ""
    for (let i = 0; i < 6; i++) {
      const n = f * 6 + i
      const marker = f === 0 && i === 0 ? " + poisonedBatch" : ""
      body += `export function fn${n}(a: number, b: number, c: number): number {\n  const acc = a + b * c + ${n};\n  return acc - ${i}${marker};\n}\n\n`
    }
    files[`src/file${f}.ts`] = body
  }
  return files
}

test("a failing batch must not silently truncate the scan or report false Complete", async () => {
  await withEnvMock(async (mock) => {
    const project = await createProject(manyFunctions())
    const worker = WorkerHarness.spawn()
    try {
      const status = await worker.init(project.root, makeInit(project.root, "test-key", { embeddingBatchSize: 10 }))
      assert.notEqual(status.state, "Error", `init should pass validation: ${status.message}`)

      const errored = await worker.waitForState("Error", 20_000)
      assert.ok(errored, `expected Error status after a permanently failing batch, got: ${worker.statusSequence().join(" -> ")}`)

      // The Error status must surface the real cause (the 401), not a generic
      // "something went wrong in batch 1".
      const errStatus = worker.statuses.find((s) => s.state === "Error")
      assert.match(errStatus?.message ?? "", /Last error:.*401/i, `error should name the cause: ${errStatus?.message}`)

      // The marker batch fails on 3 internal attempts (all 401); batches
      // without the marker must still have been attempted. With 3 queued
      // batches that is 1 (validation) + 3 (failed attempts) + 2 (other
      // batches) = 6 requests. Fewer means the later batches were silently
      // dropped.
      const requests = mock.requestCount()
      assert.ok(requests >= 6, `expected later batches to be attempted after the marker batch failed, got only ${requests} requests`)

      const batchFailures = worker.logs.filter((l) => l.level === "error" && l.message.includes("batch failed"))
      assert.ok(batchFailures.length >= 1, `expected a logged batch failure, got ${batchFailures.length}`)
    } finally {
      await worker.terminate()
      await project.cleanup()
    }
  })
})
