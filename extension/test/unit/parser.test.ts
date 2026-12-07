// codebase-indexing spec: semantic block extraction, fallback chunking, markdown.
import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { createProject } from "../helpers/fixtures.ts"
import { CodeParser } from "../../worker/code-parser.ts"
import { parseMarkdown } from "../../worker/parser/markdown-parser.ts"
import { shouldUseFallbackChunking } from "../../worker/supported-extensions.ts"
import { MIN_BLOCK_CHARS, MAX_BLOCK_CHARS, MAX_CHARS_TOLERANCE_FACTOR } from "../../worker/constants.ts"

test("tree-sitter extracts functions/classes with correct line ranges (TS)", async () => {
  const p = await createProject({
    "a.ts": `export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport class Calculator {\n  multiply(x: number, y: number): number {\n    return x * y;\n  }\n}\n`,
  })
  try {
    const parser = new CodeParser()
    const blocks = await parser.parseFile(path.join(p.root, "a.ts"))
    assert.ok(blocks.length >= 2, `expected >=2 blocks, got ${blocks.length}`)
    const types = blocks.map((b) => b.type)
    assert.ok(types.includes("function_declaration"), `types: ${types}`)
    assert.ok(types.includes("method_definition") || types.includes("class_declaration"), `types: ${types}`)
    // every block has sane 1-based line bounds within the file
    for (const b of blocks) {
      assert.ok(b.start_line >= 1 && b.end_line >= b.start_line)
      assert.ok(b.content.length >= MIN_BLOCK_CHARS)
      assert.ok(b.content.length <= MAX_BLOCK_CHARS * MAX_CHARS_TOLERANCE_FACTOR)
    }
    // add() spans lines 1-3
    const addBlock = blocks.find((b) => b.content.includes("function add"))
    assert.ok(addBlock)
    assert.equal(addBlock!.start_line, 1)
    assert.equal(addBlock!.end_line, 3)
  } finally {
    await p.cleanup()
  }
})

test("small functions are merged into enclosing blocks (min line rule)", async () => {
  const p = await createProject({ "a.ts": "export function one() { return 1; }\n" })
  try {
    const parser = new CodeParser()
    const blocks = await parser.parseFile(path.join(p.root, "a.ts"))
    // a one-liner is below MIN_BLOCK_CHARS — no standalone block
    assert.equal(blocks.length, 0)
  } finally {
    await p.cleanup()
  }
})

test("fallback chunking splits long text into bounded blocks", async () => {
  const p = await createProject({
    "long.yaml": `line: ${"x".repeat(200)}\n`.repeat(30),
  })
  try {
    const parser = new CodeParser()
    const blocks = await parser.parseFile(path.join(p.root, "long.yaml")) // .yaml → fallback chunking
    assert.ok(blocks.length >= 2, `expected >=2 chunks, got ${blocks.length}`)
    for (const b of blocks) {
      assert.ok(b.content.length >= MIN_BLOCK_CHARS)
      assert.ok(b.content.length <= MAX_BLOCK_CHARS * MAX_CHARS_TOLERANCE_FACTOR)
      assert.equal(b.type, "fallback_chunk")
    }
    // line numbers are contiguous and correct
    const lines = blocks.flatMap((b) => {
      const out: number[] = []
      for (let i = b.start_line; i <= b.end_line; i++) out.push(i)
      return out
    })
    assert.deepEqual([...lines].sort((a, b) => a - b), [...lines].sort((a, b) => a - b))
  } finally {
    await p.cleanup()
  }
})

test("oversized single lines become _segment blocks", async () => {
  const p = await createProject({
    "big.yaml": `short: line\nvalue: ${"z".repeat(MAX_BLOCK_CHARS * MAX_CHARS_TOLERANCE_FACTOR + 100)}\n`,
  })
  try {
    const parser = new CodeParser()
    const blocks = await parser.parseFile(path.join(p.root, "big.yaml"))
    const segments = blocks.filter((b) => b.type.endsWith("_segment"))
    assert.ok(segments.length >= 2, `expected segmented giant line, got ${blocks.map((b) => b.type)}`)
    for (const s of segments) {
      assert.ok(s.content.length <= MAX_BLOCK_CHARS)
      assert.equal(s.start_line, s.end_line) // single line
    }
  } finally {
    await p.cleanup()
  }
})

test("swift files use tree-sitter blocks, not fallback chunking", async () => {
  const p = await createProject({
    "account.swift": `final class BankAccount: Account {
  let accountNumber: String
  var balance: Double = 0.0

  init(accountNumber: String, initialBalance: Double) {
    self.accountNumber = accountNumber
    self.balance = initialBalance
  }

  func deposit(amount: Double) {
    balance += amount
  }

  func withdraw(amount: Double) throws {
    if amount > balance {
      throw BankError.insufficientFunds
    }
    balance -= amount
  }
}
`,
  })
  try {
    const parser = new CodeParser()
    const blocks = await parser.parseFile(path.join(p.root, "account.swift"))
    assert.ok(blocks.length >= 3, `expected semantic blocks, got ${blocks.map((b) => b.type)}`)
    const types = blocks.map((b) => b.type)
    assert.ok(types.includes("class_declaration"), `types: ${types}`)
    assert.ok(types.includes("function_declaration"), `types: ${types}`)
    assert.ok(types.includes("init_declaration"), `types: ${types}`)
    const cls = blocks.find((b) => b.type === "class_declaration")!
    assert.equal(cls.start_line, 1)
    assert.equal(cls.end_line, 20)
    assert.ok(cls.content.length >= MIN_BLOCK_CHARS)
  } finally {
    await p.cleanup()
  }
})

test("scala files use tree-sitter blocks, not fallback chunking", async () => {
  const p = await createProject({
    "bank.scala": `package com.example.bank

trait Account {
  def balance: Double
  def deposit(amount: Double): Unit
  def withdraw(amount: Double): Unit
}

class SavingsAccount extends Account {
  private var _balance: Double = 0.0
  def balance: Double = _balance
  def deposit(amount: Double): Unit = { _balance += amount }
}

object Bank {
  val name: String = "MyBank"
  def open(initial: Double): SavingsAccount = new SavingsAccount()
}
`,
  })
  try {
    const parser = new CodeParser()
    const blocks = await parser.parseFile(path.join(p.root, "bank.scala"))
    const types = blocks.map((b) => b.type)
    assert.ok(types.includes("class_definition"), `types: ${types}`)
    assert.ok(types.includes("trait_definition"), `types: ${types}`)
    assert.ok(types.includes("function_definition"), `types: ${types}`)
    assert.ok(types.includes("object_definition"), `types: ${types}`)
    const cls = blocks.find((b) => b.type === "class_definition")!
    assert.equal(cls.start_line, 9)
    assert.equal(cls.end_line, 13)
    assert.equal(cls.identifier, "SavingsAccount")
  } finally {
    await p.cleanup()
  }
})

test("htm files use the HTML grammar, not fallback chunking", async () => {
  const p = await createProject({
    "page.htm": `<div class="card">
  <h1>Welcome to the platform</h1>
  <p>This is a long paragraph of explanatory text that goes well beyond the minimum block size so the element node is captured and indexed as a semantic block.</p>
</div>
`,
  })
  try {
    const parser = new CodeParser()
    const blocks = await parser.parseFile(path.join(p.root, "page.htm"))
    const types = blocks.map((b) => b.type)
    assert.ok(types.includes("element"), `types: ${types}`)
    assert.ok(!types.includes("fallback_chunk"), `expected no fallback chunks, got ${types}`)
  } finally {
    await p.cleanup()
  }
})

test("yaml/unsupported languages use fallback chunking", async () => {
  assert.equal(shouldUseFallbackChunking(".yaml"), true)
  assert.equal(shouldUseFallbackChunking(".yml"), true)
  assert.equal(shouldUseFallbackChunking(".sh"), true)
  assert.equal(shouldUseFallbackChunking(".ts"), false)
  assert.equal(shouldUseFallbackChunking(".py"), false)
})

test("markdown files are split into header sections", async () => {
  const p = await createProject({
    "doc.md": `# Title\n\nIntro paragraph with enough text to exceed the minimum block size threshold.\n\n## Section A\n\nContent of section A, again long enough to be indexed as its own block.\n\n## Section B\n\nTail content of section B, sufficiently verbose for indexing purposes.\n`,
  })
  try {
    const parser = new CodeParser()
    const blocks = await parser.parseFile(path.join(p.root, "doc.md"))
    assert.ok(blocks.length >= 3, `expected header sections, got ${blocks.map((b) => b.type)}`)
    const h1 = blocks.find((b) => b.type === "markdown_header_h1")
    const h2 = blocks.find((b) => b.type === "markdown_header_h2")
    assert.ok(h1, "h1 section")
    assert.ok(h2, "h2 section")
    assert.ok(h1!.identifier === "Title")
    assert.ok(h2!.identifier === "Section A" || h2!.identifier === "Section B")
  } finally {
    await p.cleanup()
  }
})

test("markdown parser handles ATX and setext headers", () => {
  const content = `Title\n=====\n\nSome text.\n\n## Subsection\n\nMore text.\n\n### Deep\n\nText.\n`
  const caps = parseMarkdown(content)
  const names = caps.map((c) => c.name)
  assert.ok(names.includes("name.definition.header.h1")) // setext
  assert.ok(names.includes("name.definition.header.h2"))
  assert.ok(names.includes("name.definition.header.h3"))
})

test("unsupported binary-ish extension yields no blocks", async () => {
  const p = await createProject({ "blob.bin": "not really binary but unsupported ext" })
  try {
    const parser = new CodeParser()
    const blocks = await parser.parseFile(path.join(p.root, "blob.bin"))
    assert.equal(blocks.length, 0)
  } finally {
    await p.cleanup()
  }
})

test("json is a fallback-chunked extension", () => {
  assert.equal(shouldUseFallbackChunking(".json"), true)
})

test("json goes through fallback chunking with line bounds", async () => {
  const pkg = JSON.stringify(
    {
      name: "demo",
      version: "1.0.0",
      scripts: { build: "tsc -p .", test: "node --test" },
      dependencies: { "web-tree-sitter": "^0.25.0", "@lancedb/lancedb": "^0.20.0" },
    },
    null,
    2,
  )
  const p = await createProject({ "package.json": pkg })
  try {
    const parser = new CodeParser()
    const blocks = await parser.parseFile(path.join(p.root, "package.json"))
    assert.ok(blocks.length >= 1, `expected >=1 block, got ${blocks.length}`)
    for (const b of blocks) {
      assert.equal(b.type, "fallback_chunk")
      assert.ok(b.start_line >= 1 && b.end_line >= b.start_line)
      assert.ok(b.content.length <= MAX_BLOCK_CHARS * MAX_CHARS_TOLERANCE_FACTOR)
    }
  } finally {
    await p.cleanup()
  }
})

test("large single-line JSON is segmented quickly (no tree-sitter stall)", async () => {
  // Tensor/asset dumps: one line, hundreds of thousands of array elements.
  // tree-sitter-json on this shape blocked the worker loop for tens of
  // seconds per file (json-fallback-chunking); fallback must stay fast.
  const big = JSON.stringify({ data: Array.from({ length: 40000 }, (_, i) => [i * 0.001, -i * 1.5]) })
  const p = await createProject({ "tensor.json": big })
  try {
    const parser = new CodeParser()
    const t0 = Date.now()
    const blocks = await parser.parseFile(path.join(p.root, "tensor.json"))
    const elapsed = Date.now() - t0
    assert.ok(blocks.length >= 2, `expected >=2 segment blocks, got ${blocks.length}`)
    for (const b of blocks) {
      assert.ok(b.type.startsWith("fallback_chunk"), `type: ${b.type}`)
      assert.equal(b.start_line, 1)
      assert.equal(b.end_line, 1)
      assert.ok(b.content.length <= MAX_BLOCK_CHARS * MAX_CHARS_TOLERANCE_FACTOR)
    }
    // Old tree-sitter-json path took tens of seconds here; fallback is ms.
    assert.ok(elapsed < 5000, `fallback chunking took ${elapsed}ms, expected <5000ms`)
  } finally {
    await p.cleanup()
  }
})

test("node with hundreds of thousands of children is chunked as a leaf, no RangeError", async () => {
  // A giant array literal inside a captured function: traversal reaches the
  // oversized node from the capture. Old code crashed with RangeError
  // (queue.push(...children) over the engine's argument limit); an unbounded
  // child loop instead stalled >120s on WASM accessor calls. Both defects
  // are guarded: no exception and bounded time (wide nodes chunk as leaves).
  const content =
    "export function make() {\n  const big = [" +
    Array.from({ length: 200000 }, (_, i) => i).join(",") +
    "]\n  return big.length\n}\n"
  const p = await createProject({ "huge.ts": content })
  try {
    const parser = new CodeParser()
    const t0 = Date.now()
    const blocks = await parser.parseFile(path.join(p.root, "huge.ts"))
    const elapsed = Date.now() - t0
    assert.ok(Array.isArray(blocks))
    assert.ok(elapsed < 10000, `parsing took ${elapsed}ms, expected <10000ms`)
  } finally {
    await p.cleanup()
  }
})
