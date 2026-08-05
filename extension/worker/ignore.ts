// File ignore handling, adapted from Kilo Code's file/ignore.ts and
// shared/load-ignore.ts (MIT). Uses the `ignore` npm library.
import fs from "node:fs/promises"
import path from "node:path"
import ignore, { type Ignore } from "ignore"
import { minimatch } from "minimatch"

const IGNORE_FOLDERS = new Set([
  "node_modules",
  "bower_components",
  ".pnpm-store",
  "vendor",
  ".npm",
  "dist",
  "build",
  "out",
  ".next",
  "target",
  "bin",
  "obj",
  ".git",
  ".svn",
  ".hg",
  ".vscode",
  ".idea",
  ".turbo",
  ".output",
  "desktop",
  ".sst",
  ".cache",
  ".webkit-cache",
  "__pycache__",
  ".pytest_cache",
  "mypy_cache",
  ".history",
  ".gradle",
])

const IGNORE_FILES = [
  "**/*.swp",
  "**/*.swo",
  "**/*.pyc",
  "**/.DS_Store",
  "**/Thumbs.db",
  "**/logs/**",
  "**/tmp/**",
  "**/temp/**",
  "**/*.log",
  "**/coverage/**",
  "**/.nyc_output/**",
  "**/.pi/indexing/**",
  // Package-manager lockfiles: generated, chunked into thousands of tiny
  // JSON-pair blocks (package-lock.json alone produced ~2400 points), no
  // semantic value for search.
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/bun.lock",
  "**/bun.lockb",
  "**/composer.lock",
  "**/Cargo.lock",
  "**/Gemfile.lock",
  "**/poetry.lock",
  "**/Pipfile.lock",
  "**/uv.lock",
  "**/flake.lock",
  "**/go.sum",
  // Minified bundles and sourcemaps: single giant lines, noise for the index.
  "**/*.min.js",
  "**/*.min.css",
  "**/*.map",
]

export const FileIgnore = {
  PATTERNS: [...IGNORE_FILES, ...IGNORE_FOLDERS],

  match(filePath: string, opts?: { extra?: string[]; whitelist?: string[] }): boolean {
    const normalized = filePath.replaceAll("\\", "/")

    for (const pattern of opts?.whitelist || []) {
      if (minimatch(normalized, pattern, { dot: true })) return false
    }

    const parts = normalized.split("/")
    for (const part of parts) {
      if (IGNORE_FOLDERS.has(part)) return true
    }

    const extra = opts?.extra || []
    for (const pattern of [...IGNORE_FILES, ...extra]) {
      if (minimatch(normalized, pattern, { dot: true })) return true
    }

    return false
  },

  /**
   * True when the whole directory subtree is covered by the built-in rules —
   * safe to stop descending during a walk. Mirrors `match` for files: a
   * directory is prunable when any path part is an ignored folder
   * (node_modules, dist, ...), or when an ignored-files pattern matches
   * everything under it (e.g. the logs pattern matches the whole logs dir).
   */
  matchDir(dirPath: string): boolean {
    const normalized = dirPath.replaceAll("\\", "/").replace(/\/+$/, "")
    if (!normalized || normalized === ".") return false

    for (const part of normalized.split("/")) {
      if (IGNORE_FOLDERS.has(part)) return true
    }

    for (const pattern of IGNORE_FILES) {
      if (minimatch(`${normalized}/**`, pattern, { dot: true })) return true
    }

    return false
  },
}

const ignoreFileNames = [".gitignore", ".piignore"] as const
const order = new Map(ignoreFileNames.map((name, index) => [name, index]))

type Entry = {
  dir: string
  name: string
  txt: string | undefined
}

export interface IgnoreMatcher {
  ignores(filePath: string): boolean
}

function notFound(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  return "code" in err && (err as { code?: string }).code === "ENOENT"
}

function toPosix(value: string): string {
  return value.replaceAll("\\", "/")
}

function depth(dir: string): number {
  if (!dir) return 0
  return dir.split("/").length
}

function relative(root: string, filePath: string): string | undefined {
  const rel = toPosix(path.relative(root, filePath))
  if (!rel || rel === ".") return undefined
  if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return undefined
  return rel
}

async function read(filePath: string): Promise<string | undefined> {
  return fs.readFile(filePath, "utf8").catch((err) => {
    if (notFound(err)) return undefined
    throw err
  })
}

function escape(dir: string): string {
  return dir
    .split("/")
    .map((part) => part.replace(/[\\[\]*?!#]/g, "\\$&"))
    .join("/")
}

function discovery(): string[] {
  const result = new Set(FileIgnore.PATTERNS)
  for (const pattern of FileIgnore.PATTERNS) {
    if (pattern.includes("/") || [...pattern].some((char) => "*!?[]{}()".includes(char))) continue
    result.add(`${pattern}/**`)
    result.add(`**/${pattern}/**`)
  }
  return [...result]
}

function rules(dir: string, txt: string): string[] {
  const result: string[] = []
  for (const line of txt.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#")) continue

    const negated = line.startsWith("!")
    const raw = negated ? line.slice(1) : line
    const anchored = raw.startsWith("/")
    const body = anchored ? raw.slice(1) : raw
    if (!body) continue

    const root = escape(dir)
    const match = body.endsWith("/") ? body.slice(0, -1) : body
    const scoped = anchored || match.includes("/") ? `${root}/${body}` : `${root}/**/${body}`
    result.push(negated ? `!${scoped}` : scoped)
  }
  return result
}

class WorkspaceIgnore implements IgnoreMatcher {
  private matcher: Ignore

  constructor(matcher: Ignore) {
    this.matcher = matcher
  }

  ignores(filePath: string): boolean {
    const rel = toPosix(path.normalize(filePath))
    if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return false
    return this.matcher.ignores(rel)
  }

  /**
   * True when the directory subtree is fully ignored by .gitignore/.piignore —
   * safe to stop descending during a walk. The trailing slash is required:
   * the `ignore` library matches "dist/" but not "dist" itself. The library
   * does not re-include files under an ignored directory (negation only works
   * at file level), so pruning here can never drop a file that the file-level
   * filter would keep.
   */
  ignoresDir(dirPath: string): boolean {
    const rel = toPosix(path.normalize(dirPath)).replace(/\/+$/, "")
    if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return false
    return this.matcher.ignores(`${rel}/`)
  }
}

export async function loadIgnore(root: string): Promise<IgnoreMatcher> {
  const { glob } = await import("glob")
  const paths = await glob("**/{.gitignore,.piignore}", {
    cwd: root,
    absolute: true,
    nodir: true,
    dot: true,
    ignore: discovery(),
    maxDepth: Infinity,
  })

  const entries = await Promise.all(
    paths.map(async (filePath) => {
      const rel = relative(root, filePath)
      if (!rel) return undefined
      if (FileIgnore.match(rel)) return undefined

      const dir = toPosix(path.dirname(rel))
      const name = path.basename(rel)
      if (!order.has(name as (typeof ignoreFileNames)[number])) return undefined

      const txt = await read(filePath)
      return { dir: dir === "." ? "" : dir, name, txt } satisfies Entry
    }),
  )

  const sorted = entries
    .filter((entry): entry is Entry => Boolean(entry))
    .sort((left, right) => {
      const level = depth(left.dir) - depth(right.dir)
      if (level !== 0) return level
      const dir = left.dir.localeCompare(right.dir)
      if (dir !== 0) return dir
      return order.get(left.name as (typeof ignoreFileNames)[number])! - order.get(right.name as (typeof ignoreFileNames)[number])!
    })

  const matcher = ignore()
  for (const entry of sorted) {
    if (!entry.dir) {
      if (entry.txt?.trim()) matcher.add(entry.txt)
      matcher.add(entry.name)
      continue
    }
    if (entry.txt?.trim()) matcher.add(rules(entry.dir, entry.txt))
    matcher.add(`${entry.dir}/${entry.name}`)
  }
  matcher.add([".gitignore", ".piignore", "**/.gitignore", "**/.piignore"])

  return new WorkspaceIgnore(matcher)
}
