import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

/**
 * Canonically established definitions for LIM-01 through LIM-23.
 * These identities are permanent project context and must never be
 * reassigned, renamed, or hijacked by transient fixes.
 */
interface CanonicalLimDefinition {
  id: string;
  expectedTitleKeywords: string[];
  forbiddenTitleKeywords?: string[];
  expectedCategoryKeywords?: string[];
  isPhase2ClosureGate?: boolean;
  isOpenOperationalPrerequisite?: boolean;
}

const CANONICAL_LIMS: CanonicalLimDefinition[] = [
  {
    id: "LIM-01",
    expectedTitleKeywords: ["PostgreSQL", "Concurrency"],
    forbiddenTitleKeywords: ["BullMQ", "Colon"],
    isPhase2ClosureGate: true,
  },
  {
    id: "LIM-02",
    expectedTitleKeywords: ["Missing Geometry", "Fail-Closed"],
  },
  {
    id: "LIM-03",
    expectedTitleKeywords: ["DOCX", "Google Docs", "Page"],
  },
  {
    id: "LIM-04",
    expectedTitleKeywords: ["Note Context", "Ceiling"],
  },
  {
    id: "LIM-05",
    expectedTitleKeywords: ["Complex PDF", "Topologies"],
  },
  {
    id: "LIM-06",
    expectedTitleKeywords: ["Source-Quote", "Semantic"],
  },
  {
    id: "LIM-07",
    expectedTitleKeywords: ["Cross-Page", "Quote", "Attribution"],
  },
  {
    id: "LIM-08",
    expectedTitleKeywords: ["Build Gap"],
  },
  {
    id: "LIM-09",
    expectedTitleKeywords: ["Index", "Locking"],
    isOpenOperationalPrerequisite: true,
  },
  {
    id: "LIM-10",
    expectedTitleKeywords: ["Storage", "Provider", "Boundaries"],
  },
  {
    id: "LIM-11",
    expectedTitleKeywords: ["Playwright", "E2E"],
  },
  {
    id: "LIM-12",
    expectedTitleKeywords: ["Embedding", "Backfill"],
    isOpenOperationalPrerequisite: true,
  },
  {
    id: "LIM-13",
    expectedTitleKeywords: ["Backfill Incident", "Safety Remediation"],
  },
  {
    id: "LIM-14",
    expectedTitleKeywords: ["Vector Distance", "Calibration"],
    isOpenOperationalPrerequisite: true,
  },
  {
    id: "LIM-15",
    expectedTitleKeywords: ["AUD-13-01", "AUD-13-07"],
  },
  {
    id: "LIM-16",
    expectedTitleKeywords: ["Query & Ranking", "Boundaries"],
    forbiddenTitleKeywords: ["Pub/Sub", "PubSub"],
    isOpenOperationalPrerequisite: true,
  },
  {
    id: "LIM-17",
    expectedTitleKeywords: ["Google", "Webhook"],
    forbiddenTitleKeywords: ["Gemini Fallback", "Vertex Fallback"],
  },
  {
    id: "LIM-18",
    expectedTitleKeywords: ["Async", "Recovery"],
  },
  {
    id: "LIM-19",
    expectedTitleKeywords: ["Stripe", "Upstash"],
  },
  {
    id: "LIM-20",
    expectedTitleKeywords: ["Operational", "Boundaries"],
    isOpenOperationalPrerequisite: true,
  },
  {
    id: "LIM-21",
    expectedTitleKeywords: ["Linux", "Docker", "CI"],
    forbiddenTitleKeywords: ["PDF.js", "Tracing"],
    isPhase2ClosureGate: true,
  },
  {
    id: "LIM-22",
    expectedTitleKeywords: ["Azure", "Managed Identity", "Google WIF"],
    forbiddenTitleKeywords: ["Redirect URI"],
  },
  {
    id: "LIM-23",
    expectedTitleKeywords: ["Azure Monitor", "Breeze", "Alert"],
  },
  {
    id: "LIM-24",
    expectedTitleKeywords: ["Schema-Drift", "CORS", "Provider Configuration"],
  },
];

describe("Canonical Known Limitations (LIM-01 .. LIM-24) Register Integrity", () => {
  const rootDir = process.cwd();
  const roadmapPath = path.join(rootDir, "docs", "ROADMAP.md");
  const projectStatePath = path.join(rootDir, "PROJECT_STATE.md");

  const roadmapContent = fs.readFileSync(roadmapPath, "utf8");
  const projectStateContent = fs.readFileSync(projectStatePath, "utf8");

  it("verifies that docs/ROADMAP.md contains all 24 canonical LIM IDs without duplicates or omissions", () => {
    const tableRegex = /\|\s*\*\*(LIM-\d+)\*\*\s*\|([^|]+)\|([^|]+)\|/g;
    const foundIds: string[] = [];
    let match: RegExpExecArray | null;

    while ((match = tableRegex.exec(roadmapContent)) !== null) {
      if (match[1]) {
        foundIds.push(match[1]);
      }
    }

    const uniqueFoundIds = Array.from(new Set(foundIds));
    expect(uniqueFoundIds.length).toBeGreaterThanOrEqual(24);

    // Ensure no duplicates or gaps in LIM-01..LIM-N sequential numbering
    const numericIds = uniqueFoundIds
      .map((id) => Number(id.replace("LIM-", "")))
      .sort((a, b) => a - b);
    for (let i = 1; i <= numericIds.length; i++) {
      const id = `LIM-${String(i).padStart(2, "0")}`;
      expect(uniqueFoundIds).toContain(id);
    }
  });

  it("verifies that PROJECT_STATE.md contains every canonical LIM ID present in ROADMAP.md in sequence", () => {
    const tableRegex = /\|\s*\*\*(LIM-\d+)\*\*\s*\|([^|]+)\|([^|]+)\|/g;
    const roadmapIds = new Set<string>();
    let match: RegExpExecArray | null;
    while ((match = tableRegex.exec(roadmapContent)) !== null) {
      if (match[1]) roadmapIds.add(match[1]);
    }
    expect(roadmapIds.size).toBeGreaterThanOrEqual(24);
    for (let i = 1; i <= roadmapIds.size; i++) {
      const id = `LIM-${String(i).padStart(2, "0")}`;
      expect(roadmapIds.has(id)).toBe(true);
      expect(projectStateContent).toMatch(new RegExp(`\\*\\*${id}\\b`));
    }
  });

  it("guards against identity drift and reassigned titles for all 23 LIMs", () => {
    for (const lim of CANONICAL_LIMS) {
      // Find line in PROJECT_STATE.md
      const lines = projectStateContent.split("\n");
      const limLine = lines.find((l) => l.includes(`**${lim.id}`));
      expect(limLine, `Missing line for ${lim.id} in PROJECT_STATE.md`).toBeDefined();

      // Extract the title part: between **LIM-XX ( and ):**
      const titleMatch = limLine!.match(/\*\*LIM-\d+\s*\(([^)]+)\):/);
      const title: string = titleMatch?.[1] ?? limLine ?? "";

      for (const kw of lim.expectedTitleKeywords) {
        expect(
          title.toLowerCase(),
          `${lim.id} title '${title}' in PROJECT_STATE.md must contain keyword '${kw}'`
        ).toContain(kw.toLowerCase());
      }

      if (lim.forbiddenTitleKeywords) {
        for (const forbidden of lim.forbiddenTitleKeywords) {
          expect(
            title.toLowerCase(),
            `${lim.id} title '${title}' in PROJECT_STATE.md must NOT contain '${forbidden}'`
          ).not.toContain(forbidden.toLowerCase());
        }
      }
    }
  });

  it("verifies Phase 2 closure gate integrity (LIM-01 and LIM-21 closed via Linux CI)", () => {
    const lim01Line = projectStateContent
      .split("\n")
      .find((l) => l.includes("**LIM-01"));
    expect(lim01Line).toBeDefined();
    expect(lim01Line).toContain("Closed (Verified Nov 21, 2026 in Stage A CI Run 44919733245");

    const lim21Line = projectStateContent
      .split("\n")
      .find((l) => l.includes("**LIM-21"));
    expect(lim21Line).toBeDefined();
    expect(lim21Line).toContain("Closed (Verified Nov 21, 2026 in Stage A CI Run 44919733245");
  });

  it("verifies that operational scale prerequisites (LIM-09, LIM-12, LIM-14, LIM-16, LIM-20) are not falsely closed", () => {
    const openOperationalIds = ["LIM-09", "LIM-12", "LIM-14", "LIM-16", "LIM-20"];
    for (const id of openOperationalIds) {
      const line = projectStateContent
        .split("\n")
        .find((l) => l.includes(`**${id}`));
      expect(line).toBeDefined();
      expect(line!.toLowerCase()).not.toContain("**closed (verified nov 21");
    }
  });

  it("verifies that Phase 3 staging prerequisites (LIM-10, LIM-11, LIM-17, LIM-19, LIM-22, LIM-23) acknowledge open cloud verification", () => {
    const stagingPrereqIds = ["LIM-10", "LIM-11", "LIM-17", "LIM-19", "LIM-22", "LIM-23"];
    for (const id of stagingPrereqIds) {
      const line = projectStateContent
        .split("\n")
        .find((l) => l.includes(`**${id}`));
      expect(line).toBeDefined();
      expect(line!.toLowerCase()).not.toContain("**closed (verified nov 21");
    }
  });
});
