# pi-codebase-indexing

Semantic codebase indexing for [pi](https://github.com/earendil/pi): a pi extension
that indexes the current project in the background and gives the agent a
`semantic_search` tool to find code by meaning — not just by exact text matches.

Built by adapting the architecture, tree-sitter queries and worker protocol of
[Kilo Code](https://github.com/Kilo-Org/kilocode) (MIT) to the pi extension API.
See [LICENSE](./LICENSE) and [NOTICE](./NOTICE) for attribution.

## Features

- Slash commands `/indexing-on` and `/indexing-off` (opt-in per project, persisted in `.pi/indexing/config.json`).
- `semantic_search` tool for the agent: natural-language query + optional `path` filter, returns ranked `file:start-end (score)` snippets.
- Background indexing in a worker thread (the pi TUI/agent never blocks):
  - tree-sitter (WASM, ~30 languages) semantic block extraction with line-range fallback chunking and a markdown section parser;
  - batch embeddings through OpenRouter (`perplexity/pplx-embed-v1-0.6b`, 1024 dims, MRL-truncatable) using the API key pi already has for `openrouter` (no new setup);
  - vectors + payload in LanceDB under `.pi/indexing/lancedb/`;
  - incremental updates via chokidar + a sha256 content cache (`.pi/indexing/cache.json`), with periodic LanceDB compaction so many small commits don't fragment the dataset;
  - self-healing: a corrupted LanceDB dataset (crash mid-write, interleaved writers) is detected at open by a constant-cost canary (the full index scan only runs after an unclean shutdown) or on first use, then rebuilt in place with a visible notification — searches during a rebuild return "retry shortly".
- Footer status (Standby / In Progress with the phase named: parsing files, embedding blocks, updating changed files / Complete / Error / Locked); notifications (`ctx.ui.notify`) for errors and the lock situation, plus direct slash-command results.
- Respects `.gitignore` and `.piignore`; skips `.git`, `node_modules`, `vendor`, binary files and files > 1MB. Ignored directories are pruned during traversal (never walked), so scanning projects with large dependency trees is cheap.
- Auto-adds `.pi/indexing/` to the project `.gitignore` when indexing is enabled.

## Install

The extension is developed in this repository and deployed globally by
symlinking it into pi's auto-discovery directory:

```bash
mkdir -p ~/.pi/agent/extensions
ln -sfn "$PWD" ~/.pi/agent/extensions/indexing
```

Then restart pi (`/reload`) and use `/indexing-on` in the project you want to index.

Requires a configured OpenRouter key in pi (`/login`, provider `openrouter`).

## Usage

```
/indexing-on     # enable + start background indexing for the current project
/indexing-off    # stop indexing and disable it for the current project
```

The agent can call `semantic_search` with `{ "query": "...", "path": "optional/subdir" }`.
When indexing is disabled the tool explains how to enable it; when indexing is
locked by another session the tool still searches the existing index read-only.

## Configuration

`.pi/indexing/config.json` (created with defaults on first enable):

```json
{
  "enabled": true,
  "model": "perplexity/pplx-embed-v1-0.6b",
  "embeddingDimensions": 1024,
  "searchMinScore": 0.25,
  "searchMaxResults": 50,
  "embeddingBatchSize": 60
}
```

- `model` — embedding model on OpenRouter (anything OpenAI-compatible works).
- `embeddingDimensions` — output vector size (MRL truncation; must be within the
  model's supported range). Changing it rebuilds the index.

Changing the embedding model to one with a different vector dimension rebuilds
the index automatically on the next start.

## Layout

```
index.ts                     extension entry: commands, lifecycle, tool, TUI status
src/config.ts                .pi/indexing/config.json read/write + .gitignore helper
src/worker-client.ts         shared worker thread client (RPC)
src/tool.ts                  semantic_search tool definition + execute
shared/protocol.ts           RPC protocol types (request/result/event)
shared/config.ts             config types + defaults
worker/indexing-worker.ts    worker thread entry (per-project managers, request queue)
worker/index-manager.ts      pipeline orchestration: scan, incremental updates, search
worker/directory-scanner.ts  file discovery, filtering, batched parse/embed/upsert
worker/code-parser.ts        tree-sitter block extraction + fallback chunking
worker/parser/               tree-sitter queries (~30 languages) + markdown parser (from Kilo Code, MIT)
worker/embedder.ts           OpenRouter embeddings: batching, retries, global rate limit
worker/lancedb-store.ts      LanceDB vector store (vector + metadata tables)
worker/cache-manager.ts      sha256 file-hash cache (debounced save)
worker/file-watcher.ts       chokidar watcher (500ms debounce)
worker/ignore.ts             FileIgnore defaults + .gitignore/.piignore loading
```

## Notes / Limitations

- LanceDB native bindings: arm64 macOS / x64 Linux supported; Intel Macs not supported.
- Index data lives in the project (`.pi/indexing/`), is git-ignored, and is deleted with the project.
- The worker thread is shared across projects and keyed by absolute project path.
- Only one pi session indexes a project at a time: a second session shows the
  `Locked` status and automatically takes over indexing once the owning session
  closes (cross-process lock file `.pi/indexing/indexing.lock`).

## Environment variables

| Variable | Purpose | Default |
|---|---|---|
| `PI_INDEXING_DEBUG=1` | Mirror worker logs to the console (all modes are silent by default). | off |
| `PI_EMBEDDING_BASE_URL` | Override the embedding endpoint (e.g. a self-hosted OpenAI-compatible server; used by the test suite). | `https://openrouter.ai/api/v1` |
| `PI_INDEXING_OPTIMIZE_INTERVAL` | Run a LanceDB compaction after this many incremental update batches. | `50` |
| `PI_TREE_SITTER_WASM_DIR` | Directory containing tree-sitter language `.wasm` files (advanced; for custom grammars). | bundled `tree-sitter-wasms` |

Note: `PI_INDEXING_OPTIMIZE_INTERVAL` and `PI_EMBEDDING_BASE_URL` are read by
the worker thread, which snapshots `process.env` when it starts — set them
before the extension's worker is spawned (before the pi session / in the
environment pi is launched with).

## Logs

Worker and extension logs are written to `.pi/indexing/indexing.log` (rotated at
~512KB) so they never interfere with the pi TUI — there is no console output in
any mode by default (see `PI_INDEXING_DEBUG` above). Status lives in the footer
via `ctx.ui.setStatus`; `ctx.ui.notify` is used only for errors (and for direct
slash-command results).

## Tests

```bash
cd extension && npm test
```

Offline test suite — the OpenRouter API is mocked with a deterministic local
server, so no real keys or rate limits are needed:

- **unit/** — config defaults/roundtrip/gitignore, ignore patterns, tree-sitter
  block extraction, fallback chunking, markdown sections, state/status.
- **integration/** — embedder batching/retry/base64 against the mock; the full
  worker pipeline (scan → index → search → incremental add/change/unlink →
  persistence → cache-skip without a 0% flash → subdirectory filter); corner
  cases found in production: LanceDB corruption auto-heal, cross-process lock,
  periodic compaction, tool path validation, file logging, clean worker teardown.
