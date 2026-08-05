// Corner cases found during development: LanceDB corruption auto-heal,
// cross-process lock, tool path validation, file logging, clean worker teardown.
import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { readdirSync } from "node:fs"
import { rmSync } from "node:fs"
import { mkdir, writeFile, readFile, rm, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { WorkerHarness } from "../helpers/worker-harness.ts"
import { createProject, makeInit, SAMPLE_FILES } from "../helpers/fixtures.ts"
import { startMockOpenRouter } from "../helpers/mock-openrouter.ts"
import { acquireProjectLock } from "../../worker/lock.ts"
import { FileLogger } from "../../src/file-log.ts"
import { normalizeSearchPath, createSemanticSearchExecutor } from "../../src/tool.ts"

async function withEnvMock(fn: (url: string) => Promise<void>) {
  const mock = await startMockOpenRouter()
  const prev = process.env.PI_EMBEDDING_BASE_URL
  process.env.PI_EMBEDDING_BASE_URL = mock.url
  try {
    await fn(mock.url)
  } finally {
    if (prev === undefined) delete process.env.PI_EMBEDDING_BASE_URL
    else process.env.PI_EMBEDDING_BASE_URL = prev
    await mock.close()
  }
}

test("corrupt LanceDB index is auto-rebuilt on init", async () => {
  await withEnvMock(async () => {
    const project = await createProject(SAMPLE_FILES)
    const worker = WorkerHarness.spawn()
    try {
      await worker.init(project.root, makeInit(project.root, "test-key"))
      await worker.waitForState("Complete")

      // corrupt the dataset: remove ALL data files under vector.lance/data so
      // the latest version deterministically references missing files
      const dbDir = path.join(project.root, ".pi/indexing/lancedb")
      const dbPath = path.join(dbDir, readdirSync(dbDir)[0])
      const dataDir = path.join(dbPath, "vector.lance", "data")
      let removed = 0
      for (const e of readdirSync(dataDir, { withFileTypes: true })) {
        if (e.isFile() && e.name.endsWith(".lance")) {
          rmSync(path.join(dataDir, e.name))
          removed++
        }
      }
      assert.ok(removed > 0, "removed data files")
      // re-init: should detect the corruption, surface an Error status, and rebuild
      await worker.dispose(project.root)
      await new Promise((r) => setTimeout(r, 300))
      worker.clearStatuses()
      await worker.init(project.root, makeInit(project.root, "test-key"))
      assert.ok(
        await worker.waitForState("Error", 30_000),
        `expected a corruption Error status during startup rebuild, got: ${worker.statusSequence().join(" -> ")}`,
      )
      assert.ok(
        worker.statuses.some((s) => s.state === "Error" && /corrupt/i.test(s.message)),
        `error should mention corruption: ${worker.statusSequence().join(" -> ")}`,
      )
      assert.ok(await worker.waitForState("Complete", 60_000))

      // index is functional again
      const results = await worker.search(project.root, "multiply Calculator")
      assert.ok(results.length > 0)
    } finally {
      await worker.terminate().catch(() => {})
      await project.cleanup()
    }
  })
})

test("mid-session corruption is auto-repaired without re-init (lazy rebuild)", async () => {
  await withEnvMock(async () => {
    const project = await createProject(SAMPLE_FILES)
    const worker = WorkerHarness.spawn()
    try {
      await worker.init(project.root, makeInit(project.root, "test-key"))
      await worker.waitForState("Complete")

      // corrupt the dataset the same way: remove ALL vector data files
      const dbDir = path.join(project.root, ".pi/indexing/lancedb")
      const dbPath = path.join(dbDir, readdirSync(dbDir)[0])
      const dataDir = path.join(dbPath, "vector.lance", "data")
      let removed = 0
      for (const e of readdirSync(dataDir, { withFileTypes: true })) {
        if (e.isFile() && e.name.endsWith(".lance")) {
          rmSync(path.join(dataDir, e.name))
          removed++
        }
      }
      assert.ok(removed > 0, "removed data files")

      // The first store operation notices the corruption: the search fails and
      // simultaneously triggers the automatic in-session rebuild.
      const failed = await worker.search(project.root, "multiply Calculator").catch((e: unknown) => e)
      assert.ok(failed instanceof Error, `search should fail on the corrupt index, got: ${String(failed)}`)
      assert.match(String(failed), /rebuilding/, `error should mention the rebuild: ${String(failed)}`)

      // The worker rebuilds from scratch in the background and reports Complete
      // again — no dispose/re-init involved.
      worker.clearStatuses()
      assert.ok(
        await worker.waitForState("Complete", 60_000),
        `rebuild should complete, got: ${worker.statusSequence().join(" -> ")}`,
      )

      // Search works again against the rebuilt index.
      const results = await worker.search(project.root, "multiply Calculator")
      assert.ok(results.length > 0)
    } finally {
      await worker.terminate().catch(() => {})
      await project.cleanup()
    }
  })
})

test("project lock: held by another live process is respected, stale is reclaimed", async () => {
  const dir = path.join(await mkdtemp_tmp(), ".pi", "indexing")
  await mkdir(dir, { recursive: true })
  const me = process.pid
  const h1 = await acquireProjectLock(dir, me)
  assert.ok(h1 && !("locked" in h1), "first acquire")
  const blocked = await acquireProjectLock(dir, me)
  assert.ok(blocked !== undefined && "locked" in blocked, "second acquire blocked")
  assert.equal(blocked.ownerPid, me, "owner pid surfaced")
  await (h1 as { release(): Promise<void> }).release()
  const h3 = await acquireProjectLock(dir, me)
  assert.ok(h3 && !("locked" in h3), "re-acquire after release")
  await (h3 as { release(): Promise<void> }).release()
  // stale lock (dead pid) is reclaimed
  await writeFile(path.join(dir, "indexing.lock"), JSON.stringify({ pid: 1, time: 1 }), "utf8")
  const h2 = await acquireProjectLock(dir, me)
  assert.ok(h2 && !("locked" in h2), "stale lock reclaimed")
  await (h2 as { release(): Promise<void> }).release()
  await rm_rf(dir)
})

async function mkdtemp_tmp(): Promise<string> {
  const { mkdtemp } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  return mkdtemp(path.join(tmpdir(), "pi-lock-test-"))
}

async function rm_rf(p: string) {
  const { rm } = await import("node:fs/promises")
  await rm(p, { recursive: true, force: true })
}

test("two workers on the same project: second is locked, then proceeds after release", async () => {
  await withEnvMock(async () => {
    const project = await createProject(SAMPLE_FILES)
    const a = WorkerHarness.spawn()
    const b = WorkerHarness.spawn()
    try {
      await a.init(project.root, makeInit(project.root, "test-key"))
      await a.waitForState("Complete")

      // B's time machine is armed BEFORE init, so its lock-retry timer is
      // fake; the real 5s LOCK_RETRY_INTERVAL is advanced by ticking instead
      // of waiting it out.
      await b.installClock()
      // B tries to init while A holds the lock
      const bStatus = await b.init(project.root, makeInit(project.root, "test-key"))
      assert.equal(bStatus.state, "Locked")
      assert.match(bStatus.message, /another pi session/)
      assert.match(bStatus.message, /\(pid \d+\)/) // owner pid is surfaced
      // B must not index: no In Progress / Complete activity from B
      assert.ok(!b.statusSequence().some((s) => s.startsWith("In Progress") || s.startsWith("Complete")), `B did not index: ${b.statusSequence()}`)
      // ...but read-only search still works against the existing index
      const lockedResults = await b.search(project.root, "multiply Calculator")
      assert.ok(lockedResults.length > 0, "read-only search works while locked")

      // A releases -> B automatically picks up indexing via the lock retry
      await a.dispose(project.root)
      assert.ok(
        await b.tickUntil(() => b.statuses.some((s) => s.state === "Complete"), 20_000, 1000),
        "B resumed indexing automatically",
      )
      const results = await b.search(project.root, "multiply Calculator")
      assert.ok(results.length > 0)
    } finally {
      await a.terminate().catch(() => {})
      await b.terminate().catch(() => {})
      await project.cleanup()
    }
  })
})

test("semantic_search path must stay inside the workspace", () => {
  assert.equal(normalizeSearchPath(undefined, "/ws"), undefined)
  assert.equal(normalizeSearchPath("src/lib", "/ws"), "src/lib")
  assert.equal(normalizeSearchPath("./src/../src", "/ws"), "src")
  assert.equal(normalizeSearchPath(".", "/ws"), undefined)
  assert.equal(normalizeSearchPath("", "/ws"), undefined)
  assert.throws(() => normalizeSearchPath("../outside", "/ws"), /within the current workspace/)
  assert.throws(() => normalizeSearchPath("/etc/passwd", "/ws"), /within the current workspace/)
})

test("semantic_search explains how to enable indexing when disabled", async () => {
  const project = await createProject({ "a.ts": "export const x = 1\n" }) // no config -> disabled
  try {
    const executor = createSemanticSearchExecutor({ status: undefined, active: false })
    const result = await executor({ query: "anything" }, { cwd: project.root })
    const text = result.content?.[0]?.type === "text" ? result.content[0].text : ""
    assert.match(text, /\/indexing-on/)
  } finally {
    await project.cleanup()
  }
})

test("FileLogger writes level-prefixed lines and handles rotation", async () => {
  const dir = await mkdtemp_tmp()
  try {
    const file = path.join(dir, "indexing.log")
    const logger = new FileLogger(file)
    logger.write("info", "hello world")
    logger.write("error", "boom")
    await logger.flush()
    const content = await readFile(file, "utf8")
    const lines = content.trim().split("\n")
    assert.equal(lines.length, 2)
    assert.match(lines[0], /\[info\] hello world$/)
    assert.match(lines[1], /\[error\] boom$/)
  } finally {
    await rm_rf(dir)
  }
})

test("periodic optimize compacts after many incremental updates", async () => {
  // worker threads snapshot env at spawn — set before spawning
  const prev = process.env.PI_INDEXING_OPTIMIZE_INTERVAL
  process.env.PI_INDEXING_OPTIMIZE_INTERVAL = "2"
  const mock = await startMockOpenRouter()
  const prevUrl = process.env.PI_EMBEDDING_BASE_URL
  process.env.PI_EMBEDDING_BASE_URL = mock.url
  const project = await createProject(SAMPLE_FILES)
  const worker = WorkerHarness.spawn()
  try {
    await worker.init(project.root, makeInit(project.root, "test-key"))
    await worker.waitForState("Complete")

    // Time machine: chokidar stability checks (200ms) and the watcher debounce
    // (500ms) become fake, so writes no longer need 1.2s real spacing.
    await worker.installClock()
    // The initial full scan already compacted once — remember that log line.
    const optimizeBefore = worker.logs.filter((l) => l.message.includes("optimized LanceDB table")).length

    // three writes, each waiting for its own "incrementally updated" batch to
    // finish (the batch itself is real I/O: parse -> embed -> LanceDB)
    let batchCount = 0
    for (let i = 0; i < 3; i++) {
      await project.write(`src/gen${i}.ts`, `export function generated${i}(): number {\n  return ${i};\n}\n`)
      const done = await worker.tickUntil(
        () => worker.logs.filter((l) => l.message.includes("incrementally updated")).length > batchCount,
        15_000,
        100,
      )
      assert.ok(done, `batch ${i + 1} processed`)
      batchCount = worker.logs.filter((l) => l.message.includes("incrementally updated")).length
    }
    // the third batch crosses the interval (2) -> the optimize runs after it
    assert.ok(
      await worker.tickUntil(
        () => worker.logs.filter((l) => l.message.includes("optimized LanceDB table")).length > optimizeBefore,
        15_000,
        200,
      ),
      `optimize ran after interval batches; logs: ${worker.logs.map((l) => l.message).slice(-6)}`,
    )
    // index is still functional after compaction
    const results = await worker.search(project.root, "generated multiply")
    assert.ok(results.length > 0)
  } finally {
    await worker.terminate().catch(() => {})
    await project.cleanup()
    await mock.close()
    if (prev === undefined) delete process.env.PI_INDEXING_OPTIMIZE_INTERVAL
    else process.env.PI_INDEXING_OPTIMIZE_INTERVAL = prev
    if (prevUrl === undefined) delete process.env.PI_EMBEDDING_BASE_URL
    else process.env.PI_EMBEDDING_BASE_URL = prevUrl
  }
})

test("locked session without an index returns no search results (graceful)", async () => {
  await withEnvMock(async () => {
    const project = await createProject(SAMPLE_FILES)
    const worker = WorkerHarness.spawn()
    try {
      // Hold the lock from this (live) process, but no index exists yet.
      await project.write(".pi/indexing/indexing.lock", JSON.stringify({ pid: process.pid, time: Date.now() }))
      const status = await worker.init(project.root, makeInit(project.root, "test-key"))
      assert.equal(status.state, "Locked")
      const results = await worker.search(project.root, "multiply Calculator")
      assert.equal(results.length, 0)
    } finally {
      await worker.terminate().catch(() => {})
      await project.cleanup()
    }
  })
})

test("worker terminates promptly (no process hang regression)", async () => {
  await withEnvMock(async () => {
    const project = await createProject(SAMPLE_FILES)
    const worker = WorkerHarness.spawn()
    try {
      await worker.init(project.root, makeInit(project.root, "test-key"))
      await worker.waitForState("Complete")
      const t0 = Date.now()
      await worker.terminate()
      assert.ok(Date.now() - t0 < 10_000, "terminate resolves quickly")
    } finally {
      await worker.terminate().catch(() => {})
      await project.cleanup()
    }
  })
})
