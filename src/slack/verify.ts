import { hmacHex, timingSafeEqual } from "../lib/crypto";

/** Max age of a Slack request timestamp (replay protection). */
export const MAX_SKEW_SECONDS = 5 * 60;

/**
 * Verify a Slack request signature: `v0=` + hex HMAC-SHA256 of `v0:${timestamp}:${rawBody}`.
 * Rejects missing headers and timestamps more than 5 minutes from now.
 */
export async function verifySlackSignature(
  signingSecret: string,
  timestamp: string | undefined | null,
  signature: string | undefined | null,
  rawBody: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!signingSecret || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > MAX_SKEW_SECONDS) return false;
  const expected = `v0=${await hmacHex(signingSecret, `v0:${timestamp}:${rawBody}`)}`;
  return timingSafeEqual(expected, signature);
}
