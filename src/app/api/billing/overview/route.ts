import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/access";
import { UNAUTHORIZED } from "@/lib/api-response";
import { getComprehensiveBillingSummary } from "@/lib/billing/service";

export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  const summary = await getComprehensiveBillingSummary(user.id);
  return NextResponse.json(summary);
}
