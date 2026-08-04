// Main-thread config: read/write .pi/indexing/config.json + .gitignore auto-rule.
import { mkdir, readFile, writeFile, rename } from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent"
import { defaultConfig, normalizeConfig, type IndexingConfig } from "../shared/config.ts"

export function indexingDir(cwd: string): string {
  return path.join(cwd, CONFIG_DIR_NAME, "indexing")
}

export function configPath(cwd: string): string {
  return path.join(indexingDir(cwd), "config.json")
}

export async function readConfig(cwd: string): Promise<IndexingConfig> {
  try {
    const raw = await readFile(configPath(cwd), "utf8")
    return normalizeConfig(JSON.parse(raw))
  } catch {
    return defaultConfig()
  }
}

/** Writes config.json atomically (tmp + rename). */
export async function writeConfig(cwd: string, config: IndexingConfig): Promise<void> {
  const dir = indexingDir(cwd)
  const file = configPath(cwd)
  await mkdir(dir, { recursive: true })
  const tmp = `${file}.tmp`
  await writeFile(tmp, JSON.stringify(config, null, 2), "utf8")
  await rename(tmp, file)
}

const GITIGNORE_RULE = ".pi/indexing/"

/**
 * Ensures the project .gitignore contains a rule excluding `.pi/indexing/`.
 * Creates the file if missing; never touches other lines. Idempotent.
 */
export async function ensureIndexingGitIgnored(cwd: string): Promise<boolean> {
  const gitignorePath = path.join(cwd, ".gitignore")
  let content = ""
  let existing = false
  try {
    content = await readFile(gitignorePath, "utf8")
    existing = true
  } catch {
    content = ""
  }

  const lines = content.split("\n")
  const alreadyIgnored = lines.some((line) => line.trim() === GITIGNORE_RULE.trim())
  if (alreadyIgnored) return false

  const normalized = content.endsWith("\n") ? content : content.length > 0 ? `${content}\n` : content
  await writeFile(gitignorePath, `${normalized}${GITIGNORE_RULE}\n`, "utf8")
  return !existing || !alreadyIgnored
}

export function indexDirExists(cwd: string): boolean {
  return existsSync(indexingDir(cwd))
}
