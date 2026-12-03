/**
 * Authoritative source-locked no-refund business policy.
 *
 * Current approved policy: Zenote does not offer refunds.
 * Changing this policy requires an intentional, reviewed source-code release
 * rather than an environment variable, admin setting, or mutable runtime object.
 */
export const BILLING_REFUNDS_ENABLED_BY_POLICY = false as const;

/**
 * Fail-closed policy gate for application-initiated refund flows.
 * Intentionally ignores environment variables and runtime configuration so
 * an accidental env override or runtime mutation cannot enable refunds.
 */
export function areRefundsEnabledByPolicy(): boolean {
  return BILLING_REFUNDS_ENABLED_BY_POLICY;
}
