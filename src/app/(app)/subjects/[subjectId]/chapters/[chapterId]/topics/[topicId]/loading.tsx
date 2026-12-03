import { Topbar } from "@/components/shell/topbar";
import { Skeleton, EditorSkeleton } from "@/components/ui/skeleton";

export default function TopicDetailLoading() {
  return (
    <>
      <Topbar>
        <Skeleton className="h-4 w-56" />
      </Topbar>
      <main className="flex-1 overflow-y-auto">
        <EditorSkeleton />
      </main>
    </>
  );
}
