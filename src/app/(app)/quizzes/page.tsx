import Link from "next/link";
import { HelpCircle, Play, CheckCircle2, BookOpen, Award } from "lucide-react";
import { requireUser, getPrimaryWorkspace } from "@/lib/access";
import { db } from "@/lib/db";
import { Topbar } from "@/components/shell/topbar";
import { Breadcrumbs } from "@/components/shell/breadcrumbs";
import { EmptyState } from "@/components/ui/empty-state";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";

export default async function QuizzesIndexPage() {
  const user = await requireUser();
  const workspace = await getPrimaryWorkspace(user.id);

  const quizzes = await db.quiz.findMany({
    where: {
      OR: [
        { workspaceId: workspace.id },
        { ownerId: user.id },
        { group: { members: { some: { userId: user.id } } } },
      ],
    },
    orderBy: { createdAt: "desc" },
    include: {
      subject: { select: { id: true, name: true } },
      chapter: { select: { id: true, name: true } },
      topic: { select: { id: true, name: true } },
      questions: { select: { id: true } },
      attempts: {
        where: { userId: user.id },
        orderBy: { completedAt: "desc" },
        take: 1,
      },
    },
  });

  const totalQuestions = quizzes.reduce((acc, q) => acc + q.questions.length, 0);
  const attemptedCount = quizzes.filter((q) => q.attempts.length > 0).length;

  return (
    <>
      <Topbar>
        <Breadcrumbs trail={[{ label: "Home", href: "/home" }, { label: "Quizzes" }]} />
      </Topbar>
      <main className="flex-1 overflow-y-auto px-4 py-6 sm:px-6 sm:py-8">
        <div className="mx-auto max-w-5xl space-y-8">
          {/* Header */}
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-2 border-b border-line/60 dark:border-line-dark/60">
            <div>
              <div className="flex items-center gap-2">
                <HelpCircle className="h-5 w-5 text-accent-strong" />
                <h1 className="font-display text-2xl font-semibold text-ink dark:text-white">
                  Quizzes &amp; Self-Assessments
                </h1>
              </div>
              <p className="mt-1 text-sm text-ink-muted dark:text-white/50">
                Test your conceptual recall and exam readiness with instant active feedback.
              </p>
            </div>
            {quizzes.length > 0 && (
              <div className="flex items-center gap-3">
                <div className="rounded-md border border-line/80 bg-paper-raised px-3.5 py-1.5 text-center dark:border-line-dark/80 dark:bg-graphite-900">
                  <div className="text-[11px] font-mono uppercase tracking-wider text-ink-faint dark:text-white/40">
                    Total Quizzes
                  </div>
                  <div className="text-lg font-bold text-ink dark:text-white">
                    {quizzes.length}
                  </div>
                </div>
                <div className="rounded-md border border-line/80 bg-paper-raised px-3.5 py-1.5 text-center dark:border-line-dark/80 dark:bg-graphite-900">
                  <div className="text-[11px] font-mono uppercase tracking-wider text-ink-faint dark:text-white/40">
                    Completed
                  </div>
                  <div className="text-lg font-bold text-signal-success">
                    {attemptedCount}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Quiz Grid or Empty State */}
          {quizzes.length === 0 ? (
            <EmptyState
              icon={HelpCircle}
              title="No quizzes yet"
              description="Open any topic in your curriculum and use AI generation to create a customized assessment."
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
              {quizzes.map((quiz) => {
                const latestAttempt = quiz.attempts[0] ?? null;
                return (
                  <Card key={quiz.id} hover className="flex flex-col justify-between p-5">
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <Badge variant={latestAttempt ? "success" : "muted"}>
                          {latestAttempt ? `Score: ${latestAttempt.score}%` : "Not attempted"}
                        </Badge>
                        <span className="text-xs text-ink-faint dark:text-white/40 font-mono">
                          {quiz.questions.length} question{quiz.questions.length === 1 ? "" : "s"}
                        </span>
                      </div>

                      <h3 className="mt-3 font-display text-base font-semibold text-ink dark:text-white line-clamp-1">
                        {quiz.title}
                      </h3>

                      {(quiz.subject?.name || quiz.topic?.name) && (
                        <p className="mt-1 text-xs text-ink-muted dark:text-white/50 truncate">
                          {[quiz.subject?.name, quiz.topic?.name].filter(Boolean).join(" · ")}
                        </p>
                      )}

                      <div className="mt-4 flex items-center gap-2 text-xs text-ink-faint dark:text-white/40">
                        <Badge variant="outline" className="text-[10px]">
                          {quiz.quizType}
                        </Badge>
                        {latestAttempt && (
                          <span className="flex items-center gap-1 text-signal-success">
                            <CheckCircle2 className="h-3 w-3" />
                            Completed
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="mt-5 pt-3 border-t border-line/40 dark:border-line-dark/40 flex items-center justify-between">
                      <Link href={`/quizzes/${quiz.id}`} className="w-full">
                        <Button variant="secondary" size="sm" className="w-full justify-center">
                          <Play className="h-3.5 w-3.5 mr-1.5" />
                          {latestAttempt ? "Retake Quiz" : "Take Quiz"}
                        </Button>
                      </Link>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      </main>
    </>
  );
}
