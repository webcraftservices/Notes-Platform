import { NextResponse } from "next/server";
import {
  BILLING_CURRENCY,
  CATALOG_VERSION,
  listExamPackProducts,
  listSubscriptionProducts,
  listTranscriptionPackProducts,
} from "@/lib/billing/catalog";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({
    version: CATALOG_VERSION,
    currency: BILLING_CURRENCY,
    subscriptions: listSubscriptionProducts(),
    examPacks: listExamPackProducts(),
    transcriptionPacks: listTranscriptionPackProducts(),
  });
}
