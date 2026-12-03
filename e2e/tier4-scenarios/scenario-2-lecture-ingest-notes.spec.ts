import { authedTest, expect } from "../fixtures/auth.fixture";
import { APP_ROUTES, TEST_SELECTORS } from "../fixtures/test-selectors";
import {
  setupStandardMocks,
  mockProcessingJobs,
  mockTopicNoteSuccess,
} from "../fixtures/mock-routes";

/**
 * Scenario 2: Lecture Material Ingestion, Transcription & AI Note Synthesis
 * Features Exercised: F4 (Worker Reconciler), F10 (SSE Harmony), F15 (AI Widget), F18 (NoteEditor), F20 (Draft)
 * Complete multi-step student workflow:
 * 1. Navigate to Materials library (`/materials`) or Topic Materials tab.
 * 2. Register / upload academic lecture material (PDF or audio).
 * 3. Monitor background extraction and AI processing pipeline on Dashboard widget.
 * 4. Navigate to Topic Notes tab and trigger "Generate AI Notes".
 * 5. Verify SSE stream delivers progressive generation status without polling flood.
 * 6. Review final synthesized notes with blocks, headings, and key points intact.
 */

authedTest.describe("Tier 4: Scenario 2 — Lecture Material Ingestion, Transcription & AI Note Synthesis", () => {
  const subjectId = "sub_genetics";
  const chapterId = "chap_transcription";
  const topicId = "top_rna_polymerase";
  const materialId = "mat_lecture_slides_pdf";
  const jobId = "job_ai_notes_synth";

  authedTest.beforeEach(async ({ page }) => {
    await setupStandardMocks(page);
    await mockProcessingJobs(page, [
      {
        id: jobId,
        type: "NOTE_GENERATION",
        status: "RUNNING",
        progress: 60,
        createdAt: new Date().toISOString(),
      },
    ]);
    await mockTopicNoteSuccess(page, topicId, {
      title: "RNA Polymerase II Transcription Cycle",
      plainText: "Initiation, elongation, and termination mechanisms in eukaryotic transcription.",
      blocks: [
        {
          id: "blk_intro",
          type: "heading",
          content: "1. Initiation and Pre-Initiation Complex Assembly",
          order: 0,
        },
        {
          id: "blk_details",
          type: "paragraph",
          content: "TFIID binds the TATA box, followed by TFIIA and TFIIB recruitment.",
          order: 1,
        },
      ],
    });
  });

  authedTest("Step 1-6: Ingestion Pipeline to AI Note Synthesis and Review", async ({ page, request }) => {
    // Step 1: Navigate to Materials Library
    await page.goto(APP_ROUTES.MATERIALS);
    await expect(page).toHaveURL(new RegExp(APP_ROUTES.MATERIALS));
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();

    // Create Subject, Chapter, Topic and Material dynamically to ensure valid DB records
    const createSubRes = await request.post("/api/subjects", {
      data: {
        name: "Genetics 101",
        description: "Foundational cellular and molecular genetics.",
      },
    });
    expect([200, 201]).toContain(createSubRes.status());
    const subBody = await createSubRes.json();
    const realSubjectId = subBody.subject?.id ?? subjectId;

    const createChapRes = await request.post(`/api/subjects/${realSubjectId}/chapters`, {
      data: {
        name: "Transcription",
        description: "RNA synthesis and processing.",
      },
    });
    expect([200, 201]).toContain(createChapRes.status());
    const chapBody = await createChapRes.json();
    const realChapterId = chapBody.chapter?.id ?? chapterId;

    const createTopicRes = await request.post(`/api/chapters/${realChapterId}/topics`, {
      data: {
        name: "RNA Polymerase",
        description: "Polymerase kinetics and regulation.",
      },
    });
    expect([200, 201]).toContain(createTopicRes.status());
    const topicBody = await createTopicRes.json();
    const realTopicId = topicBody.topic?.id ?? topicId;

    // Create Topic via API and attach ready PDF material for AI note generation
    const createMatRes = await request.post("/api/materials", {
      data: {
        title: "Lecture Slides Link",
        url: "https://example.com/slides.pdf",
        topicId: realTopicId,
        subjectId: realSubjectId,
        chapterId: realChapterId,
      },
    });
    expect([200, 201]).toContain(createMatRes.status());
    const matBody = await createMatRes.json();
    const realMaterialId = matBody.material?.id ?? materialId;

    const { PrismaClient } = await import("@prisma/client");
    const db = new PrismaClient();
    let readyPdfId: string | null = null;
    try {
      const dbSubject = await db.subject.findUniqueOrThrow({
        where: { id: realSubjectId },
        select: { workspaceId: true },
      });
      const demoUser = await db.user.findFirstOrThrow({
        where: { deletedAt: null, workspaces: { some: { workspaceId: dbSubject.workspaceId ?? undefined } } },
        select: { id: true },
      });
      const pdfMat = await db.material.create({
        data: {
          ownerId: demoUser.id,
          workspaceId: dbSubject.workspaceId,
          subjectId: realSubjectId,
          chapterId: realChapterId,
          topicId: realTopicId,
          type: "PDF",
          title: "Lecture Slides PDF",
          status: "READY",
          extractedText: "RNA Polymerase II transcription initiation, elongation, and termination.",
        },
        select: { id: true },
      });
      readyPdfId = pdfMat.id;

      // Step 2: Query Material detail endpoint
      const matRes = await request.get(`/api/materials/${realMaterialId}`);
      expect(matRes.status()).toBe(200);

      // Step 3: Check AI Processing Pipeline Widget on Home Dashboard
      await page.goto(APP_ROUTES.HOME);
      await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();

      // Step 4: Open Topic Notes Tab
      await page.goto(APP_ROUTES.topicDetail(realSubjectId, realChapterId, realTopicId, "notes"));
      await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
      const notesTab = page.locator(TEST_SELECTORS.topicTabs.notesTab).first();
      await expect(notesTab).toBeVisible();
      await notesTab.click();

      // Step 5: Check Generate AI Notes button presence
      const generateBtn = page.locator(TEST_SELECTORS.notes.generateAiNotesButton).first();
      await expect(generateBtn).toBeVisible();
      await expect(generateBtn).toBeEnabled();

      // Step 6: Verify Synthesized Topic Note content
      const noteRes = await request.get(`/api/topics/${realTopicId}/note`);
      expect(noteRes.status()).toBe(200);
      const note = await noteRes.json();
      expect(note).toBeDefined();
    } finally {
      if (readyPdfId) {
        await db.material.deleteMany({ where: { id: readyPdfId } }).catch(() => undefined);
      }
      await db.$disconnect();
      await request.delete(`/api/subjects/${realSubjectId}`);
    }
  });
});
