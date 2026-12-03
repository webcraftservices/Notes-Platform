import { Topbar } from "@/components/shell/topbar";
import { Skeleton, CardGridSkeleton } from "@/components/ui/skeleton";

export default function ChapterDetailLoading() {
  return (
    <>
      <Topbar>
        <Skeleton className="h-4 w-48" />
      </Topbar>
      <main className="flex-1 overflow-y-auto px-6 py-8">
        <div className="mx-auto max-w-5xl space-y-8">
          <div className="flex items-center justify-between pb-2">
            <div className="space-y-2">
              <Skeleton className="h-8 w-52" />
              <Skeleton className="h-4 w-64" />
            </div>
            <Skeleton className="h-9 w-28 rounded-sm" />
          </div>
          <CardGridSkeleton count={4} />
        </div>
      </main>
    </>
  );
}
