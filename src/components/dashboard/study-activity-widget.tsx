import { formatDistanceToNow } from "date-fns";
import { Activity } from "lucide-react";
import { EmptyState } from "@/components/ui/empty-state";
import type { StudyProgress } from "@/lib/study-progress";

/**
 * Phase 8.5 & Phase 13 — Dashboard "Study Activity" widget.
 * Reflects real, persisted Quiz attempts, AI Tutor sessions, and FSRS-4.5
 * Flashcard reviews across the signed-in user's workspace and groups.
 */
export function StudyActivityWidget({ progress }: { progress: StudyProgress }) {
  const { quizzes, tutor, flashcards } = progress;
  const flashcardReviews = flashcards?.reviewsCompleted ?? 0;
  const flashcardDue = flashcards?.dueCount ?? 0;
  const hasActivity =
    quizzes.attempts > 0 ||
    tutor.sessions > 0 ||
    flashcardReviews > 0 ||
    (flashcards?.totalCards ?? 0) > 0;

  if (!hasActivity) {
    return (
      <EmptyState
        icon={Activity}
        title="No study activity yet"
        description="Review flashcards, take a quiz, or start an AI Tutor session on a topic to see your activity here."
      />
    );
  }

  const candidateDates: Date[] = [];
  const pushIfValid = (dateVal?: string | Date | null) => {
    if (!dateVal) return;
    const d = new Date(dateVal);
    if (!isNaN(d.getTime())) {
      candidateDates.push(d);
    }
  };

  pushIfValid(quizzes.latest?.completedAt);
  pushIfValid(tutor.lastActiveAt);
  pushIfValid(flashcards?.lastReviewedAt);

  const lastStudied =
    candidateDates.length > 0
      ? candidateDates.reduce((latest, d) => (d > latest ? d : latest))
      : null;

  return (
    <div data-testid="study-activity-widget" className="card grid grid-cols-2 gap-4 p-5">
      {(flashcardReviews > 0 || (flashcards?.totalCards ?? 0) > 0) && flashcards && (
        <>
          <div data-testid="stat-card" className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs text-ink-faint dark:text-white/40">
              <span className="h-1.5 w-1.5 rounded-full bg-accent" />
              Flashcard reviews
            </div>
            <div className="text-xl font-bold text-ink dark:text-white">
              {flashcardReviews}
            </div>
          </div>
          <div data-testid="stat-card" className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs text-ink-faint dark:text-white/40">
              <span className="h-1.5 w-1.5 rounded-full bg-signal-danger" />
              Cards due today
            </div>
            <div className="text-xl font-bold text-accent-strong">
              {flashcardDue}
            </div>
          </div>
        </>
      )}
      {quizzes.attempts > 0 && (
        <>
          <div data-testid="stat-card" className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs text-ink-faint dark:text-white/40">
              <span className="h-1.5 w-1.5 rounded-full bg-signal-info" />
              Quiz attempts
            </div>
            <div className="text-xl font-bold text-ink dark:text-white">{quizzes.attempts}</div>
          </div>
          <div data-testid="stat-card" className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs text-ink-faint dark:text-white/40">
              <span className="h-1.5 w-1.5 rounded-full bg-signal-success" />
              Average score
            </div>
            <div className="text-xl font-bold text-signal-success">{quizzes.averageScore}%</div>
          </div>
        </>
      )}
      {tutor.sessions > 0 && (
        <div data-testid="stat-card" className="space-y-1">
          <div className="flex items-center gap-1.5 text-xs text-ink-faint dark:text-white/40">
            <span className="h-1.5 w-1.5 rounded-full bg-purple-500" />
            Tutor sessions
          </div>
          <div className="text-xl font-bold text-ink dark:text-white">{tutor.sessions}</div>
        </div>
      )}
      <div data-testid="stat-card" className="space-y-1">
        <div className="flex items-center gap-1.5 text-xs text-ink-faint dark:text-white/40">
          <span className="h-1.5 w-1.5 rounded-full bg-ink-faint/60" />
          Last studied
        </div>
        <div className="text-xl font-bold text-ink dark:text-white">
          {lastStudied ? formatDistanceToNow(lastStudied, { addSuffix: true }) : "—"}
        </div>
      </div>
    </div>
  );
}
