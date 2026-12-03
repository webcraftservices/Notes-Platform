import { Topbar } from "@/components/shell/topbar";
import { Skeleton } from "@/components/ui/skeleton";

export default function QuizLoading() {
  return (
    <>
      <Topbar>
        <Skeleton className="h-4 w-48" />
      </Topbar>
      <main className="flex-1 overflow-y-auto px-6 py-8">
        <div className="mx-auto max-w-3xl space-y-6">
          <div className="space-y-2">
            <Skeleton className="h-7 w-64" />
            <Skeleton className="h-4 w-32" />
          </div>
          <div className="space-y-4">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="card p-5 space-y-4">
                <Skeleton className="h-4 w-24" />
                <Skeleton className="h-5 w-3/4" />
                <div className="space-y-2 pt-2">
                  <Skeleton className="h-10 w-full rounded-sm" />
                  <Skeleton className="h-10 w-full rounded-sm" />
                  <Skeleton className="h-10 w-full rounded-sm" />
                </div>
              </div>
            ))}
          </div>
        </div>
      </main>
    </>
  );
}
