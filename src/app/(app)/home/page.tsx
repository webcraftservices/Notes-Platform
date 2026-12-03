import Link from "next/link";
import { formatDistanceToNow } from "date-fns";
import { BookOpen, TrendingUp, Activity, Sparkles, Users, FolderOpen } from "lucide-react";
import { requireUser, getPrimaryWorkspace } from "@/lib/access";
import { getDashboardData } from "@/lib/dashboard";
import { getStudyProgress } from "@/lib/study-progress";
import { Topbar } from "@/components/shell/topbar";
import { EmptyState } from "@/components/ui/empty-state";
import { SubjectCard } from "@/components/subjects/subject-card";
import { QuickActions } from "@/components/dashboard/quick-actions";
import { ProgressRow } from "@/components/dashboard/progress-row";
import { StudyActivityWidget } from "@/components/dashboard/study-activity-widget";
import { CreateSubjectDialog } from "@/components/subjects/create-subject-dialog";
import { NewSubjectButton } from "@/components/subjects/new-subject-button";
import { CreateGroupDialog } from "@/components/groups/create-group-dialog";
import { MaterialCard } from "@/components/materials/material-card";
import { UploadMaterialDialog } from "@/components/materials/upload-material-dialog";
import { AiProcessingWidget } from "@/components/dashboard/ai-processing-widget";
import { DashboardGroupsSection } from "@/components/dashboard/dashboard-groups-section";

function greeting() {
  const hour = new Date().getHours();
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

export default async function DashboardPage() {
  const user = await requireUser();
  const workspace = await getPrimaryWorkspace(user.id);
  const { recentSubjects, recentTopics, progress, subjectCount, recentMaterials, recentJobs, groups } = await getDashboardData(workspace.id, user.id);
  // Phase 8.5 — real Quiz/AI-Tutor activity, global (no scope) so it
  // covers every quiz attempt and Tutor session this user has, personal
  // or group. Kept separate from `progress` above (ChapterStatus
  // completion) — see StudyActivityWidget's doc comment.
  const studyActivity = await getStudyProgress(user.id);
  const firstName = user.name?.split(" ")[0] ?? "there";

  return (
    <>
      <Topbar>
        <span className="font-display text-sm font-semibold text-ink dark:text-white">Home</span>
      </Topbar>
      <main className="flex-1 overflow-y-auto px-4 py-6 sm:px-6 sm:py-8">
        <div className="mx-auto max-w-6xl space-y-8">
          {/* Header Banner */}
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pb-2 border-b border-line/60 dark:border-line-dark/60">
            <div>
              <h1 className="font-display text-2xl font-semibold text-ink dark:text-white">
                {greeting()}, {firstName}.
              </h1>
              <p className="mt-1 text-sm text-ink-muted dark:text-white/50">
                {subjectCount === 0
                  ? "Create your first subject to start organizing your knowledge."
                  : `${subjectCount} ${subjectCount === 1 ? "subject" : "subjects"} in your workspace.`}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-accent/20 bg-accent-soft/50 px-3 py-1 font-mono text-xs font-medium text-accent-strong dark:bg-accent-soft/20">
                <Sparkles className="h-3.5 w-3.5" />
                Active Study Session
              </span>
            </div>
          </div>

          {/* Quick Action Tiles */}
          <section>
            <QuickActions />
          </section>

          {/* Intelligent Bento Grid Layout */}
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
            {/* Primary Column (Curriculum & Learning Track) */}
            <div className="space-y-8 lg:col-span-7 xl:col-span-8">
              {recentTopics.length > 0 && (
                <section>
                  <h2 className="mb-3 font-display text-base font-semibold text-ink dark:text-white">
                    Continue Learning
                  </h2>
                  <div className="space-y-2">
                    {recentTopics.map((topic) => (
                      <Link
                        key={topic.id}
                        href={`/subjects/${topic.chapter.subject.id}/chapters/${topic.chapter.id}/topics/${topic.id}`}
                        className="card card-hover flex items-center justify-between px-4 py-3.5"
                      >
                        <div className="min-w-0 pr-4">
                          <p className="truncate text-sm font-medium text-ink dark:text-white">{topic.name}</p>
                          <p className="truncate text-xs text-ink-faint dark:text-white/40 mt-0.5">
                            {topic.chapter.subject.name} · {topic.chapter.name}
                          </p>
                        </div>
                        <span className="shrink-0 text-xs text-ink-faint dark:text-white/30 font-mono">
                          {formatDistanceToNow(new Date(topic.updatedAt), { addSuffix: true })}
                        </span>
                      </Link>
                    ))}
                  </div>
                </section>
              )}

              <section>
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="font-display text-base font-semibold text-ink dark:text-white">Recent Subjects</h2>
                  {recentSubjects.length > 0 && (
                    <Link href="/subjects" className="text-xs font-medium text-ink-muted hover:text-ink dark:text-white/50 dark:hover:text-white">
                      View all
                    </Link>
                  )}
                </div>
                {recentSubjects.length === 0 ? (
                  <EmptyState
                    icon={BookOpen}
                    title="No subjects yet"
                    description="Create your first subject to start organizing chapters, topics, and materials."
                    action={<NewSubjectButton />}
                  />
                ) : (
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    {recentSubjects.map((subject) => (
                      <SubjectCard key={subject.id} subject={subject} />
                    ))}
                  </div>
                )}
              </section>

              {progress.length > 0 && (
                <section>
                  <h2 className="mb-3 flex items-center gap-2 font-display text-base font-semibold text-ink dark:text-white">
                    <TrendingUp className="h-4 w-4 text-ink-faint" />
                    Curriculum Progress
                  </h2>
                  <div className="card space-y-4 p-5">
                    {progress.map((p) => (
                      <ProgressRow key={p.id} {...p} />
                    ))}
                  </div>
                </section>
              )}

              <DashboardGroupsSection groups={groups} />
            </div>

            {/* Analytical Sidebar Column */}
            <div className="space-y-6 lg:col-span-5 xl:col-span-4">
              <section>
                <h2 className="mb-3 flex items-center gap-2 font-display text-base font-semibold text-ink dark:text-white">
                  <Activity className="h-4 w-4 text-ink-faint" />
                  Study Analytics
                </h2>
                <StudyActivityWidget progress={studyActivity} />
              </section>

              <section>
                <h2 className="mb-3 flex items-center gap-2 font-display text-base font-semibold text-ink dark:text-white">
                  <Sparkles className="h-4 w-4 text-ink-faint" />
                  Live AI Pipeline
                </h2>
                <AiProcessingWidget jobs={recentJobs} />
              </section>

              <section>
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="flex items-center gap-2 font-display text-base font-semibold text-ink dark:text-white">
                    <FolderOpen className="h-4 w-4 text-ink-faint" />
                    Recent Materials
                  </h2>
                  {recentMaterials.length > 0 && (
                    <Link href="/materials" className="text-xs font-medium text-ink-muted hover:text-ink dark:text-white/50 dark:hover:text-white">
                      View all
                    </Link>
                  )}
                </div>
                {recentMaterials.length === 0 ? (
                  <EmptyState
                    icon={FolderOpen}
                    title="No materials yet"
                    description="Upload files or save links to get started."
                    action={<UploadMaterialDialog scope={{}} />}
                  />
                ) : (
                  <div className="space-y-3">
                    {recentMaterials.map((material) => (
                      <MaterialCard key={material.id} material={material} />
                    ))}
                  </div>
                )}
              </section>
            </div>
          </div>
        </div>
      </main>
      <CreateSubjectDialog />
      <CreateGroupDialog />
    </>
  );
}
