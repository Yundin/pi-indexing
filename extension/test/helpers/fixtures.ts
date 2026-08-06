// Shared fixtures for integration tests: a temp project with a small source
// tree, plus helpers to build an init payload pointed at the mock embedder.
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

export type TempProject = {
  root: string
  cleanup(): Promise<void>
  write(rel: string, content: string): Promise<void>
  read(rel: string): Promise<string>
  remove(rel: string): Promise<void>
  indexPath(rel?: string): string
}

export async function createProject(files: Record<string, string> = {}): Promise<TempProject> {
  const root = await mkdtemp(path.join(tmpdir(), "pi-idx-test-"))
  const project: TempProject = {
    root,
    cleanup: () => rm(root, { recursive: true, force: true }),
    write: (rel, content) => {
      const p = path.join(root, rel)
      return mkdir(path.dirname(p), { recursive: true }).then(() => writeFile(p, content, "utf8"))
    },
    read: (rel) => readFileSafe(path.join(root, rel)),
    remove: (rel) => rm(path.join(root, rel), { force: true }),
    indexPath: (rel = "") => path.join(root, ".pi", "indexing", rel),
  }
  for (const [rel, content] of Object.entries(files)) await project.write(rel, content)
  return project
}

async function readFileSafe(p: string): Promise<string> {
  const { readFile } = await import("node:fs/promises")
  return readFile(p, "utf8")
}

export const DEFAULT_MODEL = "perplexity/pplx-embed-v1-0.6b"

export function testConfig(overrides: Record<string, unknown> = {}) {
  return {
    model: DEFAULT_MODEL,
    embeddingDimensions: 1024,
    searchMinScore: 0.2, // lower threshold makes hash-embedding searches robust
    searchMaxResults: 50,
    embeddingBatchSize: 60,
    ...overrides,
  }
}

export function makeInit(root: string, apiKey?: string, configOverrides: Record<string, unknown> = {}) {
  return {
    directory: root,
    root,
    config: testConfig(configOverrides),
    apiKey,
  }
}

/** A few realistic source files for scanner/parser tests. */
export const SAMPLE_FILES = {
  "src/math.ts": `export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport class Calculator {\n  multiply(x: number, y: number): number {\n    return x * y;\n  }\n}\n`,
  "src/utils.ts": `export function uniqueId(prefix: string): string {\n  return prefix + "-" + Math.random().toString(36);\n}\n`,
  "README.md": `# Project\n\nThis is a sample project used for indexing tests.\n\n## Usage\n\nRun the tests with npm test.\n\n## API\n\nSee the source files.\n`,
  "data.json": `{\n  "name": "sample",\n  "items": [1, 2, 3]\n}\n`,
  "notes.txt": `plain text file\nthat is not a supported extension\n`,
}
