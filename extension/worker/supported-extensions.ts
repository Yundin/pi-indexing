// Supported extensions, adapted from Kilo Code (MIT).
import { extensions as allExtensions } from "./parser/language-parser-extensions.ts"

export const scannerExtensions = allExtensions

/**
 * Extensions that always use fallback chunking instead of tree-sitter parsing.
 * Adapted from Kilo Code's shared/supported-extensions.ts.
 *
 * `.json` is deliberately fallback-only: JSON data dumps (tensor/asset files
 * with hundreds of thousands of array elements) make tree-sitter-json block
 * the worker event loop for tens of seconds per file, and nodes with huge
 * child lists crashed block traversal. Line/segment chunking handles them in
 * milliseconds and is semantically sufficient for config files.
 */
export const fallbackExtensions = [
  ".bash",
  ".bazel",
  ".bzl",
  ".build",
  ".gradle",
  ".json",
  ".ninja",
  ".sh",
  ".zsh",
  ".dart",
  ".elm",
  ".m",
  ".mm",
  ".ql",
  ".r",
  ".res",
  ".resi",
  ".sql",
  ".vb",
  ".yaml",
  ".yml",
  ".rst",
]

export function shouldUseFallbackChunking(extension: string): boolean {
  return fallbackExtensions.includes(extension.toLowerCase())
}
