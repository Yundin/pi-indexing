// semantic_search tool for the agent, adapted from Kilo Code (MIT).
import path from "node:path"
import { Type } from "typebox"
import type { IndexingStatus, VectorStoreSearchResult } from "../shared/protocol.ts"
import { IndexingWorker } from "./worker-client.ts"
import { readConfig } from "./config.ts"

export type IndexState = {
  /** latest status reported by the worker for the current project */
  status: IndexingStatus | undefined
  /** whether an init was requested for the current project */
  active: boolean
}

export const semanticSearchDescription = `Find code snippets by semantic meaning and return ranked matches with file paths and line ranges.

## When to use

Use early for open-ended exploration when you know the intent
but not the exact identifiers or the semantics. Once likely files or symbols are found,
follow up with Grep and Read. Prefer Grep directly when exact terms are already known.

## When NOT to use

- Search for an exact symbol or regex pattern — use \`Grep\`
- Find files by filename or extension — use \`Glob\`
- Read the contents of a known file — use \`Read\`
- Explore files outside the current workspace - use \`Grep\`, \`Glob\`, and \`Read\`

## Examples

- "User login and password hashing" → search for auth-related code by meaning
- "Database connection pooling" → find conceptually similar implementations
- "Session resume flow" → retrieve snippets involved in restoring session state
- "Tool approval UI" with \`path: "packages/opencode/src"\` → combine a natural-language query with \`path\`

## Constraints

- Write the query in English.
- Searches the entire current workspace by default. Limit semantic search to one subdirectory with \`path\`.
- Cannot search outside the current workspace. Use other tools if this functionality is needed.`

function normalizePath(value: string): string {
  return value.replaceAll("\\", "/")
}

/**
 * Validates and normalizes a search `path` argument. Must stay inside the
 * workspace root; throws otherwise (spec: "Некорректный path").
 */
export function normalizeSearchPath(input: string | undefined, workspace: string): string | undefined {
  if (!input) return undefined

  const absolute = path.resolve(workspace, input)
  const relative = path.relative(workspace, absolute)
  if (!relative || relative === ".") return undefined
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    throw new Error(`path must be within the current workspace: ${input}`)
  }
  return path.normalize(relative)
}

export type SemanticSearchParams = {
  query: string
  path?: string
}

export function createSemanticSearchExecutor(state: IndexState) {
  return async function execute(params: SemanticSearchParams, ctx: { cwd: string }) {
    if (!params.query) {
      throw new Error("query is required")
    }

    const config = await readConfig(ctx.cwd)

    if (!config.enabled) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Codebase indexing is not enabled for this project. Run /indexing-on to enable it, then retry semantic_search.`,
          },
        ],
        details: { results: [] },
      }
    }

    if (!state.active) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Codebase indexing is starting for this project. Run /indexing-on again or wait a moment, then retry semantic_search.`,
          },
        ],
        details: { results: [] },
      }
    }

    const status = state.status
    if (status?.state === "Error") {
      return {
        content: [
          {
            type: "text" as const,
            text: `Codebase indexing is in an error state: ${status.message || "unknown error"}. Run /indexing-on to retry.`,
          },
        ],
        details: { results: [] },
      }
    }

    // Locked sessions search the existing index read-only; the worker returns
    // [] if the dataset is unavailable (e.g. mid-rebuild by the owner).

    let prefix: string | undefined
    try {
      prefix = normalizeSearchPath(params.path, ctx.cwd)
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : String(err))
    }

    let results: VectorStoreSearchResult[]
    try {
      results = await IndexingWorker.search(ctx.cwd, params.query, prefix)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return {
        content: [{ type: "text" as const, text: `semantic_search failed: ${message}` }],
        details: { results: [] },
        isError: true,
      }
    }

    const normalized = results.flatMap<{
      filePath: string
      score: number
      startLine: number
      endLine: number
      codeChunk: string
    }>((item) => {
      const payload = item.payload
      if (!payload) return []
      if (
        typeof payload.filePath !== "string" ||
        typeof payload.codeChunk !== "string" ||
        typeof payload.startLine !== "number" ||
        typeof payload.endLine !== "number"
      ) {
        return []
      }
      return [
        {
          filePath: normalizePath(payload.filePath),
          score: item.score,
          startLine: payload.startLine,
          endLine: payload.endLine,
          codeChunk: payload.codeChunk,
        },
      ]
    })

    if (normalized.length === 0) {
      const inProgress = status?.state === "In Progress"
      const locked = status?.state === "Locked"
      const suffix = inProgress
        ? " (indexing is still in progress; results may be partial)"
        : locked
          ? " (indexing is locked by another session; the index may be temporarily unavailable)"
          : ""
      return {
        content: [
          {
            type: "text" as const,
            text: `No relevant code found for "${params.query}"${prefix ? ` in ${normalizePath(prefix)}` : ""}.${suffix}`,
          },
        ],
        details: { results: [] },
      }
    }

    const output = [
      `Found ${normalized.length} result${normalized.length === 1 ? "" : "s"} for "${params.query}"${prefix ? ` in ${normalizePath(prefix)}` : ""}.`,
      "",
      ...normalized.flatMap((item, index) => [
        `${index + 1}. ${item.filePath}:${item.startLine}-${item.endLine} (score ${item.score.toFixed(4)})`,
        item.codeChunk,
        "",
      ]),
    ]

    return {
      content: [{ type: "text" as const, text: output.join("\n").trim() }],
      details: { results: normalized },
    }
  }
}

export const semanticSearchParameters = Type.Object({
  query: Type.String({ description: "The search query, expressed in natural language." }),
  path: Type.Optional(
    Type.String({
      description: "Limit search to a specific subdirectory (relative to the current workspace directory). Leave empty for the entire workspace.",
    }),
  ),
})
