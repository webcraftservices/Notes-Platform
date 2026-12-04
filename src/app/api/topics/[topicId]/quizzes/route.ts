import { NextResponse } from "next/server";
import { nanoid } from "nanoid";
import { getSessionUser, getAccessibleTopic, NotAuthorizedError } from "@/lib/access";
import {
  generateQuizForTopic,
  InsufficientSourceMaterialError,
  QuizGenerationOutputError,
} from "@/lib/services/quiz-generation";
import { ServiceNotConfiguredError } from "@/lib/services/interfaces";
import { jsonError, UNAUTHORIZED, NOT_FOUND, FORBIDDEN } from "@/lib/api-response";
import { rateLimit } from "@/lib/rate-limit";
import { aiGenerationFailureResponse } from "@/lib/ai-route-errors";
import { getOrCreateRequestId } from "@/lib/observability/request-id";
import * as aiQuota from "@/lib/ai-quota";
import { AIQuotaExceededError } from "@/lib/ai-quota";
import { toPublicQuiz } from "@/lib/quiz-serialization";
import { db } from "@/lib/db";
import {
  EntitlementQuotaExceededError,
  finalizeReservation,
  releaseReservation,
  reserveAIQuotaWithLegacyFallback,
} from "@/lib/billing/entitlements";
import {
  assertCostProtectionClear,
  CostAnomalyThrottleError,
  EmergencyControlActiveError,
} from "@/lib/billing/cost-protection";

/**
 * Phase 13 — Lists existing quizzes for a Topic along with question counts
 * and the authenticated user's own attempt history summary (attempt count,
 * best score, and latest score).
 */
export async function GET(_req: Request, props: { params: Promise<{ topicId: string }> }) {
  const params = await props.params;
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  try {
    const topic = await getAccessibleTopic(params.topicId, user.id);
    if (!topic) return NOT_FOUND();

    const quizzes = await db.quiz.findMany({
      where: { topicId: topic.id },
      orderBy: { createdAt: "desc" },
      include: {
        _count: {
          select: { questions: true },
        },
        attempts: {
          where: { userId: user.id },
          orderBy: { startedAt: "desc" },
          select: {
            id: true,
            score: true,
            startedAt: true,
            completedAt: true,
          },
        },
      },
    });

    const summaries = quizzes.map((quiz) => {
      const scores = quiz.attempts
        .map((a) => a.score)
        .filter((s): s is number => typeof s === "number");
      const bestScore = scores.length > 0 ? Math.max(...scores) : null;
      const latestAttempt = quiz.attempts[0] ?? null;

      return {
        id: quiz.id,
        title: quiz.title,
        topicId: quiz.topicId,
        createdAt: quiz.createdAt,
        questionCount: quiz._count.questions,
        attemptCount: quiz.attempts.length,
        bestScore,
        latestScore: latestAttempt?.score ?? null,
        lastAttemptedAt: latestAttempt?.completedAt ?? latestAttempt?.startedAt ?? null,
      };
    });

    return NextResponse.json({ quizzes: summaries });
  } catch (err) {
    if (err instanceof NotAuthorizedError) return FORBIDDEN();
    throw err;
  }
}

/**
 * Same rationale as flashcard generation's rate limit
 * (topics/[topicId]/flashcards/route.ts) — a heavier operation than one
 * chat message, so tighter than chat's 20/60s. Kept identical to the
 * flashcard limit since quiz generation is the same cost class (one
 * retrieval pass + one chat-shaped AI call).
 */
const QUIZ_GENERATION_RATE_LIMIT = { limit: 5, windowSeconds: 60 };

/**
 * Synchronous, exactly like flashcard generation's route — see that
 * file's doc comment for why this isn't the fire-and-forget
 * ProcessingJob pattern. Same order: auth → rate limit → resolve +
 * authorize the Topic (for correct 404 vs 403) → quota → generation,
 * which re-resolves scope itself (see quiz-generation.ts's doc comment).
 */
export async function POST(req: Request, props: { params: Promise<{ topicId: string }> }) {
  const params = await props.params;
  const requestId = getOrCreateRequestId(req);
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  const { success: withinRateLimit } = await rateLimit(`quiz-generation:${user.id}`, QUIZ_GENERATION_RATE_LIMIT);
  if (!withinRateLimit) {
    return jsonError("You're generating quizzes too quickly. Please wait a moment and try again.", 429, {
      code: "AI_RATE_LIMITED",
    });
  }

  try {
    const topic = await getAccessibleTopic(params.topicId, user.id);
    if (!topic) return NOT_FOUND();

    await assertCostProtectionClear({
      userId: user.id,
      controlKey: "EMERGENCY_DISABLE_AI",
      operation: "quiz_generation",
    });

    const operationId = `ai-quiz:${topic.id}:${requestId || nanoid(12)}`;
    const reservation = await reserveAIQuotaWithLegacyFallback(aiQuota, {
      userId: user.id,
      resourceType: "AI_QUIZ",
      operationId,
      requestId,
      ttlMs: 5 * 60 * 1000,
    });

    let quiz;
    try {
      quiz = await generateQuizForTopic({ userId: user.id, topicId: topic.id });
    } catch (genErr) {
      if (reservation) {
        await releaseReservation({
          reservationId: reservation.id,
          reason: genErr instanceof Error ? genErr.message : "Quiz generation failed",
        }).catch(() => undefined);
      }
      throw genErr;
    }

    if (reservation) {
      await finalizeReservation({
        reservationId: reservation.id,
        actualQuantity: 1,
      }).catch(() => undefined);
    }

    return NextResponse.json({ quiz: toPublicQuiz(quiz) }, { status: 201 });
  } catch (err) {
    if (err instanceof NotAuthorizedError) return FORBIDDEN();
    if (err instanceof EmergencyControlActiveError) {
      return jsonError(err.message, err.status, { code: err.code });
    }
    if (err instanceof CostAnomalyThrottleError) {
      return jsonError(err.message, err.status, { code: err.code });
    }
    if (err instanceof EntitlementQuotaExceededError) {
      return jsonError(err.message, err.status, {
        code: err.code,
        resourceType: err.resourceType,
        available: err.available,
        required: err.required,
        plan: err.canonicalPlan,
      });
    }
    if (err instanceof AIQuotaExceededError) {
      return jsonError(
        "You've used all of your AI credits for this billing period. Upgrade your plan or wait for it to reset.",
        429,
        {
          code: "AI_QUOTA_EXCEEDED",
          usage: {
            usedCredits: err.usage.usedCredits,
            limitCredits: err.usage.limitCredits,
            plan: err.usage.plan.label,
          },
        }
      );
    }
    if (err instanceof InsufficientSourceMaterialError) {
      return jsonError(err.message, 409, { code: "QUIZ_INSUFFICIENT_MATERIAL" });
    }
    if (err instanceof QuizGenerationOutputError) {
      return jsonError(err.message, 502, { code: "QUIZ_GENERATION_FAILED" });
    }
    if (err instanceof ServiceNotConfiguredError) return jsonError(err.message, 503);
    return aiGenerationFailureResponse(err, { route: "topics/[topicId]/quizzes", kind: "quiz", userId: user.id, requestId });
  }
}
