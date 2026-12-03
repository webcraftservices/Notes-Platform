import { describe, expect, it } from "vitest";
import { resolveMaterialType, guessExtension } from "@/lib/mime";

describe("mime utilities", () => {
  it("recognizes audio/webm;codecs=opus as AUDIO", () => {
    expect(resolveMaterialType("audio/webm;codecs=opus")).toBe("AUDIO");
  });

  it("recognizes audio/webm; codecs=opus (with space) as AUDIO", () => {
    expect(resolveMaterialType("audio/webm; codecs=opus")).toBe("AUDIO");
  });

  it("guessExtension returns webm for audio/webm;codecs=opus", () => {
    expect(guessExtension("audio/webm;codecs=opus")).toBe("webm");
  });

  it("works for plain audio/webm", () => {
    expect(resolveMaterialType("audio/webm")).toBe("AUDIO");
    expect(guessExtension("audio/webm")).toBe("webm");
  });

  it("maps CSV/TSV to TEXT and XLSX spreadsheets to OTHER while rejecting legacy binary .doc/.ppt", () => {
    expect(resolveMaterialType("text/csv")).toBe("TEXT");
    expect(resolveMaterialType("text/tab-separated-values")).toBe("TEXT");
    expect(resolveMaterialType("text/markdown")).toBe("TEXT");
    expect(resolveMaterialType("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")).toBe("OTHER");
    expect(resolveMaterialType("image/tiff")).toBe("IMAGE");
    expect(resolveMaterialType("image/jpg")).toBe("IMAGE");
    expect(resolveMaterialType("image/bmp")).toBe("IMAGE");
    expect(resolveMaterialType("image/x-ms-bmp")).toBe("IMAGE");
    expect(guessExtension("image/jpg")).toBe("jpg");
    expect(guessExtension("image/bmp")).toBe("bmp");
    expect(resolveMaterialType("application/msword")).toBeNull();
    expect(resolveMaterialType("application/vnd.ms-powerpoint")).toBeNull();
  });
});
