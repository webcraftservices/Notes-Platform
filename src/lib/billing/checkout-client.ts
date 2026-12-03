"use client";

import { toast } from "sonner";

declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => {
      open: () => void;
      on: (event: string, handler: (resp: unknown) => void) => void;
    };
  }
}

let razorpayScriptPromise: Promise<boolean> | null = null;

export function loadRazorpayCheckoutScript(): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  if (window.Razorpay) return Promise.resolve(true);
  if (razorpayScriptPromise) return razorpayScriptPromise;

  razorpayScriptPromise = new Promise<boolean>((resolve) => {
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.async = true;
    script.onload = () => resolve(Boolean(window.Razorpay));
    script.onerror = () => {
      razorpayScriptPromise = null;
      resolve(false);
    };
    document.body.appendChild(script);
  });

  return razorpayScriptPromise;
}

export async function startRazorpayProductCheckout(input: {
  productId: string;
  onSuccess?: () => void;
}): Promise<{ ok: boolean; status?: string }> {
  const idempotencyKey =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? `chk_${crypto.randomUUID()}`
      : `chk_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  const res = await fetch("/api/billing/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ productId: input.productId, idempotencyKey }),
  });

  const data = (await res.json().catch(() => ({}))) as {
    purchaseOrderId?: string;
    checkoutMode?: "order" | "subscription";
    checkoutPayload?: {
      keyId?: string;
      orderId?: string;
      subscriptionId?: string;
      amountPaise?: number;
      currency?: string;
      name?: string;
      description?: string;
      prefillEmail?: string;
      notes?: Record<string, string>;
    };
    error?: string;
  };

  if (!res.ok || !data?.purchaseOrderId || !data?.checkoutPayload?.keyId) {
    toast.error(data?.error ?? "Unable to initialize Razorpay checkout.");
    return { ok: false };
  }

  const loaded = await loadRazorpayCheckoutScript();
  if (!loaded || !window.Razorpay) {
    toast.error("Unable to load Razorpay Checkout script. Please check your connection and try again.");
    return { ok: false };
  }

  return new Promise<{ ok: boolean; status?: string }>((resolve) => {
    const payload = data.checkoutPayload!;
    const rzp = new window.Razorpay!({
      key: payload.keyId,
      ...(data.checkoutMode === "subscription"
        ? { subscription_id: payload.subscriptionId }
        : {
            order_id: payload.orderId,
            amount: payload.amountPaise,
            currency: payload.currency ?? "INR",
          }),
      name: "Zenote",
      description: payload.description ?? payload.name ?? "Zenote Purchase",
      prefill: payload.prefillEmail ? { email: payload.prefillEmail } : undefined,
      notes: payload.notes,
      theme: { color: "#C6862A" },
      handler: async (response: {
        razorpay_payment_id: string;
        razorpay_signature: string;
        razorpay_order_id?: string;
        razorpay_subscription_id?: string;
      }) => {
        try {
          const verifyRes = await fetch("/api/billing/verify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              purchaseOrderId: data.purchaseOrderId,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
              razorpay_order_id: response.razorpay_order_id,
              razorpay_subscription_id: response.razorpay_subscription_id,
            }),
          });
          const verifyData = (await verifyRes.json().catch(() => ({}))) as {
            status?: string;
            error?: string;
          };
          if (!verifyRes.ok) {
            toast.error(verifyData?.error ?? "Payment verification pending. Please check Billing History or Reconcile.");
            resolve({ ok: false });
            return;
          }
          toast.success(
            verifyData.status === "pending_capture"
              ? "Payment authorized and pending bank capture."
              : "Payment verified and entitlements activated!"
          );
          input.onSuccess?.();
          resolve({ ok: true, status: verifyData.status });
        } catch {
          toast.error("Network error verifying payment. Use 'Sync Billing' in Settings to reconcile.");
          resolve({ ok: false });
        }
      },
      modal: {
        ondismiss: () => {
          resolve({ ok: false, status: "dismissed" });
        },
      },
    });

    rzp.on("payment.failed", () => {
      toast.error("Payment failed or was cancelled. No quota or charge was finalized.");
      resolve({ ok: false, status: "failed" });
    });

    rzp.open();
  });
}
