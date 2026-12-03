import { Topbar } from "@/components/shell/topbar";
import { Skeleton } from "@/components/ui/skeleton";

export default function AssistantLoading() {
  return (
    <>
      <Topbar>
        <Skeleton className="h-4 w-36" />
      </Topbar>
      <main className="flex-1 flex flex-col p-6 max-w-4xl mx-auto w-full">
        <div className="flex-1 space-y-4 py-4">
          <div className="flex gap-3 max-w-md">
            <Skeleton className="h-8 w-8 rounded-full shrink-0" />
            <div className="card p-4 space-y-2 flex-1">
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-4 w-1/2" />
            </div>
          </div>
        </div>
        <div className="pt-4 border-t border-line dark:border-line-dark">
          <Skeleton className="h-20 w-full rounded-md" />
        </div>
      </main>
    </>
  );
}
