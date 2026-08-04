// Supported extensions, adapted from Kilo Code (MIT).
import { extensions as allExtensions } from "./parser/language-parser-extensions.ts"

export const scannerExtensions = allExtensions

/**
 * Extensions that always use fallback chunking instead of tree-sitter parsing.
 * Adapted from Kilo Code's shared/supported-extensions.ts.
 */
export const fallbackExtensions = [
  ".bash",
  ".bazel",
  ".bzl",
  ".build",
  ".gradle",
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
  ".scala",
  ".swift",
]

export function shouldUseFallbackChunking(extension: string): boolean {
  return fallbackExtensions.includes(extension.toLowerCase())
}
