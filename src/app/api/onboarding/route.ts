import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getSessionUser, getPrimaryWorkspace, NotAuthorizedError } from "@/lib/access";
import { onboardingSchema } from "@/lib/validation/profile";
import { zodError, jsonError, UNAUTHORIZED, FORBIDDEN } from "@/lib/api-response";
import {
  assertCanCreateSubject,
  StructuralLimitExceededError,
} from "@/lib/billing/structural-limits";

export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  const body = await req.json().catch(() => null);
  const parsed = onboardingSchema.safeParse(body);
  if (!parsed.success) return zodError(parsed.error);

  const { usageIntent, firstSubjectName } = parsed.data;
  let workspace;
  try {
    workspace = await getPrimaryWorkspace(user.id);
    if (firstSubjectName) {
      await assertCanCreateSubject(user.id);
    }
  } catch (err) {
    if (err instanceof NotAuthorizedError) return FORBIDDEN();
    if (err instanceof StructuralLimitExceededError) {
      return jsonError(err.message, err.status, {
        code: err.code,
        resource: err.resource,
        currentCount: err.currentCount,
        limit: err.limit,
      });
    }
    throw err;
  }

  // Workspace "mode" (STUDY vs MEETING) follows the intent the user picked
  // — this is what later phases use to choose the AI note template (spec §16).
  const workspaceMode = usageIntent === "MEETINGS" ? "MEETING" : "STUDY";

  await db.$transaction([
    db.profile.update({
      where: { userId: user.id },
      data: { usageIntent, onboardedAt: new Date() },
    }),
    db.workspace.update({
      where: { id: workspace.id },
      data: { mode: workspaceMode },
    }),
    ...(firstSubjectName
      ? [db.subject.create({ data: { workspaceId: workspace.id, name: firstSubjectName } })]
      : []),
  ]);

  return NextResponse.json({ success: true });
}
