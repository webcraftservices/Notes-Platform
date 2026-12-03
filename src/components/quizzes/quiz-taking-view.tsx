"use client";

import { useState } from "react";
import { toast } from "sonner";
import { CheckCircle2, XCircle, RotateCcw, HelpCircle, Award, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { materialSourceHref, materialSourceAriaLabel } from "@/lib/material-link";
import { cn } from "@/lib/utils";
import type { PublicQuiz } from "@/lib/quiz-serialization";
import type { QuizQuestionResult } from "@/lib/quiz-scoring";

type AnswerValue = string | boolean;

interface AttemptResult {
  attempt: { id: string; score: number; correctCount: number; totalQuestions: number };
  results: QuizQuestionResult[];
}

const OPTION_LETTERS = ["A", "B", "C", "D", "E", "F"];

export function QuizTakingView({ quiz }: { quiz: PublicQuiz }) {
  const [answers, setAnswers] = useState<Record<string, AnswerValue>>({});
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [result, setResult] = useState<AttemptResult | null>(null);

  const allAnswered = quiz.questions.every((q) => answers[q.id] !== undefined && answers[q.id] !== "");

  async function handleSubmit() {
    setSubmitting(true);
    setErrorMessage(null);

    try {
      const res = await fetch(`/api/quizzes/${quiz.id}/attempts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ answers }),
      });
      const body = await res.json().catch(() => null);

      if (!res.ok) {
        const message = body?.error ?? "Couldn't submit your answers. Please try again.";
        setErrorMessage(message);
        toast.error(message);
        return;
      }

      setResult(body);
    } catch {
      const message = "Couldn't reach the server. Check your connection and try again.";
      setErrorMessage(message);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  }

  function handleRetake() {
    setAnswers({});
    setErrorMessage(null);
    setResult(null);
  }

  if (result) {
    return <QuizResultView quiz={quiz} result={result} onRetake={handleRetake} />;
  }

  return (
    <div className="space-y-8">
      {/* Quiz Header */}
      <div className="pb-4 border-b border-line/60 dark:border-line-dark/60">
        <div className="flex items-center gap-2">
          <HelpCircle className="h-5 w-5 text-accent-strong" />
          <h1 className="font-display text-2xl font-semibold text-ink dark:text-white">{quiz.title}</h1>
        </div>
        <p className="mt-1 text-sm text-ink-muted dark:text-white/50">
          {quiz.questions.length} question{quiz.questions.length === 1 ? "" : "s"} · Select an answer for each question to submit.
        </p>
      </div>

      {/* Questions Stack */}
      <div className="space-y-6">
        {quiz.questions.map((question, i) => (
          <div
            key={question.id}
            className="rounded-xl border border-line/80 bg-paper-raised p-6 shadow-subtle dark:border-line-dark/80 dark:bg-graphite-900"
          >
            <div className="flex items-center justify-between">
              <span className="font-mono text-xs font-bold uppercase tracking-wider text-accent-strong">
                Question {i + 1}
              </span>
              <Badge variant="outline" className="text-[10px]">
                {question.questionType}
              </Badge>
            </div>

            <p className="mt-3 font-display text-base font-medium text-ink dark:text-white leading-relaxed">
              {question.prompt}
            </p>

            <div className="mt-4 space-y-2.5">
              {question.questionType === "MCQ" &&
                question.options?.map((option, optIdx) => {
                  const isSelected = answers[question.id] === option.id;
                  return (
                    <label
                      key={option.id}
                      className={cn(
                        "flex cursor-pointer items-center gap-3 rounded-lg border p-3.5 text-sm transition-all duration-150",
                        isSelected
                          ? "border-accent bg-accent-soft/40 text-ink shadow-subtle dark:bg-accent-soft/10 dark:text-white ring-1 ring-accent"
                          : "border-line bg-paper text-ink hover:border-ink/20 dark:border-line-dark dark:bg-graphite-800 dark:text-white/80 dark:hover:border-white/20"
                      )}
                    >
                      <span
                        className={cn(
                          "flex h-6 w-6 shrink-0 items-center justify-center rounded-sm font-mono text-xs font-semibold",
                          isSelected
                            ? "bg-accent text-paper dark:text-graphite-950"
                            : "bg-line/60 text-ink-muted dark:bg-line-dark dark:text-white/60"
                        )}
                      >
                        {OPTION_LETTERS[optIdx] ?? optIdx + 1}
                      </span>
                      <input
                        type="radio"
                        name={question.id}
                        checked={isSelected}
                        onChange={() => setAnswers((prev) => ({ ...prev, [question.id]: option.id }))}
                        className="sr-only"
                      />
                      <span className="flex-1 font-medium">{option.text}</span>
                      {isSelected && <Check className="h-4 w-4 text-accent-strong shrink-0" />}
                    </label>
                  );
                })}

              {question.questionType === "TRUE_FALSE" &&
                [true, false].map((value) => {
                  const isSelected = answers[question.id] === value;
                  return (
                    <label
                      key={String(value)}
                      className={cn(
                        "flex cursor-pointer items-center gap-3 rounded-lg border p-3.5 text-sm transition-all duration-150",
                        isSelected
                          ? "border-accent bg-accent-soft/40 text-ink shadow-subtle dark:bg-accent-soft/10 dark:text-white ring-1 ring-accent"
                          : "border-line bg-paper text-ink hover:border-ink/20 dark:border-line-dark dark:bg-graphite-800 dark:text-white/80 dark:hover:border-white/20"
                      )}
                    >
                      <span
                        className={cn(
                          "flex h-6 w-6 shrink-0 items-center justify-center rounded-sm font-mono text-xs font-semibold",
                          isSelected
                            ? "bg-accent text-paper dark:text-graphite-950"
                            : "bg-line/60 text-ink-muted dark:bg-line-dark dark:text-white/60"
                        )}
                      >
                        {value ? "T" : "F"}
                      </span>
                      <input
                        type="radio"
                        name={question.id}
                        checked={isSelected}
                        onChange={() => setAnswers((prev) => ({ ...prev, [question.id]: value }))}
                        className="sr-only"
                      />
                      <span className="flex-1 font-medium">{value ? "True" : "False"}</span>
                      {isSelected && <Check className="h-4 w-4 text-accent-strong shrink-0" />}
                    </label>
                  );
                })}

              {question.questionType === "SHORT_ANSWER" && (
                <Input
                  placeholder="Type your answer here…"
                  value={typeof answers[question.id] === "string" ? (answers[question.id] as string) : ""}
                  onChange={(e) => setAnswers((prev) => ({ ...prev, [question.id]: e.target.value }))}
                  className="h-11 rounded-md"
                />
              )}
            </div>
          </div>
        ))}
      </div>

      {/* Submission Footer */}
      <div className="flex flex-col items-start gap-3 pt-4 border-t border-line/60 dark:border-line-dark/60">
        <Button
          variant="primary"
          size="lg"
          onClick={handleSubmit}
          loading={submitting}
          disabled={!allAnswered || submitting}
          className="px-6"
        >
          {submitting ? "Scoring assessment…" : "Submit assessment"}
        </Button>
        {!allAnswered && (
          <p className="text-xs text-ink-faint dark:text-white/40">
            Please answer all {quiz.questions.length} questions before submitting.
          </p>
        )}
        {errorMessage && <p className="text-sm text-signal-danger">{errorMessage}</p>}
      </div>
    </div>
  );
}

function QuizResultView({
  quiz,
  result,
  onRetake,
}: {
  quiz: PublicQuiz;
  result: AttemptResult;
  onRetake: () => void;
}) {
  const resultByQuestionId = new Map(result.results.map((r) => [r.questionId, r]));
  const score = result.attempt.score;
  const masteryLabel = score >= 85 ? "Mastered" : score >= 70 ? "Proficient" : "Developing";
  const masteryVariant = score >= 85 ? "success" : score >= 70 ? "accent" : "default";

  return (
    <div className="space-y-8">
      {/* Score Summary Card */}
      <div className="card p-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-6 border-line/80 dark:border-line-dark/80">
        <div>
          <div className="flex items-center gap-2">
            <Award className="h-6 w-6 text-accent-strong" />
            <h1 className="font-display text-2xl font-bold text-ink dark:text-white">
              {quiz.title}
            </h1>
          </div>
          <p className="mt-1 text-sm text-ink-muted dark:text-white/60">
            {result.attempt.correctCount} of {result.attempt.totalQuestions} questions correct.
          </p>
        </div>

        <div className="flex items-center gap-4">
          <div className="text-center sm:text-right">
            <div className="text-3xl font-extrabold text-ink dark:text-white">
              {result.attempt.score}%
            </div>
            <Badge variant={masteryVariant} className="mt-1">
              {masteryLabel}
            </Badge>
          </div>
          <Button variant="secondary" onClick={onRetake}>
            <RotateCcw className="h-4 w-4 mr-1.5" />
            Retake Quiz
          </Button>
        </div>
      </div>

      {/* Answer Breakdown */}
      <div className="space-y-4">
        {quiz.questions.map((question, i) => {
          const questionResult = resultByQuestionId.get(question.id);
          if (!questionResult) return null;

          return (
            <div
              key={question.id}
              className={cn(
                "rounded-xl border p-5 transition-all duration-150",
                questionResult.correct
                  ? "border-signal-success/30 bg-signal-success/5 dark:bg-signal-success/5"
                  : "border-signal-danger/30 bg-signal-danger/5 dark:bg-signal-danger/5"
              )}
            >
              <div className="flex items-start justify-between gap-3">
                <span className="font-mono text-xs font-bold uppercase tracking-wider text-ink-faint dark:text-white/40">
                  Question {i + 1}
                </span>
                {questionResult.correct ? (
                  <span className="inline-flex items-center gap-1 font-mono text-xs font-semibold text-signal-success">
                    <CheckCircle2 className="h-4 w-4" /> Correct
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 font-mono text-xs font-semibold text-signal-danger">
                    <XCircle className="h-4 w-4" /> Incorrect
                  </span>
                )}
              </div>

              <p className="mt-2 font-display text-base font-medium text-ink dark:text-white">
                {question.prompt}
              </p>

              <div className="mt-3 rounded-lg border border-line/60 bg-paper-raised/60 p-3 text-sm dark:border-line-dark/60 dark:bg-graphite-900/60">
                <div className="font-semibold text-ink dark:text-white">
                  Correct answer:{" "}
                  <span className="font-normal text-accent-strong">
                    {formatAnswer(question, questionResult.correctAnswer)}
                  </span>
                </div>
                {questionResult.explanation && (
                  <p className="mt-1 text-xs text-ink-muted dark:text-white/60 leading-relaxed">
                    {questionResult.explanation}
                  </p>
                )}
              </div>

              {Array.isArray(questionResult.sources) && questionResult.sources.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-1.5 pt-2">
                  <span className="text-[11px] font-mono text-ink-faint dark:text-white/40 mr-1 self-center">
                    Sources:
                  </span>
                  {(questionResult.sources as { materialId: string; label: string }[]).map((source, j) => (
                    <a
                      key={j}
                      href={materialSourceHref(source)}
                      aria-label={materialSourceAriaLabel(source)}
                      className="rounded-sm transition-colors hover:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-strong dark:hover:bg-graphite-800"
                    >
                      <Badge variant="muted" className="cursor-pointer hover:border-accent/40">
                        {source.label}
                      </Badge>
                    </a>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function formatAnswer(question: PublicQuiz["questions"][number], answer: unknown): string {
  if (typeof answer === "boolean") return answer ? "True" : "False";
  if (question.questionType === "MCQ") {
    const matchingOption = question.options?.find((option) => option.id === answer);
    if (matchingOption) return matchingOption.text;
  }
  return String(answer);
}
