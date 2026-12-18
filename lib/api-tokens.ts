/**
 * Personal API tokens — pure helpers (no DB access, safe to unit-test).
 *
 * Format: "jt_" + 32 random bytes, base64url-encoded (43 chars).
 * Only the SHA-256 hex digest is stored (api_tokens.token_hash); the
 * plaintext is shown to the user exactly once, when the token is created.
 * Never log a token.
 */

import { createHash, randomBytes } from "crypto";

export const TOKEN_PREFIX = "jt_";
const TOKEN_BYTES = 32;
/** Characters of the token kept for display, e.g. "jt_AbCd1234". */
const DISPLAY_PREFIX_LENGTH = TOKEN_PREFIX.length + 8;
const TOKEN_RE = /^jt_[A-Za-z0-9_-]{43}$/;

export const TOKEN_NAME_MAX = 100;
export const MAX_ACTIVE_TOKENS_PER_USER = 20;

export interface GeneratedToken {
  token: string; // plaintext — return to the user once, never store
  hash: string; // sha256 hex — store this
  prefix: string; // for display
}

export function generateApiToken(): GeneratedToken {
  const token = TOKEN_PREFIX + randomBytes(TOKEN_BYTES).toString("base64url");
  return { token, hash: hashApiToken(token), prefix: tokenDisplayPrefix(token) };
}

export function hashApiToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function tokenDisplayPrefix(token: string): string {
  return token.slice(0, DISPLAY_PREFIX_LENGTH);
}

export function isWellFormedApiToken(token: string): boolean {
  return TOKEN_RE.test(token);
}

/**
 * Parse an Authorization header.
 *   - no header / not a Bearer header → { kind: "none" }
 *   - "Bearer <something>"            → { kind: "bearer", token } where
 *     token is the trimmed value (may or may not be well-formed)
 */
export function parseAuthorizationHeader(
  header: string | null | undefined
): { kind: "none" } | { kind: "bearer"; token: string } {
  if (!header) return { kind: "none" };
  const m = /^\s*Bearer\s+(\S+)\s*$/i.exec(header);
  if (!m) {
    // An Authorization header that is not "Bearer <token>" is still an
    // explicit auth attempt; treat it as a bad bearer token, not as
    // "no header", so we never silently fall back to a cookie session.
    return /^\s*Bearer\b/i.test(header)
      ? { kind: "bearer", token: "" }
      : { kind: "none" };
  }
  return { kind: "bearer", token: m[1] };
}

/** Validate a user-supplied token name. Returns the trimmed name or an error. */
export function validateTokenName(
  raw: unknown
): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "name is required" };
  }
  const name = raw.trim();
  if (name.length > TOKEN_NAME_MAX) {
    return {
      ok: false,
      error: `name must be at most ${TOKEN_NAME_MAX} characters`,
    };
  }
  return { ok: true, name };
}

/** last_used_at is written at most this often per token. */
export const LAST_USED_THROTTLE_MS = 60_000;

export function shouldTouchLastUsed(
  lastUsedAt: string | null | undefined,
  now: number = Date.now()
): boolean {
  if (!lastUsedAt) return true;
  const t = Date.parse(lastUsedAt);
  if (Number.isNaN(t)) return true;
  return now - t >= LAST_USED_THROTTLE_MS;
}
