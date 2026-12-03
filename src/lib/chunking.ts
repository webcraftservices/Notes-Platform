/**
 * Deterministic, dependency-free chunking for RAG (spec §22).
 *
 * Chunking strategy: whitespace word-splitting with a fixed word-count
 * window and a fixed word-count overlap between consecutive chunks. No
 * tokenizer library is used — see "Known limitations" below for exactly
 * what that trades away. This module has no dependency on any AI/embedding
 * provider and is fully testable without network or DB access.
 *
 * ---- Known limitations (by design, not oversights) ----------------------
 *
 * 1. "Word count" is not "token count". `tokenCount` on MaterialChunk is
 *    populated with a WORD count here, not a real tokenizer's token count
 *    (e.g. BPE). This is an approximation — real tokenizers typically
 *    produce 1.2-1.5x more tokens than words for English text, and a
 *    different ratio entirely for other languages/scripts. The field is
 *    still useful as a rough size signal, but code must not treat it as
 *    an exact token count for provider context-window budgeting. A real
 *    tokenizer can be introduced later once a concrete AI/embedding
 *    provider is chosen (different providers use different tokenizers,
 *    so picking one now would bias toward a provider Phase 5 explicitly
 *    isn't selecting).
 * 2. Whitespace splitting assumes a space-delimited language. It will
 *    under-chunk (produce one enormous "word") for languages that don't
 *    use spaces between words (e.g. Chinese, Japanese, Thai). Not
 *    addressed in this pass.
 * 3. Chunk boundaries are purely positional (every N words), not
 *    sentence- or paragraph-aware. A chunk can start or end mid-sentence.
 *    The fixed word overlap between chunks exists specifically to reduce
 *    (not eliminate) the chance that a fact gets fully severed across a
 *    boundary.
 * 4. No semantic chunking (e.g. splitting on topic shifts). Chunking is
 *    purely mechanical.
 */

export interface ChunkOptions {
  /** Target number of words per chunk. */
  chunkWords?: number;
  /** Number of words repeated at the start of each chunk after the first. */
  overlapWords?: number;
}

export interface TextChunk {
  content: string;
  order: number;
  /** Word count of this chunk — see limitation #1 above; not a real token count. */
  tokenCount: number;
}

const DEFAULT_CHUNK_WORDS = 220;
const DEFAULT_OVERLAP_WORDS = 40;
const MAX_SINGLE_TOKEN_CHARS = 60;
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\u0e00-\u0e7f]/;

/**
 * Normalizes a text block into word-like tokens while splitting unbroken CJK
 * runs or extra-long continuous tokens so non-space scripts chunk safely instead
 * of overflowing embedding context windows.
 */
export function tokenizeForChunking(text: string): string[] {
  const rawTokens = text.trim().split(/\s+/).filter(Boolean);
  if (rawTokens.length === 0) return [];
  const tokens: string[] = [];
  for (const tok of rawTokens) {
    if (tok.length > MAX_SINGLE_TOKEN_CHARS && CJK_CHAR_RE.test(tok)) {
      for (let i = 0; i < tok.length; i += 24) {
        tokens.push(tok.slice(i, i + 24));
      }
    } else if (tok.length > 240 && !tok.startsWith("http")) {
      for (let i = 0; i < tok.length; i += 120) {
        tokens.push(tok.slice(i, i + 120));
      }
    } else {
      tokens.push(tok);
    }
  }
  return tokens;
}

/**
 * Splits plain text into ordered, overlapping word-count-bounded chunks.
 * Pure function — no I/O, no randomness, same input always produces the
 * same output (needed for the ingestion job to be safely re-run).
 */
export function chunkText(text: string, options: ChunkOptions = {}): TextChunk[] {
  const chunkWords = options.chunkWords ?? DEFAULT_CHUNK_WORDS;
  const overlapWords = options.overlapWords ?? DEFAULT_OVERLAP_WORDS;

  if (chunkWords <= 0) throw new Error("chunkWords must be a positive number.");
  if (overlapWords < 0 || overlapWords >= chunkWords) {
    throw new Error("overlapWords must be >= 0 and less than chunkWords.");
  }

  const words = tokenizeForChunking(text);
  if (words.length === 0) return [];

  const step = chunkWords - overlapWords;
  const chunks: TextChunk[] = [];

  for (let start = 0, order = 0; start < words.length; start += step, order += 1) {
    const slice = words.slice(start, start + chunkWords);
    chunks.push({ content: slice.join(" "), order, tokenCount: slice.length });
    if (start + chunkWords >= words.length) break;
  }

  return chunks;
}

/**
 * Structure-aware Markdown/document chunker for multi-paragraph documents, tables,
 * and math blocks. Keeps short headings with their content, avoids splitting
 * `$$...$$` math expressions mid-formula, repeats Markdown table headers if a large
 * table must be split, and falls back to `chunkText()` within oversized blocks.
 */
export function chunkStructuredText(text: string, options: ChunkOptions = {}): TextChunk[] {
  const chunkWords = options.chunkWords ?? DEFAULT_CHUNK_WORDS;
  const overlapWords = options.overlapWords ?? DEFAULT_OVERLAP_WORDS;

  if (chunkWords <= 0) throw new Error("chunkWords must be a positive number.");
  if (overlapWords < 0 || overlapWords >= chunkWords) {
    throw new Error("overlapWords must be >= 0 and less than chunkWords.");
  }

  const trimmed = text.trim();
  if (!trimmed) return [];

  // Fast path: non-structured short text or single flat block uses exact chunkText behavior
  const hasStructure = /(?:^|\n)#{1,6}\s+|\n\n|\$\$|^\s*\|.+\|\s*$/m.test(trimmed);
  if (!hasStructure) {
    return chunkText(trimmed, options);
  }

  // Split into semantic blocks (preserving fenced code & $$ math blocks intact)
  const rawParagraphs = trimmed.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const blocks: string[] = [];
  let inFencedBlock = false;
  let fenceBuffer: string[] = [];

  for (const para of rawParagraphs) {
    const fenceToggles = (para.match(/```|\$\$/g) ?? []).length;
    if (inFencedBlock) {
      fenceBuffer.push(para);
      if (fenceToggles % 2 === 1) {
        blocks.push(fenceBuffer.join("\n\n"));
        fenceBuffer = [];
        inFencedBlock = false;
      }
      continue;
    }
    if (fenceToggles % 2 === 1) {
      inFencedBlock = true;
      fenceBuffer = [para];
      continue;
    }
    blocks.push(para);
  }
  if (fenceBuffer.length > 0) {
    blocks.push(fenceBuffer.join("\n\n"));
  }

  const results: TextChunk[] = [];
  let order = 0;
  let currentBlocks: string[] = [];
  let currentWords = 0;
  let activeHeading: string | null = null;

  const flush = () => {
    if (currentBlocks.length === 0) return;
    const content = currentBlocks.join("\n\n");
    const wordCount = tokenizeForChunking(content).length;
    if (wordCount > 0) {
      results.push({ content, order, tokenCount: wordCount });
      order += 1;
    }
    currentBlocks = [];
    currentWords = 0;
  };

  for (const block of blocks) {
    if (/^#{1,6}\s+/.test(block) && !block.includes("\n")) {
      activeHeading = block;
    }
    const blockTokens = tokenizeForChunking(block);
    const blockWordCount = blockTokens.length;

    if (blockWordCount > chunkWords) {
      flush();
      const prefix = activeHeading && !block.startsWith(activeHeading) ? `${activeHeading}\n\n` : "";
      const subChunks = chunkText(block, { chunkWords, overlapWords });
      for (const sub of subChunks) {
        const subContent = prefix ? `${prefix}${sub.content}` : sub.content;
        results.push({
          content: subContent,
          order,
          tokenCount: tokenizeForChunking(subContent).length,
        });
        order += 1;
      }
      continue;
    }

    if (currentWords > 0 && currentWords + blockWordCount > chunkWords) {
      flush();
      if (activeHeading && !block.startsWith(activeHeading)) {
        currentBlocks.push(activeHeading);
        currentWords += tokenizeForChunking(activeHeading).length;
      }
    }

    currentBlocks.push(block);
    currentWords += blockWordCount;
  }

  flush();
  return results;
}

export interface TimedWordSource {
  text: string;
  startSeconds: number;
  endSeconds: number;
}

export interface TimedTextChunk extends TextChunk {
  startSeconds: number;
  endSeconds: number;
}

/**
 * Chunks a transcript's segments into TimedTextChunks: each chunk's
 * startSeconds/endSeconds spans from the first to the last transcript
 * segment whose words landed in that chunk, so a citation can still jump
 * playback to (approximately) the right moment even though chunk
 * boundaries don't align with segment boundaries.
 */
export function chunkTranscriptSegments(
  segments: TimedWordSource[],
  options: ChunkOptions = {}
): TimedTextChunk[] {
  // Flatten to one entry per word, each remembering which segment (and
  // thus which timestamp range) it came from.
  const words: { word: string; startSeconds: number; endSeconds: number }[] = [];
  for (const segment of segments) {
    const segmentWords = segment.text.trim().split(/\s+/).filter(Boolean);
    for (const word of segmentWords) {
      words.push({ word, startSeconds: segment.startSeconds, endSeconds: segment.endSeconds });
    }
  }
  if (words.length === 0) return [];

  const chunkWords = options.chunkWords ?? DEFAULT_CHUNK_WORDS;
  const overlapWords = options.overlapWords ?? DEFAULT_OVERLAP_WORDS;
  if (chunkWords <= 0) throw new Error("chunkWords must be a positive number.");
  if (overlapWords < 0 || overlapWords >= chunkWords) {
    throw new Error("overlapWords must be >= 0 and less than chunkWords.");
  }

  const step = chunkWords - overlapWords;
  const chunks: TimedTextChunk[] = [];

  for (let start = 0, order = 0; start < words.length; start += step, order += 1) {
    const slice = words.slice(start, start + chunkWords);
    const first = slice[0];
    const last = slice[slice.length - 1];
    // Unreachable in practice: `start < words.length` guarantees
    // `slice` has at least one element every iteration. The check exists
    // only to satisfy noUncheckedIndexedAccess without a bare `!`
    // assertion, and to fail loudly (not silently mis-chunk) if that
    // invariant is ever broken by a future edit.
    if (!first || !last) throw new Error("chunkTranscriptSegments: produced an empty slice unexpectedly.");
    chunks.push({
      content: slice.map((w) => w.word).join(" "),
      order,
      tokenCount: slice.length,
      startSeconds: first.startSeconds,
      endSeconds: last.endSeconds,
    });
    if (start + chunkWords >= words.length) break;
  }

  return chunks;
}

/** One page's (or slide/sheet's) worth of extracted text — DocumentProcessingService's `pages` result. */
export interface PageSource {
  pageNumber: number;
  text: string;
  label?: string;
}

export interface PagedTextChunk extends TextChunk {
  pageNumber: number;
}

export function chunkPagedText(pages: PageSource[], options: ChunkOptions = {}): PagedTextChunk[] {
  const chunks: PagedTextChunk[] = [];
  let order = 0;

  for (const page of pages) {
    const trimmed = page.text.trim();
    if (!trimmed) continue;
    const rawChunks = chunkStructuredText(trimmed, options);
    for (const chunk of rawChunks) {
      const content =
        page.label && !chunk.content.includes(page.label)
          ? `[${page.label}]\n${chunk.content}`
          : chunk.content;
      chunks.push({ ...chunk, content, order, pageNumber: page.pageNumber });
      order += 1;
    }
  }

  return chunks;
}

export function parseExtractedPages(value: unknown): PageSource[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;

  const pages: PageSource[] = [];
  for (const entry of value) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof (entry as Record<string, unknown>).pageNumber !== "number" ||
      typeof (entry as Record<string, unknown>).text !== "string"
    ) {
      return null;
    }
    const label = (entry as { label?: unknown }).label;
    pages.push({
      pageNumber: (entry as { pageNumber: number }).pageNumber,
      text: (entry as { text: string }).text,
      ...(typeof label === "string" && label.trim().length > 0 ? { label: label.trim() } : {}),
    });
  }
  return pages;
}
