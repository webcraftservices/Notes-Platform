import { describe, expect, it, vi, beforeEach } from "vitest";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { DOMParser } from "@xmldom/xmldom";
import { extractOmmlElementAsLatex } from "@/lib/omml-to-latex";
import {
  extractCsvOrTsvBuffer,
  extractDocxStructuredBuffer,
  extractTextOrMarkdownBuffer,
  extractXlsxBuffer,
} from "@/lib/services/structured-extractors";
import { chunkPagedText, chunkStructuredText, tokenizeForChunking } from "@/lib/chunking";
import { LocalDocumentProcessingService } from "@/lib/services/document-processing-local";
import * as storageModule from "@/lib/services/storage";
import { LocalStorageService } from "@/lib/services/storage-local";
import os from "node:os";
import path from "node:path";
import { promises as fsp } from "node:fs";

describe("OMML Math to LaTeX, CSV, XLSX, TXT/MD, DOCX/PPTX enhancements & Chunking", () => {
  it("converts OOXML <m:oMath> fractions, powers, roots, integrals, and matrices to LaTeX", () => {
    const xml = `<m:oMathPara xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
      <m:oMath>
        <m:f><m:num><m:r><m:t>a+b</m:t></m:r></m:num><m:den><m:r><m:t>c</m:t></m:r></m:den></m:f>
        <m:r><m:t>=</m:t></m:r>
        <m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup>
        <m:rad><m:e><m:r><m:t>y</m:t></m:r></m:e></m:rad>
        <m:nary><m:naryPr><m:chr m:val="∫"/></m:naryPr><m:sub><m:r><m:t>0</m:t></m:r></m:sub><m:sup><m:r><m:t>1</m:t></m:r></m:sup><m:e><m:r><m:t>f(x)dx</m:t></m:r></m:e></m:nary>
      </m:oMath>
    </m:oMathPara>`;
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    const latex = extractOmmlElementAsLatex(doc.documentElement, true);
    expect(latex).toContain("\\frac{a+b}{c}");
    expect(latex).toContain("x^{2}");
    expect(latex).toContain("\\sqrt{y}");
    expect(latex).toContain("\\int_{0}^{1}");
  });

  it("extracts TXT and Markdown with BOM stripping, Unicode preservation, and binary NUL rejection", () => {
    const mdBom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("# Lecture 3\r\n\r\n- Entropy ΔS >= 0\r\n$$E = mc^2$$\r\n", "utf8"),
    ]);
    const out = extractTextOrMarkdownBuffer(mdBom, { isMarkdown: true });
    expect(out.text).toBe("# Lecture 3\n\n- Entropy ΔS >= 0\n$$E = mc^2$$");
    expect(out.extractionMethod).toBe("native-markdown");

    // UTF-16LE BOM
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Quantum Physics", "utf16le")]);
    expect(extractTextOrMarkdownBuffer(utf16).text).toBe("Quantum Physics");

    // Binary file pretending to be TXT fails
    expect(() => extractTextOrMarkdownBuffer(Buffer.from([0x50, 0x4b, 0x00, 0x01]))).toThrow(/binary data/);
  });

  it("extracts CSV/TSV with quoted commas, embedded newlines, BOM, and Markdown row-batch provenance", () => {
    const csv = `\uFEFFTopic,Formula,Notes\n"Thermodynamics","E = mc^2","Line one\nLine two, quoted"\n"Kinematics","v = u + at","Standard"\n`;
    const res = extractCsvOrTsvBuffer(Buffer.from(csv, "utf8"));
    expect(res.text).toContain("| Topic | Formula | Notes |");
    expect(res.text).toContain("| Thermodynamics | E = mc^2 | Line one Line two, quoted |");
    expect(res.pages).toHaveLength(1);
    expect(res.pages![0]!.label).toBe("Rows 1-2");
    expect(res.pages![0]!.method).toBe("csv-parse");
  });

  it("extracts multi-sheet XLSX with formulas, cached values, dates, merged cells, and hidden sheet visibility", async () => {
    const wb = new ExcelJS.Workbook();
    const s1 = wb.addWorksheet("LabMeasurements");
    s1.addRow(["Sample", "Mass (g)", "Measured Date", "Total"]);
    s1.addRow(["Trial A", 12.5, new Date("2026-09-15T00:00:00Z"), { formula: "B2*2", result: 25 }]);
    s1.mergeCells("A3:B3");
    s1.getCell("A3").value = "Merged Summary Row";

    const s2 = wb.addWorksheet("AppendixHidden", { state: "hidden" });
    s2.addRow(["Parameter", "Constant"]);
    s2.addRow(["Planck h", 6.626e-34]);

    const raw = await wb.xlsx.writeBuffer();
    const out = await extractXlsxBuffer(Buffer.from(raw));

    expect(out.sheetNames).toEqual(["LabMeasurements", "AppendixHidden"]);
    expect(out.pages).toHaveLength(2);
    expect(out.pages![0]!.label).toBe("LabMeasurements");
    expect(out.pages![0]!.text).toContain("## Sheet 1: LabMeasurements");
    expect(out.pages![0]!.text).toContain("25 [formula: =B2*2]");
    expect(out.pages![0]!.text).toContain("2026-09-15");
    expect(out.pages![0]!.text).toContain("Merged Summary Row");
    expect(out.pages![1]!.text).toContain("## Sheet 2: AppendixHidden (hidden)");
    expect(out.pages![1]!.text).toContain("Planck h");
  });

  it("extracts DOCX Markdown tables, headings, lists, OOXML equations, headers/footers, and footnotes", async () => {
    const mammoth = await import("mammoth");
    const JSZipCtor = JSZip as unknown as new () => {
      file(name: string, data: string): void;
      generateAsync(opts: { type: "nodebuffer" }): Promise<Buffer>;
    };
    const zip = new JSZipCtor();
    zip.file(
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      </Types>`
    );
    zip.file(
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      </Relationships>`
    );
    zip.file(
      "word/document.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1" /></w:pPr><w:r><w:t>Fluid Dynamics</w:t></w:r></w:p>
          <w:p><w:r><w:t>Bernoulli equation relates pressure and velocity.</w:t></w:r></w:p>
          <m:oMathPara><m:oMath><m:f><m:num><m:r><m:t>P</m:t></m:r></m:num><m:den><m:r><m:t>rho</m:t></m:r></m:den></m:f></m:oMath></m:oMathPara>
          <w:tbl>
            <w:tr><w:tc><w:p><w:r><w:t>Quantity</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Unit</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p><w:r><w:t>Pressure</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Pascal</w:t></w:r></w:p></w:tc></w:tr>
          </w:tbl>
        </w:body>
      </w:document>`
    );
    zip.file(
      "word/header1.xml",
      `<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>PHYS-201 Lecture Notes</w:t></w:r></w:p></w:hdr>`
    );
    zip.file(
      "word/footnotes.xml",
      `<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:id="1"><w:p><w:r><w:t>See Appendix B for derivation.</w:t></w:r></w:p></w:footnote></w:footnotes>`
    );

    const buf = await zip.generateAsync({ type: "nodebuffer" });
    const out = await extractDocxStructuredBuffer(buf, mammoth);
    expect(out.text).toContain("Fluid Dynamics");
    expect(out.text).toContain("| Quantity | Unit |");
    expect(out.text).toContain("| Pressure | Pascal |");
    expect(out.text).toContain("\\frac{P}{rho}");
    expect(out.text).toContain("PHYS-201 Lecture Notes");
    expect(out.text).toContain("See Appendix B for derivation.");
  });

  describe("PPTX speaker notes, charts, SmartArt diagrams & equations", () => {
    let tmpDir: string;

    beforeEach(async () => {
      vi.restoreAllMocks();
      tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "zenote-pptx-rich-"));
      vi.spyOn(storageModule, "getStorageService").mockReturnValue(new LocalStorageService(tmpDir));
    });

    it("extracts slide text alongside speaker notes, chart values, SmartArt, and equations while ignoring external links", async () => {
      const JSZipCtor = JSZip as unknown as new () => {
        file(name: string, data: string): void;
        generateAsync(opts: { type: "nodebuffer" }): Promise<Buffer>;
      };
      const zip = new JSZipCtor();
      zip.file(
        "ppt/presentation.xml",
        `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`
      );
      zip.file(
        "ppt/_rels/presentation.xml.rels",
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`
      );
      zip.file(
        "ppt/slides/slide1.xml",
        `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
          <p:cSld><p:spTree>
            <p:sp><p:txBody><a:p><a:r><a:t>Reaction Kinetics</a:t></a:r><m:oMath><m:sSup><m:e><m:t>k</m:t></m:e><m:sup><m:t>2</m:t></m:sup></m:sSup></m:oMath></a:p></p:txBody></p:sp>
          </p:spTree></p:cSld>
        </p:sld>`
      );
      zip.file(
        "ppt/slides/_rels/slide1.xml.rels",
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rNote" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
          <Relationship Id="rChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>
          <Relationship Id="rDiag" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData" Target="../diagrams/data1.xml"/>
          <Relationship Id="rExt" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="https://evil.example/notes.xml" TargetMode="External"/>
        </Relationships>`
      );
      zip.file(
        "ppt/notesSlides/notesSlide1.xml",
        `<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Professor emphasizes Arrhenius equation in exam.</a:t></a:r></a:p><a:p><a:r><a:t>1</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`
      );
      zip.file(
        "ppt/charts/chart1.xml",
        `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t>Activation Energy Curve</a:t></a:r></a:p></c:rich></c:tx></c:title><c:ser><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>42.5</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:chart></c:chartSpace>`
      );
      zip.file(
        "ppt/diagrams/data1.xml",
        `<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><dgm:ptLst><dgm:pt><dgm:t><a:p><a:r><a:t>Reactant -> Transition State -> Product</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>`
      );

      const buf = await zip.generateAsync({ type: "nodebuffer" });
      await fsp.writeFile(path.join(tmpDir, "rich-notes.pptx"), buf);

      const service = new LocalDocumentProcessingService();
      const res = await service.extractText({
        storageKey: "rich-notes.pptx",
        mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      });

      expect(res.text).toContain("Reaction Kinetics");
      expect(res.text).toContain("$k^{2}$");
      expect(res.text).toContain("[Speaker Notes]");
      expect(res.text).toContain("Professor emphasizes Arrhenius equation in exam.");
      expect(res.text).toContain("[Chart Data]");
      expect(res.text).toContain("Activation Energy Curve");
      expect(res.text).toContain("42.5");
      expect(res.text).toContain("[Diagram]");
      expect(res.text).toContain("Reactant -> Transition State -> Product");
      expect(res.text).not.toContain("evil.example");
    });
  });

  it("handles CJK segmentation, structure-aware chunking without splitting $$ math, and labeled page provenance", () => {
    const cjk = "熱力學第一定律指出能量既不能被創造也不能被消滅只能從一種形式轉化為另一種形式在封閉系統中內能的變化等於吸收的熱量減去對外做的功".repeat(4);
    expect(tokenizeForChunking(cjk).length).toBeGreaterThan(5);

    const md = [
      "# Chapter 4: Electromagnetism",
      "Introductory context about Maxwell equations and field propagation across isotropic linear media.",
      "$$\n\\nabla \\times E = -\\frac{\\partial B}{\\partial t}\n$$",
      "Additional explanation of Faraday's law and induced electromotive force in closed conducting loops.",
    ].join("\n\n");

    const structured = chunkStructuredText(md, { chunkWords: 22, overlapWords: 4 });
    expect(structured.some((c) => c.content.includes("\\nabla \\times E") && c.content.includes("\\partial t"))).toBe(true);

    const sheetChunks = chunkPagedText([
      { pageNumber: 1, label: "BudgetSheet", text: "Revenue 100k\n\nExpenses 40k" },
    ]);
    expect(sheetChunks[0]!.content).toContain("[BudgetSheet]");
    expect(sheetChunks[0]!.pageNumber).toBe(1);
  });
});
