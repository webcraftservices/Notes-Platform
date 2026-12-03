import Link from "next/link";
import { Layers, Play, Clock, Sparkles, BookOpen } from "lucide-react";
import { requireUser, getPrimaryWorkspace } from "@/lib/access";
import { db } from "@/lib/db";
import { Topbar } from "@/components/shell/topbar";
import { Breadcrumbs } from "@/components/shell/breadcrumbs";
import { EmptyState } from "@/components/ui/empty-state";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import { deriveCardStateFromReview, type PersistedReviewRecord } from "@/lib/srs/fsrs";
import { computeDeckStudyStats, serializeCardSchedule } from "@/lib/srs/study-queue";

export default async function FlashcardsIndexPage() {
  const user = await requireUser();
  const workspace = await getPrimaryWorkspace(user.id);

  const decks = await db.flashcardDeck.findMany({
    where: {
      OR: [
        { workspaceId: workspace.id },
        { ownerId: user.id },
        { group: { members: { some: { userId: user.id } } } },
      ],
    },
    orderBy: { updatedAt: "desc" },
    include: {
      subject: { select: { id: true, name: true } },
      chapter: { select: { id: true, name: true } },
      topic: { select: { id: true, name: true } },
      cards: {
        include: {
          reviews: {
            where: { userId: user.id },
            orderBy: [{ reviewedAt: "desc" }, { id: "desc" }],
            take: 1,
          },
        },
      },
    },
  });

  const now = new Date();
  const decksWithStats = decks.map((deck) => {
    const mappedCards = deck.cards.map(({ reviews, ...card }) => {
      const latestReview = reviews[0] ?? null;
      const stateObj = deriveCardStateFromReview(
        latestReview as unknown as PersistedReviewRecord | null
      );
      const schedule = serializeCardSchedule(stateObj, now);
      return {
        id: card.id,
        front: card.front,
        back: card.back,
        sources: null,
        review: latestReview
          ? {
              id: latestReview.id,
              wasCorrect: latestReview.wasCorrect,
              rating: latestReview.rating ?? null,
              state: stateObj.state,
              reviewedAt: latestReview.reviewedAt.toISOString(),
            }
          : null,
        schedule,
      };
    });

    const stats = computeDeckStudyStats(mappedCards, now);
    return {
      id: deck.id,
      title: deck.title,
      subjectName: deck.subject?.name ?? null,
      chapterName: deck.chapter?.name ?? null,
      topicName: deck.topic?.name ?? null,
      cardCount: deck.cards.length,
      stats,
      updatedAt: deck.updatedAt,
    };
  });

  const totalCards = decksWithStats.reduce((acc, d) => acc + d.cardCount, 0);
  const totalDue = decksWithStats.reduce((acc, d) => acc + d.stats.dueCount, 0);

  return (
    <>
      <Topbar>
        <Breadcrumbs trail={[{ label: "Home", href: "/home" }, { label: "Flashcards" }]} />
      </Topbar>
      <main className="flex-1 overflow-y-auto px-4 py-6 sm:px-6 sm:py-8">
        <div className="mx-auto max-w-5xl space-y-8">
          {/* Header */}
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-2 border-b border-line/60 dark:border-line-dark/60">
            <div>
              <div className="flex items-center gap-2">
                <Layers className="h-5 w-5 text-accent-strong" />
                <h1 className="font-display text-2xl font-semibold text-ink dark:text-white">
                  Flashcard Decks
                </h1>
              </div>
              <p className="mt-1 text-sm text-ink-muted dark:text-white/50">
                Spaced repetition study decks powered by the FSRS-4.5 adaptive algorithm.
              </p>
            </div>
            {decksWithStats.length > 0 && (
              <div className="flex items-center gap-3">
                <div className="rounded-md border border-line/80 bg-paper-raised px-3.5 py-1.5 text-center dark:border-line-dark/80 dark:bg-graphite-900">
                  <div className="text-[11px] font-mono uppercase tracking-wider text-ink-faint dark:text-white/40">
                    Total Decks
                  </div>
                  <div className="text-lg font-bold text-ink dark:text-white">
                    {decksWithStats.length}
                  </div>
                </div>
                <div className="rounded-md border border-line/80 bg-paper-raised px-3.5 py-1.5 text-center dark:border-line-dark/80 dark:bg-graphite-900">
                  <div className="text-[11px] font-mono uppercase tracking-wider text-ink-faint dark:text-white/40">
                    Due Today
                  </div>
                  <div className="text-lg font-bold text-accent-strong">
                    {totalDue}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Deck List or Empty State */}
          {decksWithStats.length === 0 ? (
            <EmptyState
              icon={Layers}
              title="No flashcard decks yet"
              description="Open any topic in your curriculum and use AI generation or manual creation to create your first flashcard deck."
              action={
                <Link href="/subjects">
                  <Button variant="primary">
                    <BookOpen className="h-4 w-4 mr-2" />
                    Browse Subjects
                  </Button>
                </Link>
              }
            />
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {decksWithStats.map((deck) => (
                <Card key={deck.id} hover className="flex flex-col justify-between p-5">
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <Badge variant={deck.stats.dueCount > 0 ? "accent" : "muted"}>
                        {deck.stats.dueCount > 0 ? `${deck.stats.dueCount} Due` : "All Done"}
                      </Badge>
                      <span className="text-xs text-ink-faint dark:text-white/40 font-mono">
                        {deck.cardCount} cards
                      </span>
                    </div>

                    <h3 className="mt-3 font-display text-base font-semibold text-ink dark:text-white line-clamp-1">
                      {deck.title}
                    </h3>

                    {(deck.subjectName || deck.topicName) && (
                      <p className="mt-1 text-xs text-ink-muted dark:text-white/50 truncate">
                        {[deck.subjectName, deck.topicName].filter(Boolean).join(" · ")}
                      </p>
                    )}

                    <div className="mt-4 flex items-center gap-3 text-xs text-ink-faint dark:text-white/40">
                      <span>New: {deck.stats.newCount}</span>
                      <span>Review: {deck.stats.reviewCount}</span>
                      {deck.stats.suspendedCount > 0 && <span>Suspended: {deck.stats.suspendedCount}</span>}
                    </div>
                  </div>

                  <div className="mt-5 pt-3 border-t border-line/40 dark:border-line-dark/40 flex items-center justify-between">
                    <Link href={`/flashcards/${deck.id}`} className="w-full">
                      <Button variant="secondary" size="sm" className="w-full justify-center">
                        <Play className="h-3.5 w-3.5 mr-1.5" />
                        Study Deck
                      </Button>
                    </Link>
                  </div>
                </Card>
              ))}
            </div>
          )}
        </div>
      </main>
    </>
  );
}
