// index-management spec (statuses) + small pure helpers: state transitions,
// status normalization, uuid v5 determinism, binary detection.
import { test } from "node:test"
import assert from "node:assert/strict"
import { CodeIndexStateManager, normalizeIndexingStatus } from "../../worker/state-manager.ts"
import { uuidv5 } from "../../worker/uuid.ts"
import { isBinary } from "../../worker/is-binary.ts"

test("state manager reports progress percentages", () => {
  const sm = new CodeIndexStateManager()
  sm.reportFileProgress(10, 100)
  const status = sm.getCurrentStatus()
  assert.equal(status.systemStatus, "Indexing")
  assert.equal(status.processedItems, 10)
  assert.equal(status.totalItems, 100)
  assert.equal(status.percent, 10)
  assert.equal(status.phase, "incremental")
})

test("state manager transitions to Indexed/Error/Standby", () => {
  const sm = new CodeIndexStateManager()
  sm.reportFileProgress(5, 10)
  sm.setSystemState("Indexed", "Index up-to-date.")
  assert.equal(sm.getCurrentStatus().systemStatus, "Indexed")
  assert.equal(sm.getCurrentStatus().percent, 100)
  sm.setSystemState("Error", "boom")
  assert.equal(sm.getCurrentStatus().systemStatus, "Error")
  assert.equal(sm.getCurrentStatus().message, "boom")
  sm.setSystemState("Standby")
  assert.equal(sm.getCurrentStatus().systemStatus, "Standby")
})

test("full scan reports two phases, each on its own 0-100% scale", () => {
  const sm = new CodeIndexStateManager()
  sm.reportParseProgress(5, 10)
  let status = sm.getCurrentStatus()
  assert.equal(status.systemStatus, "Indexing")
  assert.equal(status.percent, 50)
  assert.equal(status.currentItemUnit, "files")
  assert.equal(status.phase, "parse")
  assert.equal(status.processedItems, 5)
  assert.equal(status.totalItems, 10)
  assert.equal(status.message, "Parsing files… (5/10)")

  sm.reportParseProgress(10, 10)
  status = sm.getCurrentStatus()
  assert.equal(status.percent, 100)
  assert.equal(status.message, "Parsing files… (10/10)")

  // phase transition resets the scale to 0
  sm.reportEmbedProgress(0, 100)
  status = sm.getCurrentStatus()
  assert.equal(status.percent, 0)
  assert.equal(status.currentItemUnit, "blocks")
  assert.equal(status.phase, "embed")
  assert.equal(status.message, "Embedding blocks… (0/100)")

  sm.reportEmbedProgress(50, 100)
  status = sm.getCurrentStatus()
  assert.equal(status.percent, 50)
  assert.equal(status.processedItems, 50)
  assert.equal(status.totalItems, 100)
  assert.equal(status.message, "Embedding blocks… (50/100)")

  sm.reportEmbedProgress(100, 100)
  assert.equal(sm.getCurrentStatus().percent, 100)
})

test("percent never decreases within a phase (monotonic clamp, reset on transition)", () => {
  const sm = new CodeIndexStateManager()
  sm.reportParseProgress(10, 10) // 100%
  // entering the embed phase resets the clamp so its scale starts at 0
  sm.reportEmbedProgress(0, 100) // 0%
  sm.reportEmbedProgress(50, 100) // 50%
  // a regression (e.g. a denominator/phase hiccup) is clamped away
  sm.reportEmbedProgress(10, 100) // would be 10%
  assert.equal(sm.getCurrentStatus().percent, 50)
  assert.equal(sm.getCurrentStatus().processedItems, 10)
  assert.equal(sm.getCurrentStatus().totalItems, 100)
  assert.equal(sm.getCurrentStatus().message, "Embedding blocks… (10/100)")

  // leaving Indexing resets the clamp so the next scan can start from 0
  sm.setSystemState("Indexed", "Index up-to-date.")
  sm.reportParseProgress(1, 100)
  assert.equal(sm.getCurrentStatus().percent, 1)
})

test("normalizeIndexingStatus maps worker states to the protocol states", () => {
  const base = { processedItems: 3, totalItems: 10, currentItemUnit: "files" as const, phase: "incremental" as const, percent: 30 }
  assert.equal(normalizeIndexingStatus({ ...base, systemStatus: "Indexing", message: "" }).state, "In Progress")
  assert.equal(normalizeIndexingStatus({ ...base, systemStatus: "Indexing", message: "" }).phase, "incremental")
  assert.equal(normalizeIndexingStatus({ ...base, systemStatus: "Indexed", message: "" }).state, "Complete")
  assert.equal(normalizeIndexingStatus({ ...base, systemStatus: "Error", message: "x" }).state, "Error")
  assert.equal(normalizeIndexingStatus({ ...base, systemStatus: "Error", message: "x" }).message, "x")
  assert.equal(normalizeIndexingStatus({ ...base, systemStatus: "Standby", message: "" }).state, "Standby")
  const locked = normalizeIndexingStatus({
    ...base,
    systemStatus: "Locked",
    message: "Indexing is running in another pi session (pid 123).",
  })
  assert.equal(locked.state, "Locked")
  assert.match(locked.message, /\(pid 123\)/)
})

test("uuidv5 is deterministic and well-formed", () => {
  const a = uuidv5("abc", "f47ac10b-58cc-4372-a567-0e02b2c3d479")
  const b = uuidv5("abc", "f47ac10b-58cc-4372-a567-0e02b2c3d479")
  const c = uuidv5("abd", "f47ac10b-58cc-4372-a567-0e02b2c3d479")
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
})

test("isBinary detects NUL-heavy content", () => {
  assert.equal(isBinary(Buffer.from("hello world")), false)
  assert.equal(isBinary(Buffer.from("a\u0000\u0000\u0000\u0000\u0000\u0000\u0000\u0000\u0000\u0000b")), true)
  assert.equal(isBinary(Buffer.alloc(0)), false)
})
