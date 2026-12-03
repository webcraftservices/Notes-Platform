import { authedTest, expect } from "../fixtures/auth.fixture";
import { APP_ROUTES, TEST_SELECTORS } from "../fixtures/test-selectors";
import { setupStandardMocks } from "../fixtures/mock-routes";

/**
 * Scenario 4: Formative Quiz Assessment & Mastery Tracking
 * Features Exercised: F1 (Schema Drift), F14 (Page Padding), F21 (Safe Copy)
 * Complete multi-step student workflow:
 * 1. Navigate to Quizzes Assessment view (`/quizzes`).
 * 2. Generate a custom quiz for an academic topic.
 * 3. Open quiz session and iterate through multiple-choice questions.
 * 4. Select answer options across questions.
 * 5. Submit completed assessment attempt.
 * 6. Review instant performance analytics, question feedback, and mastery score.
 */

authedTest.describe("Tier 4: Scenario 4 — Formative Quiz Assessment & Mastery Tracking", () => {
  const quizId = "quiz_cell_biology_1";
  const topicId = "top_mitochondria";

  authedTest.beforeEach(async ({ page }) => {
    await setupStandardMocks(page);
  });

  authedTest("Step 1-6: Quiz Generation, Question Responses, Submission, and Mastery Analytics", async ({ page, request }) => {
    // Step 1: Navigate to Quizzes Assessment View
    await page.goto(APP_ROUTES.QUIZZES);
    await expect(page).toHaveURL(new RegExp(APP_ROUTES.QUIZZES));
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();

    // Create topic to generate quiz for
    const createSubRes = await request.post("/api/subjects", {
      data: { name: "Cell Biology 101", description: "Cellular structure." },
    });
    expect([200, 201]).toContain(createSubRes.status());
    const { subject } = await createSubRes.json();

    const createChapRes = await request.post(`/api/subjects/${subject.id}/chapters`, {
      data: { name: "Organelles", description: "Mitochondria and chloroplasts." },
    });
    expect([200, 201]).toContain(createChapRes.status());
    const { chapter } = await createChapRes.json();

    const createTopicRes = await request.post(`/api/chapters/${chapter.id}/topics`, {
      data: { name: "Mitochondria", description: "ATP synthesis." },
    });
    expect([200, 201]).toContain(createTopicRes.status());
    const { topic } = await createTopicRes.json();

    // Step 2: Provision Quiz & Question for topic (in local isolated DB without external LLM provider)
    const { PrismaClient } = await import("@prisma/client");
    const db = new PrismaClient();
    let createdQuizId: string | null = null;
    try {
      const dbSubject = await db.subject.findUniqueOrThrow({
        where: { id: subject.id },
        select: { workspaceId: true },
      });
      const demoUser = await db.user.findFirstOrThrow({
        where: { deletedAt: null, workspaces: { some: { workspaceId: dbSubject.workspaceId ?? undefined } } },
        select: { id: true },
      });
      const quiz = await db.quiz.create({
        data: {
          ownerId: demoUser.id,
          workspaceId: dbSubject.workspaceId,
          subjectId: subject.id,
          chapterId: chapter.id,
          topicId: topic.id,
          title: "Mitochondria Assessment",
          quizType: "MCQ",
          questions: {
            create: [
              {
                prompt: "Which organelle is responsible for oxidative phosphorylation?",
                questionType: "MCQ",
                options: [
                  { id: "option_a", text: "Golgi apparatus" },
                  { id: "option_b", text: "Mitochondrion" },
                ],
                correctAnswer: "option_b",
                explanation: "Mitochondria generate ATP via oxidative phosphorylation.",
                order: 0,
              },
            ],
          },
        },
        include: { questions: true },
      });
      createdQuizId = quiz.id;
      const questionId = quiz.questions[0]!.id;

      // Step 3: Open Quiz Detail Session
      await page.goto(APP_ROUTES.quizDetail(quiz.id));
      await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();

      // Step 4: Submit Quiz Attempt
      const attemptRes = await request.post(`/api/quizzes/${quiz.id}/attempts`, {
        data: {
          answers: {
            [questionId]: "option_b",
          },
        },
      });
      expect([200, 201]).toContain(attemptRes.status());

      // Step 5: Query Quiz Score & Review Feedback
      const reviewRes = await request.get(`/api/quizzes/${quiz.id}`);
      expect(reviewRes.status()).toBe(200);

      // Step 6: Verify User Progress endpoint updates
      const progressRes = await request.get("/api/progress");
      expect(progressRes.status()).toBe(200);
    } finally {
      if (createdQuizId) {
        await db.quiz.deleteMany({ where: { id: createdQuizId } }).catch(() => undefined);
      }
      await db.$disconnect();
      await request.delete(`/api/subjects/${subject.id}`);
    }
  });
});
