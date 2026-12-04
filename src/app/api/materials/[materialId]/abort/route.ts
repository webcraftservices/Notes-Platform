import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getSessionUser } from "@/lib/access";
import { deleteStorageObjectSafely } from "@/lib/services/storage-cleanup";
import { FORBIDDEN, NOT_FOUND, UNAUTHORIZED, jsonError } from "@/lib/api-response";
import { releaseReservation } from "@/lib/billing/entitlements";

/**
 * Cleans up an interrupted or failed client upload (`status: "UPLOADING"`)
 * so phantom "Uploading" materials do not linger in the user's library.
 */
export async function POST(_req: Request, props: { params: Promise<{ materialId: string }> }) {
  const params = await props.params;
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  const material = await db.material.findUnique({
    where: { id: params.materialId },
    select: {
      id: true,
      ownerId: true,
      status: true,
      storageKey: true,
      deletedAt: true,
    },
  });

  if (!material) return NOT_FOUND();
  if (material.ownerId !== user.id) return FORBIDDEN();

  if (material.deletedAt != null) {
    return NextResponse.json({ aborted: true, alreadyDeleted: true });
  }

  if (material.status !== "UPLOADING") {
    return jsonError("Only in-progress uploads can be aborted.", 409);
  }

  const { count } = await db.material.updateMany({
    where: { id: material.id, ownerId: user.id, status: "UPLOADING", deletedAt: null },
    data: { status: "FAILED", deletedAt: new Date() },
  });

  if (count === 1) {
    await releaseReservation({
      operationId: `material-upload:${material.id}`,
      reason: "Upload aborted by client",
    }).catch(() => undefined);
    if (material.storageKey) {
      await deleteStorageObjectSafely(material.storageKey, {
        route: "materials/[materialId]/abort",
        op: "cleanup-aborted-upload",
        materialId: material.id,
        userId: user.id,
      });
    }
  }

  return NextResponse.json({ aborted: count === 1 });
}
