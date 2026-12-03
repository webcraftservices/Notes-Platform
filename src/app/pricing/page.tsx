import { getSessionUser } from "@/lib/access";
import { getUserSubscriptionPlan } from "@/lib/plans";
import { getDefaultPaymentGateway } from "@/lib/billing/service";
import { PricingCatalogView } from "@/components/billing/pricing-catalog-view";

export const dynamic = "force-dynamic";

export default async function PricingPage() {
  const user = await getSessionUser().catch(() => null);
  const sub = user ? await getUserSubscriptionPlan(user.id).catch(() => null) : null;
  const gateway = getDefaultPaymentGateway();
  const gatewayConfigured = gateway.isConfigured();
  const keyId = gateway.getPublicKeyId();
  const gatewayMode: "unconfigured" | "test" | "live" = !gatewayConfigured
    ? "unconfigured"
    : keyId?.startsWith("rzp_test_")
      ? "test"
      : "live";

  return (
    <PricingCatalogView
      isAuthenticated={Boolean(user)}
      currentPlan={sub?.canonicalPlan ?? null}
      gatewayConfigured={gatewayConfigured}
      gatewayMode={gatewayMode}
    />
  );
}
