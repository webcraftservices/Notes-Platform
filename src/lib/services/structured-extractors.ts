import { DOMParser } from "@xmldom/xmldom";
import { parse as parseCsvSync } from "csv-parse/sync";
import ExcelJS from "exceljs";
import TurndownService from "turndown";
import { gfm as turndownGfm } from "turndown-plugin-gfm";
import { extractOmmlElementAsLatex } from "@/lib/omml-to-latex";
import type { ExtractedDocumentPage } from "./interfaces";

export const MAX_TEXT_FILE_BYTES = 5 * 1024 * 1024; // 5 MB for plain text/CSV
export const MAX_CSV_ROWS = 5_000;
export const MAX_CSV_COLS = 100;
export const MAX_CSV_CELL_CHARS = 2_000;
export const CSV_ROWS_PER_PAGE_BATCH = 60;

export const MAX_XLSX_ZIP_ENTRIES = 1_500;
export const MAX_XLSX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
export const MAX_XLSX_SHEETS = 30;
export const MAX_XLSX_ROWS_PER_SHEET = 3_000;
export const MAX_XLSX_COLS_PER_ROW = 80;

const MAX_DOCX_XML_ENTRIES = 1_000;
const MAX_DOCX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_DOCX_PART_XML_BYTES = 4 * 1024 * 1024;

export interface StructuredExtractionOutput {
  text: string;
  pages?: ExtractedDocumentPage[];
  warnings?: string[];
  sheetNames?: string[];
  extractionMethod: string;
}

/** Strips UTF-8/UTF-16 BOM, validates non-binary text, and normalizes newlines. */
export function decodeTextBuffer(buffer: Buffer): { text: string; warnings: string[] } {
  const warnings: string[] = [];
  if (buffer.byteLength === 0) return { text: "", warnings };

  let raw = "";
  if (buffer.byteLength >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    raw = buffer.subarray(2).toString("utf16le");
  } else if (buffer.byteLength >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.from(buffer.subarray(2));
    for (let i = 0; i + 1 < swapped.length; i += 2) {
      const tmp = swapped[i]!;
      swapped[i] = swapped[i + 1]!;
      swapped[i + 1] = tmp;
    }
    raw = swapped.toString("utf16le");
  } else {
    if (buffer.subarray(0, Math.min(buffer.byteLength, 8192)).includes(0x00)) {
      throw new Error("This file contains binary data rather than readable text.");
    }
    raw = buffer.toString("utf8");
    if (raw.charCodeAt(0) === 0xfeff) {
      raw = raw.slice(1);
    }
  }

  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  const replacementCount = (normalized.match(/\uFFFD/g) ?? []).length;
  if (replacementCount > 5 && replacementCount / Math.max(1, normalized.length) > 0.05) {
    warnings.push("Text file contained invalid UTF-8 sequences that were replaced with placeholder glyphs.");
  }
  return { text: normalized, warnings };
}

export function extractTextOrMarkdownBuffer(
  buffer: Buffer,
  options?: { isMarkdown?: boolean; signal?: AbortSignal }
): StructuredExtractionOutput {
  options?.signal?.throwIfAborted();
  const { text, warnings } = decodeTextBuffer(buffer);
  return {
    text,
    warnings: warnings.length > 0 ? warnings : undefined,
    extractionMethod: options?.isMarkdown ? "native-markdown" : "native-text",
  };
}

function escapeMdCell(raw: string): string {
  return raw
    .replace(/\r\n?|\n/g, " ")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ")
    .trim();
}

function detectCsvDelimiter(sample: string, explicitTsv: boolean): string {
  if (explicitTsv) return "\t";
  const firstLine = sample.split(/\r?\n/, 1)[0] ?? "";
  const candidates = [",", ";", "\t", "|"];
  let best = ",";
  let bestCount = 0;
  for (const delim of candidates) {
    const count = firstLine.split(delim).length - 1;
    if (count > bestCount) {
      bestCount = count;
      best = delim;
    }
  }
  return best;
}

function rowsToMarkdownTable(headers: string[], rows: string[][]): string {
  const colCount = Math.max(headers.length, ...rows.map((r) => r.length), 1);
  const padRow = (row: string[]) =>
    Array.from({ length: colCount }, (_, i) => escapeMdCell(row[i] ?? ""));
  const hdr = padRow(headers);
  const sep = hdr.map(() => "---");
  const lines = [
    `| ${hdr.join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
    ...rows.map((r) => `| ${padRow(r).join(" | ")} |`),
  ];
  return lines.join("\n");
}

export function extractCsvOrTsvBuffer(
  buffer: Buffer,
  options?: { isTsv?: boolean; signal?: AbortSignal }
): StructuredExtractionOutput {
  options?.signal?.throwIfAborted();
  const { text: decoded, warnings } = decodeTextBuffer(buffer);
  if (!decoded) {
    return { text: "", extractionMethod: options?.isTsv ? "csv-parse-tsv" : "csv-parse" };
  }

  const delimiter = detectCsvDelimiter(decoded.slice(0, 4096), Boolean(options?.isTsv));
  let records: string[][];
  try {
    records = parseCsvSync(decoded, {
      delimiter,
      bom: true,
      relax_column_count: true,
      skip_empty_lines: true,
      to_line: MAX_CSV_ROWS + 1,
    }) as string[][];
  } catch (err) {
    throw new Error(
      `Couldn't parse this CSV/TSV file: ${err instanceof Error ? err.message : "malformed delimited syntax"}.`
    );
  }

  if (records.length === 0) {
    return { text: "", extractionMethod: options?.isTsv ? "csv-parse-tsv" : "csv-parse" };
  }

  if (records.length > MAX_CSV_ROWS) {
    records = records.slice(0, MAX_CSV_ROWS);
    warnings.push(`CSV truncated at ${MAX_CSV_ROWS.toLocaleString("en-US")} rows to stay within resource limits.`);
  }

  const sanitizedRows = records.map((row) => {
    const sliced = row.length > MAX_CSV_COLS ? row.slice(0, MAX_CSV_COLS) : row;
    return sliced.map((cell) => {
      const s = String(cell ?? "");
      return s.length > MAX_CSV_CELL_CHARS ? `${s.slice(0, MAX_CSV_CELL_CHARS)}…` : s;
    });
  });

  const headers = sanitizedRows[0]!;
  const bodyRows = sanitizedRows.slice(1);
  if (bodyRows.length === 0) {
    const singleTable = rowsToMarkdownTable(headers, []);
    return {
      text: singleTable,
      pages: [{ pageNumber: 1, text: singleTable, label: "Table rows 1-1", method: "csv-parse" }],
      warnings: warnings.length > 0 ? warnings : undefined,
      extractionMethod: options?.isTsv ? "csv-parse-tsv" : "csv-parse",
    };
  }

  const pages: ExtractedDocumentPage[] = [];
  for (let start = 0; start < bodyRows.length; start += CSV_ROWS_PER_PAGE_BATCH) {
    const batch = bodyRows.slice(start, start + CSV_ROWS_PER_PAGE_BATCH);
    const md = rowsToMarkdownTable(headers, batch);
    const pageNum = pages.length + 1;
    pages.push({
      pageNumber: pageNum,
      text: md,
      label: `Rows ${start + 1}-${start + batch.length}`,
      method: "csv-parse",
    });
  }

  return {
    text: pages.map((p) => p.text).join("\n\n"),
    pages,
    warnings: warnings.length > 0 ? warnings : undefined,
    extractionMethod: options?.isTsv ? "csv-parse-tsv" : "csv-parse",
  };
}

function formatExcelCellValue(cell: ExcelJS.Cell): string {
  const val = cell.value;
  if (val === null || val === undefined) return "";
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? "" : val.toISOString().split("T")[0]!;
  }
  if (typeof val === "object") {
    const obj = val as unknown as Record<string, unknown>;
    if ("formula" in obj || "sharedFormula" in obj) {
      const formula = typeof obj.formula === "string" ? `=${obj.formula}` : "";
      const res = obj.result;
      const resText =
        res instanceof Date
          ? res.toISOString().split("T")[0]!
          : res !== undefined && res !== null && typeof res !== "object"
            ? String(res)
            : "";
      if (resText && formula) return `${resText} [formula: ${formula}]`;
      return resText || (formula ? `[formula: ${formula}]` : "");
    }
    if ("richText" in obj && Array.isArray(obj.richText)) {
      return (obj.richText as Array<{ text?: string }>).map((r) => r.text ?? "").join("");
    }
    if ("text" in obj && "hyperlink" in obj) {
      const txt = String(obj.text ?? "").trim();
      const href = String(obj.hyperlink ?? "").trim();
      return txt && href && txt !== href ? `${txt} (${href})` : txt || href;
    }
    if ("error" in obj) {
      return String(obj.error ?? "");
    }
  }
  return String(val);
}

/** Pre-verifies ZIP archive entry count & declared uncompressed size before invoking ExcelJS. */
async function verifyZipArchiveBounds(
  buffer: Buffer,
  maxEntries: number,
  maxUncompressedBytes: number
): Promise<void> {
  const JSZipModule = await import("jszip");
  const JSZip = (JSZipModule.default ?? JSZipModule) as {
    loadAsync: (b: Buffer) => Promise<{ files: Record<string, { _data?: { uncompressedSize?: number } | string }> }>;
  };
  let zip: { files: Record<string, { _data?: { uncompressedSize?: number } | string }> };
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    throw new Error("Couldn't read this workbook — it may be corrupted or not a valid .xlsx archive.");
  }
  const names = Object.keys(zip.files);
  if (names.length > maxEntries) {
    throw new Error(
      `This workbook exceeds the maximum supported archive entry count (${names.length} entries; limit is ${maxEntries}).`
    );
  }
  let totalUncompressed = 0;
  for (const name of names) {
    const entry = zip.files[name];
    const data = entry?._data;
    if (data && typeof data === "object" && typeof data.uncompressedSize === "number") {
      if (data.uncompressedSize < 0 || data.uncompressedSize > maxUncompressedBytes) {
        throw new Error("Workbook archive entry exceeds safety size limits.");
      }
      totalUncompressed += data.uncompressedSize;
      if (totalUncompressed > maxUncompressedBytes) {
        throw new Error("Workbook uncompressed content exceeds maximum safety size limits.");
      }
    }
  }
}

export async function extractXlsxBuffer(
  buffer: Buffer,
  options?: { signal?: AbortSignal }
): Promise<StructuredExtractionOutput> {
  options?.signal?.throwIfAborted();
  await verifyZipArchiveBounds(buffer, MAX_XLSX_ZIP_ENTRIES, MAX_XLSX_UNCOMPRESSED_BYTES);
  options?.signal?.throwIfAborted();

  const workbook = new ExcelJS.Workbook();
  try {
    // Pass as Uint8Array copy to satisfy ExcelJS Buffer/ArrayBuffer types cleanly on Node 22
    const safeBytes = Buffer.from(buffer);
    await workbook.xlsx.load(safeBytes as unknown as Parameters<ExcelJS.Workbook["xlsx"]["load"]>[0]);
  } catch {
    throw new Error("Couldn't read this Excel workbook — it may be corrupted or password-protected.");
  }

  options?.signal?.throwIfAborted();
  const warnings: string[] = [];
  const pages: ExtractedDocumentPage[] = [];
  const sheetNames: string[] = [];

  const worksheets = workbook.worksheets.slice(0, MAX_XLSX_SHEETS);
  if (workbook.worksheets.length > MAX_XLSX_SHEETS) {
    warnings.push(`Workbook truncated to the first ${MAX_XLSX_SHEETS} worksheets.`);
  }

  let pageNumber = 0;
  for (const sheet of worksheets) {
    options?.signal?.throwIfAborted();
    sheetNames.push(sheet.name);
    pageNumber += 1;

    const visibilityTag = sheet.state !== "visible" ? ` (${sheet.state})` : "";
    const extractedRows: string[][] = [];
    let rowLimitHit = false;

    sheet.eachRow({ includeEmpty: false }, (row, rowIdx) => {
      if (rowIdx > MAX_XLSX_ROWS_PER_SHEET) {
        rowLimitHit = true;
        return;
      }
      const maxCol = Math.min(MAX_XLSX_COLS_PER_ROW, Math.max(row.cellCount, row.actualCellCount));
      const cells: string[] = [];
      let hasNonEmpty = false;
      for (let colIdx = 1; colIdx <= maxCol; colIdx++) {
        const cell = row.getCell(colIdx);
        // Resolve merged-cell master value when empty slave cell references master
        const targetCell = cell.isMerged && cell.master && cell.master !== cell ? cell.master : cell;
        const formatted = formatExcelCellValue(targetCell);
        if (formatted.trim().length > 0) hasNonEmpty = true;
        cells.push(formatted);
      }
      if (hasNonEmpty) {
        extractedRows.push(cells);
      }
    });

    if (rowLimitHit) {
      warnings.push(`Sheet "${sheet.name}" truncated at ${MAX_XLSX_ROWS_PER_SHEET} rows.`);
    }

    const heading = `## Sheet ${pageNumber}: ${sheet.name}${visibilityTag}`;
    if (extractedRows.length === 0) {
      pages.push({
        pageNumber,
        text: `${heading}\n(Empty sheet)`,
        label: sheet.name,
        method: "exceljs",
      });
      continue;
    }

    // Trim trailing empty columns per sheet
    const usedWidth = Math.max(
      1,
      ...extractedRows.map((r) => {
        for (let i = r.length - 1; i >= 0; i--) {
          if (r[i]!.trim().length > 0) return i + 1;
        }
        return 1;
      })
    );
    const trimmedRows = extractedRows.map((r) => r.slice(0, usedWidth));
    const headers = trimmedRows[0]!;
    const body = trimmedRows.slice(1);
    const sheetMarkdown = `${heading}\n\n${rowsToMarkdownTable(headers, body)}`;

    pages.push({
      pageNumber,
      text: sheetMarkdown,
      label: sheet.name,
      method: "exceljs",
    });
  }

  return {
    text: pages.map((p) => p.text).join("\n\n"),
    pages,
    warnings: warnings.length > 0 ? warnings : undefined,
    sheetNames,
    extractionMethod: "exceljs",
  };
}

function createDocxTurndownService(): TurndownService {
  const td = new TurndownService({
    headingStyle: "atx",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    emDelimiter: "*",
    strongDelimiter: "**",
  });
  td.use(turndownGfm as unknown as TurndownService.Plugin);
  return td;
}

function parseXmlSafely(xml: string): Document | null {
  let hasFatal = false;
  const parser = new DOMParser({
    errorHandler: {
      warning: () => { },
      error: () => {
        hasFatal = true;
      },
      fatalError: () => {
        hasFatal = true;
      },
    },
  });
  try {
    const doc = parser.parseFromString(xml, "text/xml");
    return hasFatal ? null : doc;
  } catch {
    return null;
  }
}

function extractXmlEquationsAndNotes(xml: string, includeParagraphText = false): {
  equations: string[];
  plainText: string;
} {
  const doc = parseXmlSafely(xml);
  if (!doc) return { equations: [], plainText: "" };

  const equations: string[] = [];
  const collectMath = (node: Node) => {
    if (node.nodeType !== 1) return;
    const local = (node as Element).localName ?? node.nodeName.split(":").pop() ?? "";
    if (local === "oMathPara") {
      const latex = extractOmmlElementAsLatex(node, true);
      if (latex) equations.push(latex);
      return;
    }
    if (local === "oMath") {
      const latex = extractOmmlElementAsLatex(node, false);
      if (latex) equations.push(latex);
      return;
    }
    for (let i = 0; i < node.childNodes.length; i++) {
      collectMath(node.childNodes[i]!);
    }
  };
  collectMath(doc.documentElement);

  let plainText = "";
  if (includeParagraphText) {
    const paras: string[] = [];
    const pNodes = doc.getElementsByTagNameNS("*", "p");
    for (let i = 0; i < pNodes.length; i++) {
      const pNode = pNodes[i]!;
      let line = "";
      const walk = (n: Node) => {
        if (n.nodeType !== 1) return;
        const local = (n as Element).localName ?? n.nodeName.split(":").pop() ?? "";
        if (local === "oMath") {
          const latex = extractOmmlElementAsLatex(n, false);
          if (latex) line += ` ${latex} `;
          return;
        }
        if (local === "t" && n.nodeName.startsWith("w:")) {
          line += n.textContent ?? "";
          return;
        }
        for (let j = 0; j < n.childNodes.length; j++) {
          walk(n.childNodes[j]!);
        }
      };
      walk(pNode);
      const trimmed = line.replace(/\s+/g, " ").trim();
      if (trimmed) paras.push(trimmed);
    }
    plainText = paras.join("\n");
  }

  return { equations, plainText };
}

/**
 * Extracts structured Markdown from DOCX via Mammoth HTML -> Turndown (GFM tables, headings, lists)
 * plus an explicit OOXML pass for equations (`<m:oMath>` -> LaTeX), headers/footers, and footnotes.
 */
export async function extractDocxStructuredBuffer(
  buffer: Buffer,
  mammothModule: {
    convertToHtml: (input: { buffer: Buffer }) => Promise<{ value: string }>;
    extractRawText: (input: { buffer: Buffer }) => Promise<{ value: string }>;
  },
  options?: { signal?: AbortSignal }
): Promise<StructuredExtractionOutput> {
  options?.signal?.throwIfAborted();
  await verifyZipArchiveBounds(buffer, MAX_DOCX_XML_ENTRIES, MAX_DOCX_UNCOMPRESSED_BYTES).catch(() => {
    // Allow mammoth's own error handler to surface canonical corrupt DOCX error if unreadable
  });

  let markdown = "";
  const warnings: string[] = [];

  try {
    const htmlResult = await mammothModule.convertToHtml({ buffer });
    options?.signal?.throwIfAborted();
    if (htmlResult?.value) {
      const td = createDocxTurndownService();
      // Unwrap single/multiple <p> wrappers inside <td>/<th> so turndown-plugin-gfm renders Markdown pipe tables
      const normalizedHtml = htmlResult.value
        .replace(/<(t[dh])([^>]*)>([\s\S]*?)<\/\1>/gi, (_m, tag: string, attrs: string, inner: string) => {
          const flattened = inner
            .replace(/<p[^>]*>/gi, "")
            .replace(/<\/p>/gi, " ")
            .replace(/\s+/g, " ")
            .trim();
          return `<${tag}${attrs}>${flattened}</${tag}>`;
        })
        // Ensure first row becomes <thead><tr><th>...</th></tr></thead> if Mammoth emitted headerless <table><tr><td>
        .replace(/<table([^>]*)>(?![\s\S]*?<thead[\s>])([\s\S]*?)<\/table>/gi, (_m, attrs: string, body: string) => {
          const cleanedBody = body.replace(/^\s*<\/?tbody[^>]*>/gi, "").replace(/<\/tbody>\s*$/gi, "").trim();
          const firstRowMatch = /<tr[^>]*>([\s\S]*?)<\/tr>/i.exec(cleanedBody);
          if (!firstRowMatch) return `<table${attrs}>${body}</table>`;
          const headerCells = firstRowMatch[1]!.replace(/<td(\b[^>]*)>([\s\S]*?)<\/td>/gi, "<th$1>$2</th>");
          const restRows = cleanedBody.slice(firstRowMatch.index + firstRowMatch[0].length);
          return `<table${attrs}><thead><tr>${headerCells}</tr></thead><tbody>${restRows}</tbody></table>`;
        });
      markdown = td.turndown(normalizedHtml).replace(/\n{3,}/g, "\n\n").trim();
    }
  } catch {
    // Fall back to raw text if HTML -> Markdown hits malformed structure
  }

  if (!markdown) {
    const rawResult = await mammothModule.extractRawText({ buffer });
    options?.signal?.throwIfAborted();
    markdown = (rawResult?.value ?? "").trim();
  }

  // Secondary bounded OOXML scan for equations (<m:oMath>), headers/footers, and footnotes
  try {
    const JSZipModule = await import("jszip");
    const JSZip = (JSZipModule.default ?? JSZipModule) as {
      loadAsync: (b: Buffer) => Promise<{
        files: Record<string, { _data?: { uncompressedSize?: number }; async: (t: "string") => Promise<string> }>;
      }>;
    };
    const zip = await JSZip.loadAsync(buffer);
    const entryNames = Object.keys(zip.files);

    const extraEquations: string[] = [];
    const footnoteSections: string[] = [];
    const headerFooterParts: string[] = [];

    const readSmallXml = async (name: string): Promise<string | null> => {
      const entry = zip.files[name];
      if (!entry || !entry._data) return null;
      const sz = entry._data.uncompressedSize;
      if (typeof sz === "number" && sz > MAX_DOCX_PART_XML_BYTES) {
        warnings.push(`Skipped oversized DOCX XML part: ${name}`);
        return null;
      }
      const xml = await entry.async("string");
      return xml.length <= MAX_DOCX_PART_XML_BYTES ? xml : null;
    };

    if (zip.files["word/document.xml"]) {
      const docXml = await readSmallXml("word/document.xml");
      if (docXml) {
        const { equations } = extractXmlEquationsAndNotes(docXml, false);
        for (const eq of equations) {
          if (!markdown.includes(eq)) extraEquations.push(eq);
        }
      }
    }

    for (const name of entryNames) {
      options?.signal?.throwIfAborted();
      if (/^word\/(footnotes|endnotes)\.xml$/i.test(name)) {
        const xml = await readSmallXml(name);
        if (xml) {
          const { plainText } = extractXmlEquationsAndNotes(xml, true);
          if (plainText && !markdown.includes(plainText)) {
            footnoteSections.push(plainText);
          }
        }
      } else if (/^word\/(header|footer)\d*\.xml$/i.test(name)) {
        const xml = await readSmallXml(name);
        if (xml) {
          const { plainText } = extractXmlEquationsAndNotes(xml, true);
          if (plainText && !headerFooterParts.includes(plainText)) {
            headerFooterParts.push(plainText);
          }
        }
      }
    }

    const appendices: string[] = [];
    if (extraEquations.length > 0) {
      appendices.push(`## Equations\n${extraEquations.join("\n")}`);
    }
    if (footnoteSections.length > 0) {
      appendices.push(`## Footnotes & Endnotes\n${footnoteSections.join("\n\n")}`);
    }
    if (headerFooterParts.length > 0) {
      appendices.push(`## Headers & Footers\n${headerFooterParts.join("\n")}`);
    }
    if (appendices.length > 0) {
      markdown = [markdown, ...appendices].filter(Boolean).join("\n\n");
    }
  } catch {
    // Non-fatal: core Mammoth extraction already succeeded
  }

  return {
    text: markdown.trim(),
    warnings: warnings.length > 0 ? warnings : undefined,
    extractionMethod: "mammoth-markdown+ooxml",
  };
}
