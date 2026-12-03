import { Topbar } from "@/components/shell/topbar";
import { Skeleton } from "@/components/ui/skeleton";

export default function FlashcardDeckLoading() {
  return (
    <>
      <Topbar>
        <Skeleton className="h-4 w-48" />
      </Topbar>
      <main className="flex-1 overflow-y-auto px-6 py-8">
        <div className="mx-auto max-w-2xl space-y-6">
          <div className="flex items-center justify-between">
            <Skeleton className="h-7 w-56" />
            <Skeleton className="h-6 w-24" />
          </div>
          <Skeleton className="h-2 w-full rounded-full" />
          <div className="card h-72 w-full p-8 flex flex-col justify-between">
            <div className="flex justify-between">
              <Skeleton className="h-4 w-20" />
              <Skeleton className="h-4 w-16" />
            </div>
            <div className="space-y-3">
              <Skeleton className="h-6 w-3/4 mx-auto" />
              <Skeleton className="h-4 w-1/2 mx-auto" />
            </div>
            <div className="flex justify-center">
              <Skeleton className="h-9 w-32 rounded-sm" />
            </div>
          </div>
        </div>
      </main>
    </>
  );
}
