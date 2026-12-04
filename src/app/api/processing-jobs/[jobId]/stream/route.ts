import { handleProcessingJobsStream } from "@/app/api/processing-jobs/stream/route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request, props: { params: Promise<{ jobId: string }> }): Promise<Response> {
  const params = await props.params;
  return handleProcessingJobsStream(req, params.jobId);
}

