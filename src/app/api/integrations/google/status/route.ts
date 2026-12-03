import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/access";
import { getGoogleConnectionStatus } from "@/lib/google-connection";
import { getPlanLimits, getUserSubscriptionPlan } from "@/lib/plans";
import { UNAUTHORIZED } from "@/lib/api-response";

export async function GET() {
  const user = await getSessionUser();
  if (!user) return UNAUTHORIZED();

  try {
    const [status, subscription] = await Promise.all([
      getGoogleConnectionStatus(user.id),
      getUserSubscriptionPlan(user.id).catch(() => null),
    ]);
    const plan = getPlanLimits(subscription?.plan ?? "FREE");

    return NextResponse.json({
      ...status,
      enabledOnPlan: plan?.advancedFeatures?.googleDriveSync ?? false,
    });
  } catch {
    return NextResponse.json({ connected: false, enabledOnPlan: false });
  }
}
