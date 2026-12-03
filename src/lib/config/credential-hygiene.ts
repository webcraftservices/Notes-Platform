/**
 * Credential Hygiene & Placeholder Detection Utilities.
 *
 * Kept dependency-free so service factories, logger redaction, and strict
 * runtime config validation can share identical placeholder rules without
 * pulling filesystem or migration helpers into runtime bundles.
 */

export const KNOWN_PLACEHOLDER_SECRETS = new Set([
  "replace-with-a-random-32-byte-secret",
  "placeholder-not-a-real-secret",
  "local-compose-dev-secret-change-in-production-32bytes",
  "changeme",
  "secret",
  "dev-secret",
]);

const PLACEHOLDER_PREFIX_RE = /^(?:your[_-]|replace[_-]with[_-]|<[^>\s]{2,}>|dummy[_-]?secret)/i;
const PLACEHOLDER_ALL_CAPS_RE = /^YOUR_[A-Z0-9_]+$/;

/**
 * Returns `true` only when a non-empty credential clearly matches a known
 * sample/template placeholder (e.g. `YOUR_EXISTING_...`, `replace-with-...`).
 * Returns `false` for empty strings (checked separately as missing) and does
 * not reject benign hermetic unit-test tokens like `sk-test-placeholder`.
 */
export function isPlaceholderCredential(value: string | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  if (KNOWN_PLACEHOLDER_SECRETS.has(trimmed)) return true;
  if (PLACEHOLDER_PREFIX_RE.test(trimmed)) return true;
  if (PLACEHOLDER_ALL_CAPS_RE.test(trimmed)) return true;
  return false;
}
