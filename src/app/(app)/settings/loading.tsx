import { Topbar } from "@/components/shell/topbar";
import { Skeleton } from "@/components/ui/skeleton";

export default function SettingsLoading() {
  return (
    <>
      <Topbar>
        <Skeleton className="h-4 w-32" />
      </Topbar>
      <main className="flex-1 overflow-y-auto px-6 py-8">
        <div className="mx-auto max-w-3xl space-y-8">
          <div className="space-y-2">
            <Skeleton className="h-7 w-40" />
            <Skeleton className="h-4 w-64" />
          </div>
          <div className="card p-6 space-y-5">
            <Skeleton className="h-5 w-24" />
            <div className="space-y-2">
              <Skeleton className="h-4 w-16" />
              <Skeleton className="h-10 w-full rounded-sm" />
            </div>
            <div className="space-y-2">
              <Skeleton className="h-4 w-16" />
              <Skeleton className="h-5 w-48" />
            </div>
          </div>
          <div className="card p-6 space-y-5">
            <Skeleton className="h-5 w-32" />
            <Skeleton className="h-24 w-full rounded-md" />
          </div>
        </div>
      </main>
    </>
  );
}
