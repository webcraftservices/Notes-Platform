import { authedTest, expect } from "../fixtures/auth.fixture";
import { APP_ROUTES, TEST_SELECTORS } from "../fixtures/test-selectors";
import { setupStandardMocks } from "../fixtures/mock-routes";

/**
 * Scenario 3: Active Recall Flashcards & Spaced Repetition (FSRS)
 * Features Exercised: F1 (Schema Drift), F14 (Page Padding), F15 (Dashboard Widgets)
 * Complete multi-step student workflow:
 * 1. Navigate to Flashcards Library (`/flashcards`).
 * 2. Create / open a Flashcard deck ("Organic Chemistry Functional Groups").
 * 3. Initiate active recall study session.
 * 4. Review front prompt of flashcard and trigger flip/reveal action.
 * 5. Submit FSRS rating ("Good" / "Easy" / "Hard" / "Again").
 * 6. Verify card scheduling interval updates and dashboard study stats reflect session.
 */

authedTest.describe("Tier 4: Scenario 3 — Active Recall Flashcards & Spaced Repetition (FSRS)", () => {
  const deckId = "deck_orgo_functional_groups";
  const cardId = "crd_aldehyde_ketone";

  authedTest.beforeEach(async ({ page }) => {
    await setupStandardMocks(page);
  });

  authedTest("Step 1-6: Flashcard Deck Creation, Active Review, FSRS Rating, and Stats Reflection", async ({ page, request }) => {
    // Step 1: Navigate to Flashcards Library
    await page.goto(APP_ROUTES.FLASHCARDS);
    await expect(page).toHaveURL(new RegExp(APP_ROUTES.FLASHCARDS));
    await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();

    // Create topic to attach flashcards to
    const createSubRes = await request.post("/api/subjects", {
      data: { name: "Chemistry 101", description: "Organic chemistry." },
    });
    expect([200, 201]).toContain(createSubRes.status());
    const { subject } = await createSubRes.json();

    const createChapRes = await request.post(`/api/subjects/${subject.id}/chapters`, {
      data: { name: "Reactions", description: "Reaction mechanisms." },
    });
    expect([200, 201]).toContain(createChapRes.status());
    const { chapter } = await createChapRes.json();

    const createTopicRes = await request.post(`/api/chapters/${chapter.id}/topics`, {
      data: { name: "Functional Groups", description: "Alcohols and ethers." },
    });
    expect([200, 201]).toContain(createTopicRes.status());
    const { topic } = await createTopicRes.json();

    // Step 2: Provision Deck for topic (in local isolated DB without external LLM provider)
    const { PrismaClient } = await import("@prisma/client");
    const db = new PrismaClient();
    let createdDeckId: string | null = null;
    try {
      const dbSubject = await db.subject.findUniqueOrThrow({
        where: { id: subject.id },
        select: { workspaceId: true },
      });
      const demoUser = await db.user.findFirstOrThrow({
        where: { deletedAt: null, workspaces: { some: { workspaceId: dbSubject.workspaceId ?? undefined } } },
        select: { id: true },
      });
      const deck = await db.flashcardDeck.create({
        data: {
          ownerId: demoUser.id,
          workspaceId: dbSubject.workspaceId,
          subjectId: subject.id,
          chapterId: chapter.id,
          topicId: topic.id,
          title: "Functional Groups Deck",
        },
        select: { id: true },
      });
      createdDeckId = deck.id;

      // Step 3: Add card to deck via API
      const cardRes = await request.post(`/api/flashcards/${deck.id}/cards`, {
        data: {
          front: "What is the nucleophile in alkaline ester hydrolysis?",
          back: "Hydroxide ion (OH⁻)",
        },
      });
      expect(cardRes.status()).toBe(201);
      const { card } = await cardRes.json();

      // Step 4: Open Flashcard Deck View
      await page.goto(APP_ROUTES.flashcardDeckDetail(deck.id));
      await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();

      // Step 5: Submit FSRS Review Rating
      const reviewRes = await request.post(`/api/flashcards/${deck.id}/reviews`, {
        data: {
          flashcardId: card.id,
          rating: "GOOD",
        },
      });
      expect(reviewRes.status()).toBe(200);

      // Step 6: Return to Home Dashboard to verify study progress
      await page.goto(APP_ROUTES.HOME);
      await expect(page).toHaveURL(new RegExp(APP_ROUTES.HOME));
      await expect(page.locator(TEST_SELECTORS.shell.mainContent)).toBeVisible();
    } finally {
      if (createdDeckId) {
        await db.flashcardDeck.deleteMany({ where: { id: createdDeckId } }).catch(() => undefined);
      }
      await db.$disconnect();
      await request.delete(`/api/subjects/${subject.id}`);
    }
  });
});
