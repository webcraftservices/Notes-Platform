import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import {
  detectMagicFormat,
  validateDeclaredUploadMetadata,
  validateUploadedBytesSignature,
} from "@/lib/file-signature";

describe("file-signature magic-byte & extension validation (Phase H)", () => {
  it("rejects legacy binary Office files (.doc, .ppt, .xls) in upload metadata precheck", () => {
    const docCheck = validateDeclaredUploadMetadata("notes.doc", "application/msword");
    expect(docCheck.ok).toBe(false);
    if (!docCheck.ok) {
      expect(docCheck.status).toBe(415);
      expect(docCheck.code).toBe("UNSUPPORTED_LEGACY_FORMAT");
      expect(docCheck.message).toContain(".docx");
    }

    const pptCheck = validateDeclaredUploadMetadata("slides.ppt", "application/vnd.ms-powerpoint");
    expect(pptCheck.ok).toBe(false);

    const xlsCheck = validateDeclaredUploadMetadata("grades.xls", "application/vnd.ms-excel");
    expect(xlsCheck.ok).toBe(false);
  });

  it("rejects mismatched extension vs declared MIME type", () => {
    const spoofed = validateDeclaredUploadMetadata("photo.png", "application/pdf");
    expect(spoofed.ok).toBe(false);
    if (!spoofed.ok) {
      expect(spoofed.code).toBe("FILE_EXTENSION_MISMATCH");
    }

    expect(validateDeclaredUploadMetadata("notes.md", "text/markdown").ok).toBe(true);
    expect(validateDeclaredUploadMetadata("sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet").ok).toBe(true);
    expect(validateDeclaredUploadMetadata("data.csv", "text/csv").ok).toBe(true);
    expect(validateDeclaredUploadMetadata("photo.jpg", "image/jpg").ok).toBe(true);
    expect(validateDeclaredUploadMetadata("screenshot.bmp", "image/bmp").ok).toBe(true);
    expect(validateDeclaredUploadMetadata("diagram.bmp", "image/x-ms-bmp").ok).toBe(true);
  });

  it("rejects OLE2 legacy binary files even if renamed to .docx/.pptx/.xlsx", async () => {
    const ole2Header = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]);
    expect(detectMagicFormat(ole2Header)).toBe("ole2_legacy_office");

    const check = await validateUploadedBytesSignature({
      buffer: ole2Header,
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      filename: "fake.docx",
      isFullBuffer: true,
    });
    expect(check.valid).toBe(false);
    expect(check.userMessage).toContain("legacy binary Office");
  });

  it("rejects executable PE/ELF binaries regardless of declared MIME", async () => {
    const pe = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
    const check = await validateUploadedBytesSignature({
      buffer: pe,
      mimeType: "application/pdf",
      filename: "evil.pdf",
      isFullBuffer: true,
    });
    expect(check.valid).toBe(false);
    expect(check.detectedFormat).toBe("executable_pe_elf");
  });

  it("validates PDF, PNG, JPEG, WebP, WAV, MP4, UTF-8 text, and binary NUL rejection", async () => {
    expect(detectMagicFormat(Buffer.from("%PDF-1.7\n"))).toBe("pdf");
    expect(
      detectMagicFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]))
    ).toBe("png");
    expect(detectMagicFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpeg");
    expect(detectMagicFormat(Buffer.from("RIFF1234WEBP"))).toBe("webp");
    expect(detectMagicFormat(Buffer.from("RIFF1234WAVE"))).toBe("wav");
    expect(detectMagicFormat(Buffer.from([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00]))).toBe("bmp");

    const bmpCheck = await validateUploadedBytesSignature({
      buffer: Buffer.from([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00, 0x00, 0x00]),
      mimeType: "image/bmp",
      filename: "screen.bmp",
      isFullBuffer: true,
    });
    expect(bmpCheck.valid).toBe(true);
    expect(bmpCheck.detectedFormat).toBe("bmp");

    const textCheck = await validateUploadedBytesSignature({
      buffer: Buffer.from("Hello lecture notes\nLine 2", "utf8"),
      mimeType: "text/plain",
      isFullBuffer: true,
    });
    expect(textCheck.valid).toBe(true);

    const nulInCsv = await validateUploadedBytesSignature({
      buffer: Buffer.from([0x41, 0x2c, 0x42, 0x00, 0xff]),
      mimeType: "text/csv",
      isFullBuffer: true,
    });
    expect(nulInCsv.valid).toBe(false);
  });

  it("distinguishes OOXML subtypes (DOCX vs PPTX vs XLSX) inside ZIP containers", async () => {
    const JSZipCtor = JSZip as unknown as new () => {
      file(name: string, data: string): void;
      generateAsync(opts: { type: "nodebuffer" }): Promise<Buffer>;
    };
    const zipXlsx = new JSZipCtor();
    zipXlsx.file("xl/workbook.xml", "<workbook/>");
    const xlsxBuf = await zipXlsx.generateAsync({ type: "nodebuffer" });

    const goodXlsx = await validateUploadedBytesSignature({
      buffer: xlsxBuf,
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      isFullBuffer: true,
    });
    expect(goodXlsx.valid).toBe(true);
    expect(goodXlsx.detectedFormat).toBe("xlsx");

    // XLSX disguised as DOCX must fail OOXML subtype verification
    const badDocx = await validateUploadedBytesSignature({
      buffer: xlsxBuf,
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      isFullBuffer: true,
    });
    expect(badDocx.valid).toBe(false);
  });
});
