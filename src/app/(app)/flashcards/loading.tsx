import { Topbar } from "@/components/shell/topbar";
import { Skeleton, CardGridSkeleton } from "@/components/ui/skeleton";

export default function FlashcardsLoading() {
  return (
    <>
      <Topbar>
        <Skeleton className="h-4 w-36" />
      </Topbar>
      <main className="flex-1 overflow-y-auto px-6 py-8">
        <div className="mx-auto max-w-5xl space-y-8">
          <div className="space-y-2">
            <Skeleton className="h-8 w-48" />
            <Skeleton className="h-4 w-96" />
          </div>
          <CardGridSkeleton count={6} />
        </div>
      </main>
    </>
  );
}
