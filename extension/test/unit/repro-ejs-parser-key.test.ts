// Reproduction test for the ejs/erb parser-key mismatch:
// loadRequiredLanguageParsers stores .ejs/.erb parsers under the key
// "embedded_template", but CodeParser looks them up by the file extension
// ("ejs"/"erb") — so the dedicated grammar never runs and every .ejs/.erb
// file silently falls back to line chunking.
import { test } from "node:test"
import assert from "node:assert/strict"
import { loadRequiredLanguageParsers } from "../../worker/parser/language-parser.ts"
import { CodeParser } from "../../worker/code-parser.ts"

const EJS_SAMPLE = `<% if (user.loggedIn && user.session && user.session.isActive && user.session.expiresAt > Date.now() - 60000) { %>\n<h1>Welcome</h1>\n<% } %>\n\n<% const renderItem = (item) => { return item.name.toUpperCase() + "-" + item.id.toString() + "-" + item.sku; } %>\n<ul><li>item</li></ul>\n`

test("loader returns .ejs/.erb parsers keyed by the file extension", async () => {
  const parsers = await loadRequiredLanguageParsers(["/tmp/page.ejs"])
  // CodeParser looks up loadedParsers[ext] with ext = "ejs"; the loader
  // currently returns only { embedded_template: ... }, so this fails.
  assert.ok(parsers["ejs"], `expected a parser keyed by "ejs", got keys: ${Object.keys(parsers).join(", ")}`)
})

test("ejs files are parsed with the embedded_template grammar, not fallback-chunked", async () => {
  const parser = new CodeParser()
  const blocks = await parser.parseFile("/tmp/page.ejs", { content: EJS_SAMPLE })
  assert.ok(blocks.length > 0, "expected blocks from the ejs file")
  // The grammar captures directive/code nodes; with the key mismatch every
  // block comes back as a coarse "fallback_chunk".
  const types = blocks.map((b) => b.type)
  assert.ok(
    types.some((t) => t === "directive" || t === "code" || t === "output_directive" || t === "comment_directive"),
    `expected tree-sitter captures, got only: ${[...new Set(types)].join(", ")}`,
  )
})
