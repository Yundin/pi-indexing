// Semantic block parser, adapted from Kilo Code's processors/parser.ts (MIT).
import { readFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import * as path from "node:path"
import type { Node } from "web-tree-sitter"
import type { LanguageParser } from "./parser/language-parser.ts"
import { loadRequiredLanguageParsers } from "./parser/language-parser.ts"
import { parseMarkdown } from "./parser/markdown-parser.ts"
import { scannerExtensions, shouldUseFallbackChunking } from "./supported-extensions.ts"
import { MAX_BLOCK_CHARS, MIN_BLOCK_CHARS, MIN_CHUNK_REMAINDER_CHARS, MAX_CHARS_TOLERANCE_FACTOR, MAX_NODE_CHILDREN } from "./constants.ts"
import { createServiceLog } from "./log.ts"

const log = createServiceLog("indexing-parser")

export type CodeBlock = {
  file_path: string
  identifier: string | null
  type: string
  start_line: number
  end_line: number
  content: string
  segmentHash: string
  fileHash: string
}

export class CodeParser {
  private loadedParsers: LanguageParser = {}
  private pendingLoads: Map<string, Promise<LanguageParser>> = new Map()
  private failedParsers = new Set<string>()
  private parserFallbackNotified = new Set<string>()
  private readonly extensions: ReadonlySet<string>

  constructor(extensions: readonly string[] = scannerExtensions) {
    this.extensions = new Set(extensions)
  }

  async parseFile(
    filePath: string,
    options?: { content?: string; fileHash?: string },
  ): Promise<CodeBlock[]> {
    const ext = path.extname(filePath).toLowerCase()
    if (!this.isSupportedLanguage(ext)) {
      return []
    }

    let content: string
    let fileHash: string

    if (options?.content) {
      content = options.content
      fileHash = options.fileHash || this.createFileHash(content)
    } else {
      try {
        content = await readFile(filePath, "utf8")
        fileHash = this.createFileHash(content)
      } catch (error) {
        log.error(`error reading file ${filePath}: ${error instanceof Error ? error.message : String(error)}`)
        return []
      }
    }

    return this.parseContent(filePath, content, fileHash)
  }

  private isSupportedLanguage(extension: string): boolean {
    return this.extensions.has(extension)
  }

  private createFileHash(content: string): string {
    return createHash("sha256").update(content).digest("hex")
  }

  private async parseContent(filePath: string, content: string, fileHash: string): Promise<CodeBlock[]> {
    const ext = path.extname(filePath).slice(1).toLowerCase()
    const seenSegmentHashes = new Set<string>()

    if (ext === "md" || ext === "markdown") {
      return this.parseMarkdownContent(filePath, content, fileHash, seenSegmentHashes)
    }

    if (shouldUseFallbackChunking(`.${ext}`)) {
      return this.performFallbackChunking(filePath, content, fileHash, seenSegmentHashes)
    }

    if (this.failedParsers.has(ext)) {
      return this.performFallbackChunking(filePath, content, fileHash, seenSegmentHashes)
    }

    if (!this.loadedParsers[ext]) {
      const pendingLoad = this.pendingLoads.get(ext)
      if (pendingLoad) {
        try {
          await pendingLoad
        } catch (error) {
          return this.fallbackForUnavailableParser(ext, filePath, content, fileHash, seenSegmentHashes, error)
        }
      } else {
        const loadPromise = loadRequiredLanguageParsers([filePath])
        this.pendingLoads.set(ext, loadPromise)
        try {
          const newParsers = await loadPromise
          if (newParsers) {
            this.loadedParsers = { ...this.loadedParsers, ...newParsers }
          }
        } catch (error) {
          return this.fallbackForUnavailableParser(ext, filePath, content, fileHash, seenSegmentHashes, error)
        } finally {
          this.pendingLoads.delete(ext)
        }
      }
    }

    const language = this.loadedParsers[ext]
    if (!language) {
      return this.fallbackForUnavailableParser(ext, filePath, content, fileHash, seenSegmentHashes)
    }

    const tree = language.parser.parse(content)
    const captures = tree ? language.query.captures(tree.rootNode) : []

    if (captures.length === 0) {
      if (content.length >= MIN_BLOCK_CHARS) {
        return this.performFallbackChunking(filePath, content, fileHash, seenSegmentHashes)
      }
      return []
    }

    const results: CodeBlock[] = []
    const queue: Node[] = Array.from(captures).map((capture) => capture.node)

    while (queue.length > 0) {
      const currentNode = queue.shift()!
      if (currentNode.text.length >= MIN_BLOCK_CHARS) {
        if (currentNode.text.length > MAX_BLOCK_CHARS * MAX_CHARS_TOLERANCE_FACTOR) {
          // A node can carry an extreme number of children (e.g. one giant
          // array literal in a data file). Beyond MAX_NODE_CHILDREN the node
          // is no longer a useful semantic unit: descending would visit every
          // child through the WASM boundary — seconds of CPU for a single
          // file — so it is chunked as a leaf instead. This also replaces the
          // old `queue.push(...children)` spread, which crashed with RangeError
          // on exactly these nodes (children are pushed one by one, preserving
          // order, without the engine's argument limit).
          const oversizedChildren = currentNode.children.filter((child) => child !== null)
          if (oversizedChildren.length > 0 && oversizedChildren.length <= MAX_NODE_CHILDREN) {
            for (const child of oversizedChildren) {
              queue.push(child)
            }
          } else {
            const chunkedBlocks = this.chunkLeafNodeByLines(currentNode, filePath, fileHash, seenSegmentHashes)
            results.push(...chunkedBlocks)
          }
        } else {
          const identifier =
            currentNode.childForFieldName("name")?.text ||
            currentNode.children.find((c) => c?.type === "identifier")?.text ||
            null
          const type = currentNode.type
          const start_line = currentNode.startPosition.row + 1
          const end_line = currentNode.endPosition.row + 1
          const blockContent = currentNode.text
          const contentPreview = blockContent.slice(0, 100)
          const segmentHash = createHash("sha256")
            .update(`${filePath}-${start_line}-${end_line}-${blockContent.length}-${contentPreview}`)
            .digest("hex")

          if (!seenSegmentHashes.has(segmentHash)) {
            seenSegmentHashes.add(segmentHash)
            results.push({
              file_path: filePath,
              identifier,
              type,
              start_line,
              end_line,
              content: blockContent,
              segmentHash,
              fileHash,
            })
          }
        }
      }
    }

    return results
  }

  private fallbackForUnavailableParser(
    ext: string,
    filePath: string,
    content: string,
    fileHash: string,
    seenSegmentHashes: Set<string>,
    error?: unknown,
  ): CodeBlock[] {
    this.failedParsers.add(ext)
    if (!this.parserFallbackNotified.has(ext)) {
      this.parserFallbackNotified.add(ext)
      const reason = error instanceof Error ? error.message : String(error ?? "parser unavailable")
      log.warn(`tree-sitter parser unavailable for .${ext}, using fallback chunking: ${reason}`)
    }
    return this.performFallbackChunking(filePath, content, fileHash, seenSegmentHashes)
  }

  private chunkTextByLines(
    lines: string[],
    filePath: string,
    fileHash: string,
    chunkType: string,
    seenSegmentHashes: Set<string>,
    baseStartLine = 1,
  ): CodeBlock[] {
    const chunks: CodeBlock[] = []
    let currentChunkLines: string[] = []
    let currentChunkLength = 0
    let chunkStartLineIndex = 0
    const effectiveMaxChars = MAX_BLOCK_CHARS * MAX_CHARS_TOLERANCE_FACTOR

    const finalizeChunk = (endLineIndex: number) => {
      if (currentChunkLength >= MIN_BLOCK_CHARS && currentChunkLines.length > 0) {
        const chunkContent = currentChunkLines.join("\n")
        const startLine = baseStartLine + chunkStartLineIndex
        const endLine = baseStartLine + endLineIndex
        const contentPreview = chunkContent.slice(0, 100)
        const segmentHash = createHash("sha256")
          .update(`${filePath}-${startLine}-${endLine}-${chunkContent.length}-${contentPreview}`)
          .digest("hex")

        if (!seenSegmentHashes.has(segmentHash)) {
          seenSegmentHashes.add(segmentHash)
          chunks.push({
            file_path: filePath,
            identifier: null,
            type: chunkType,
            start_line: startLine,
            end_line: endLine,
            content: chunkContent,
            segmentHash,
            fileHash,
          })
        }
      }
      currentChunkLines = []
      currentChunkLength = 0
      chunkStartLineIndex = endLineIndex + 1
    }

    const createSegmentBlock = (segment: string, originalLineNumber: number, startCharIndex: number) => {
      const segmentPreview = segment.slice(0, 100)
      const segmentHash = createHash("sha256")
        .update(`${filePath}-${originalLineNumber}-${originalLineNumber}-${startCharIndex}-${segment.length}-${segmentPreview}`)
        .digest("hex")

      if (!seenSegmentHashes.has(segmentHash)) {
        seenSegmentHashes.add(segmentHash)
        chunks.push({
          file_path: filePath,
          identifier: null,
          type: `${chunkType}_segment`,
          start_line: originalLineNumber,
          end_line: originalLineNumber,
          content: segment,
          segmentHash,
          fileHash,
        })
      }
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const lineLength = line.length + (i < lines.length - 1 ? 1 : 0)
      const originalLineNumber = baseStartLine + i

      if (lineLength > effectiveMaxChars) {
        if (currentChunkLines.length > 0) {
          finalizeChunk(i - 1)
        }

        let remainingLineContent = line
        let currentSegmentStartChar = 0
        while (remainingLineContent.length > 0) {
          const segment = remainingLineContent.substring(0, MAX_BLOCK_CHARS)
          remainingLineContent = remainingLineContent.substring(MAX_BLOCK_CHARS)
          createSegmentBlock(segment, originalLineNumber, currentSegmentStartChar)
          currentSegmentStartChar += MAX_BLOCK_CHARS
        }
        chunkStartLineIndex = i + 1
        continue
      }

      if (currentChunkLength > 0 && currentChunkLength + lineLength > effectiveMaxChars) {
        let splitIndex = i - 1
        let remainderLength = 0
        for (let j = i; j < lines.length; j++) {
          remainderLength += lines[j].length + (j < lines.length - 1 ? 1 : 0)
        }

        if (
          currentChunkLength >= MIN_BLOCK_CHARS &&
          remainderLength < MIN_CHUNK_REMAINDER_CHARS &&
          currentChunkLines.length > 1
        ) {
          for (let k = i - 2; k >= chunkStartLineIndex; k--) {
            const potentialChunkLines = lines.slice(chunkStartLineIndex, k + 1)
            const potentialChunkLength = potentialChunkLines.join("\n").length + 1
            const potentialNextChunkLines = lines.slice(k + 1)
            const potentialNextChunkLength = potentialNextChunkLines.join("\n").length + 1

            if (potentialChunkLength >= MIN_BLOCK_CHARS && potentialNextChunkLength >= MIN_CHUNK_REMAINDER_CHARS) {
              splitIndex = k
              break
            }
          }
        }

        finalizeChunk(splitIndex)

        if (i >= chunkStartLineIndex) {
          currentChunkLines.push(line)
          currentChunkLength += lineLength
        } else {
          i = chunkStartLineIndex - 1
          continue
        }
      } else {
        currentChunkLines.push(line)
        currentChunkLength += lineLength
      }
    }

    if (currentChunkLines.length > 0) {
      finalizeChunk(lines.length - 1)
    }

    return chunks
  }

  private performFallbackChunking(
    filePath: string,
    content: string,
    fileHash: string,
    seenSegmentHashes: Set<string>,
  ): CodeBlock[] {
    const lines = content.split("\n")
    return this.chunkTextByLines(lines, filePath, fileHash, "fallback_chunk", seenSegmentHashes)
  }

  private chunkLeafNodeByLines(
    node: Node,
    filePath: string,
    fileHash: string,
    seenSegmentHashes: Set<string>,
  ): CodeBlock[] {
    const lines = node.text.split("\n")
    const baseStartLine = node.startPosition.row + 1
    return this.chunkTextByLines(lines, filePath, fileHash, node.type, seenSegmentHashes, baseStartLine)
  }

  private processMarkdownSection(
    lines: string[],
    filePath: string,
    fileHash: string,
    type: string,
    seenSegmentHashes: Set<string>,
    startLine: number,
    identifier: string | null = null,
  ): CodeBlock[] {
    const content = lines.join("\n")

    if (content.trim().length < MIN_BLOCK_CHARS) {
      return []
    }

    const needsChunking =
      content.length > MAX_BLOCK_CHARS * MAX_CHARS_TOLERANCE_FACTOR ||
      lines.some((line) => line.length > MAX_BLOCK_CHARS * MAX_CHARS_TOLERANCE_FACTOR)

    if (needsChunking) {
      const chunks = this.chunkTextByLines(lines, filePath, fileHash, type, seenSegmentHashes, startLine)
      if (identifier) {
        chunks.forEach((chunk) => {
          chunk.identifier = identifier
        })
      }
      return chunks
    }

    const endLine = startLine + lines.length - 1
    const contentPreview = content.slice(0, 100)
    const segmentHash = createHash("sha256")
      .update(`${filePath}-${startLine}-${endLine}-${content.length}-${contentPreview}`)
      .digest("hex")

    if (!seenSegmentHashes.has(segmentHash)) {
      seenSegmentHashes.add(segmentHash)
      return [
        {
          file_path: filePath,
          identifier,
          type,
          start_line: startLine,
          end_line: endLine,
          content,
          segmentHash,
          fileHash,
        },
      ]
    }

    return []
  }

  private parseMarkdownContent(
    filePath: string,
    content: string,
    fileHash: string,
    seenSegmentHashes: Set<string>,
  ): CodeBlock[] {
    const lines = content.split("\n")
    const markdownCaptures = parseMarkdown(content) || []

    if (markdownCaptures.length === 0) {
      return this.processMarkdownSection(lines, filePath, fileHash, "markdown_content", seenSegmentHashes, 1)
    }

    const results: CodeBlock[] = []
    let lastProcessedLine = 0

    const firstHeaderLine = markdownCaptures[0].node.startPosition.row
    if (firstHeaderLine > 0) {
      const preHeaderLines = lines.slice(0, firstHeaderLine)
      const preHeaderBlocks = this.processMarkdownSection(
        preHeaderLines,
        filePath,
        fileHash,
        "markdown_content",
        seenSegmentHashes,
        1,
      )
      results.push(...preHeaderBlocks)
    }

    for (let i = 0; i < markdownCaptures.length; i += 2) {
      const nameCapture = markdownCaptures[i]
      if (i + 1 >= markdownCaptures.length) break
      const definitionCapture = markdownCaptures[i + 1]
      if (!definitionCapture) continue

      const startLine = definitionCapture.node.startPosition.row + 1
      const endLine = definitionCapture.node.endPosition.row + 1
      const sectionLines = lines.slice(startLine - 1, endLine)

      const headerMatch = nameCapture.name.match(/\.h(\d)$/)
      const headerLevel = headerMatch ? parseInt(headerMatch[1]) : 1
      const headerText = nameCapture.node.text

      const sectionBlocks = this.processMarkdownSection(
        sectionLines,
        filePath,
        fileHash,
        `markdown_header_h${headerLevel}`,
        seenSegmentHashes,
        startLine,
        headerText,
      )
      results.push(...sectionBlocks)

      lastProcessedLine = endLine
    }

    if (lastProcessedLine < lines.length) {
      const remainingLines = lines.slice(lastProcessedLine)
      const remainingBlocks = this.processMarkdownSection(
        remainingLines,
        filePath,
        fileHash,
        "markdown_content",
        seenSegmentHashes,
        lastProcessedLine + 1,
      )
      results.push(...remainingBlocks)
    }

    return results
  }
}
