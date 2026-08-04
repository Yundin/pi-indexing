// Tree-sitter language loader, adapted from Kilo Code (MIT).
// See LICENSE / NOTICE for attribution.
import * as path from "node:path"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { Parser, Language, Query } from "web-tree-sitter"
import type { Parser as ParserT, Language as LanguageT, Query as QueryT } from "web-tree-sitter"
import {
  javascriptQuery,
  typescriptQuery,
  tsxQuery,
  pythonQuery,
  rustQuery,
  goQuery,
  cppQuery,
  cQuery,
  csharpQuery,
  rubyQuery,
  javaQuery,
  phpQuery,
  htmlQuery,
  swiftQuery,
  kotlinQuery,
  cssQuery,
  ocamlQuery,
  solidityQuery,
  tomlQuery,
  vueQuery,
  luaQuery,
  systemrdlQuery,
  tlaPlusQuery,
  zigQuery,
  embeddedTemplateQuery,
  elispQuery,
  elixirQuery,
  scalaQuery,
} from "./queries/index.ts"

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))

export interface LanguageParser {
  [key: string]: {
    parser: ParserT
    query: QueryT
  }
}

function resolveModulePath(specifier: string): string | undefined {
  try {
    return require.resolve(specifier)
  } catch {
    return undefined
  }
}

export function wasmDirectories(sourceDirectory?: string): string[] {
  const baseDir = sourceDirectory || here
  const execDir = path.dirname(process.execPath)
  const envDir = process.env.PI_TREE_SITTER_WASM_DIR
  const wasmPkg = resolveModulePath("tree-sitter-wasms/package.json")
  const wasmOutDir = wasmPkg ? path.join(path.dirname(wasmPkg), "out") : undefined
  const webTsPkg = resolveModulePath("web-tree-sitter/package.json")
  const webTsDir = webTsPkg ? path.dirname(webTsPkg) : undefined

  const dirs = [
    baseDir,
    path.join(baseDir, "tree-sitter"),
    execDir,
    path.join(execDir, "tree-sitter"),
    envDir,
    wasmOutDir,
    webTsDir,
  ].filter((dir): dir is string => Boolean(dir))

  return [...new Set(dirs)]
}

function resolveFromDirectories(file: string, dirs: string[]): string | undefined {
  for (const dir of dirs) {
    const candidate = path.join(dir, file)
    if (!existsSync(candidate)) {
      continue
    }
    return candidate
  }
  return undefined
}

export function resolveCoreRuntimeWasmPath(sourceDirectory?: string): string | undefined {
  const dirs = wasmDirectories(sourceDirectory)
  const localPath = resolveFromDirectories("tree-sitter.wasm", dirs)
  if (localPath) {
    return localPath
  }
  // fall back to the wasm shipped inside the web-tree-sitter package
  try {
    const pkg = resolveModulePath("web-tree-sitter/package.json")
    if (pkg) {
      const candidate = path.join(path.dirname(pkg), "tree-sitter.wasm")
      if (existsSync(candidate)) return candidate
    }
  } catch {
    // ignore
  }
  return undefined
}

export function resolveLanguageWasmPath(langName: string, sourceDirectory?: string) {
  const dirs = wasmDirectories(sourceDirectory)
  const fileName = `tree-sitter-${langName}.wasm`
  const wasmPath = resolveFromDirectories(fileName, dirs)
  const searchedPaths = dirs.map((dir) => path.join(dir, fileName))

  return { wasmPath, searchedPaths }
}

async function loadLanguage(langName: string, sourceDirectory?: string): Promise<LanguageT> {
  const resolved = resolveLanguageWasmPath(langName, sourceDirectory)

  if (!resolved.wasmPath) {
    throw new Error(`Missing tree-sitter language WASM: ${langName} (searched: ${resolved.searchedPaths.join(", ")})`)
  }

  try {
    return await Language.load(resolved.wasmPath)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    throw new Error(`Language WASM unavailable for ${langName} at ${resolved.wasmPath}: ${msg}`)
  }
}

let isParserInitialized = false
let parserInitPromise: Promise<void> | undefined

/**
 * Loads web-tree-sitter parsers for the given files. WASM grammars are loaded
 * lazily per file extension. Adapted from Kilo Code (MIT).
 */
export async function loadRequiredLanguageParsers(filesToParse: string[], sourceDirectory?: string): Promise<LanguageParser> {
  if (!isParserInitialized) {
    if (!parserInitPromise) {
      parserInitPromise = (async () => {
        const runtimeWasmPath = resolveCoreRuntimeWasmPath(sourceDirectory)
        if (runtimeWasmPath) {
          await Parser.init({
            locateFile() {
              return runtimeWasmPath
            },
          })
        } else {
          await Parser.init()
        }
        isParserInitialized = true
      })().finally(() => {
        parserInitPromise = undefined
      })
    }
    await parserInitPromise
  }

  const extensionsToLoad = new Set(filesToParse.map((file) => path.extname(file).toLowerCase().slice(1)))
  const parsers: LanguageParser = {}

  for (const ext of extensionsToLoad) {
    let language: LanguageT
    let query: QueryT
    const parserKey = ext

    switch (ext) {
      case "js":
      case "jsx":
      case "json":
        language = await loadLanguage("javascript", sourceDirectory)
        query = new Query(language, javascriptQuery)
        break
      case "ts":
        language = await loadLanguage("typescript", sourceDirectory)
        query = new Query(language, typescriptQuery)
        break
      case "tsx":
        language = await loadLanguage("tsx", sourceDirectory)
        query = new Query(language, tsxQuery)
        break
      case "py":
        language = await loadLanguage("python", sourceDirectory)
        query = new Query(language, pythonQuery)
        break
      case "rs":
        language = await loadLanguage("rust", sourceDirectory)
        query = new Query(language, rustQuery)
        break
      case "go":
        language = await loadLanguage("go", sourceDirectory)
        query = new Query(language, goQuery)
        break
      case "cpp":
      case "hpp":
        language = await loadLanguage("cpp", sourceDirectory)
        query = new Query(language, cppQuery)
        break
      case "c":
      case "h":
        language = await loadLanguage("c", sourceDirectory)
        query = new Query(language, cQuery)
        break
      case "cs":
        language = await loadLanguage("c_sharp", sourceDirectory)
        query = new Query(language, csharpQuery)
        break
      case "rb":
        language = await loadLanguage("ruby", sourceDirectory)
        query = new Query(language, rubyQuery)
        break
      case "java":
        language = await loadLanguage("java", sourceDirectory)
        query = new Query(language, javaQuery)
        break
      case "php":
        language = await loadLanguage("php", sourceDirectory)
        query = new Query(language, phpQuery)
        break
      case "swift":
        language = await loadLanguage("swift", sourceDirectory)
        query = new Query(language, swiftQuery)
        break
      case "kt":
      case "kts":
        language = await loadLanguage("kotlin", sourceDirectory)
        query = new Query(language, kotlinQuery)
        break
      case "css":
        language = await loadLanguage("css", sourceDirectory)
        query = new Query(language, cssQuery)
        break
      case "html":
        language = await loadLanguage("html", sourceDirectory)
        query = new Query(language, htmlQuery)
        break
      case "htm":
        // .htm files use the same HTML grammar/query as .html.
        language = await loadLanguage("html", sourceDirectory)
        query = new Query(language, htmlQuery)
        break
      case "ml":
      case "mli":
        language = await loadLanguage("ocaml", sourceDirectory)
        query = new Query(language, ocamlQuery)
        break
      case "scala":
        language = await loadLanguage("scala", sourceDirectory)
        query = new Query(language, scalaQuery)
        break
      case "sol":
        language = await loadLanguage("solidity", sourceDirectory)
        query = new Query(language, solidityQuery)
        break
      case "toml":
        language = await loadLanguage("toml", sourceDirectory)
        query = new Query(language, tomlQuery)
        break
      case "vue":
        language = await loadLanguage("vue", sourceDirectory)
        query = new Query(language, vueQuery)
        break
      case "lua":
        language = await loadLanguage("lua", sourceDirectory)
        query = new Query(language, luaQuery)
        break
      case "rdl":
        language = await loadLanguage("systemrdl", sourceDirectory)
        query = new Query(language, systemrdlQuery)
        break
      case "tla":
        language = await loadLanguage("tlaplus", sourceDirectory)
        query = new Query(language, tlaPlusQuery)
        break
      case "zig":
        language = await loadLanguage("zig", sourceDirectory)
        query = new Query(language, zigQuery)
        break
      case "ejs":
      case "erb":
        // The embedded_template grammar handles both .ejs and .erb. Store the
        // parser under the real extension key so CodeParser's lookup by
        // `path.extname()` ("ejs"/"erb") finds it — a "embedded_template"
        // key is never looked up and silently disables tree-sitter parsing.
        language = await loadLanguage("embedded_template", sourceDirectory)
        query = new Query(language, embeddedTemplateQuery)
        break
      case "el":
        language = await loadLanguage("elisp", sourceDirectory)
        query = new Query(language, elispQuery)
        break
      case "ex":
      case "exs":
        language = await loadLanguage("elixir", sourceDirectory)
        query = new Query(language, elixirQuery)
        break
      default:
        throw new Error(`Unsupported language: ${ext}`)
    }

    const parser = new Parser()
    parser.setLanguage(language)
    parsers[parserKey] = { parser, query }
  }

  return parsers
}
