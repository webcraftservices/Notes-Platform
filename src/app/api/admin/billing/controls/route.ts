import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { getSessionUser, NotAuthorizedError, requireBillingAdmin } from "@/lib/access";
import { FORBIDDEN, UNAUTHORIZED, zodError } from "@/lib/api-response";

const controlSchema = z.object({
  key: z.enum([
    "EMERGENCY_DISABLE_AI",
    "EMERGENCY_DISABLE_TRANSCRIPTION",
    "EMERGENCY_DISABLE_UPLOADS",
    "EMERGENCY_DISABLE_BILLING_CHECKOUT",
  ]),
  enabled: z.boolean(),
  reason: z.string().min(3).max(500),
});

export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  try {
    await requireBillingAdmin(user.id);
  } catch (err) {
    if (err instanceof NotAuthorizedError) return FORBIDDEN();
    throw err;
  }

  const body = await req.json().catch(() => null);
  const parsed = controlSchema.safeParse(body);
  if (!parsed.success) return zodError(parsed.error);

  const control = await db.billingSystemControl.upsert({
    where: { key: parsed.data.key },
    create: {
      key: parsed.data.key,
      enabled: parsed.data.enabled,
      reason: parsed.data.reason,
      updatedBy: user.id,
    },
    update: {
      enabled: parsed.data.enabled,
      reason: parsed.data.reason,
      updatedBy: user.id,
    },
  });

  return NextResponse.json({ control });
}
