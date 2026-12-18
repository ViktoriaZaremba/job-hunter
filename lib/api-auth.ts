/**
 * Request authentication for API routes.
 *
 *   getRequestUser(req)  — data routes. Accepts a personal API token
 *                          ("Authorization: Bearer jt_...") or the
 *                          NextAuth session cookie.
 *   getSessionUser()     — session only. Use for routes a token must not
 *                          reach: token management, scraper (OpenAI cost),
 *                          feedback.
 *
 * Both return the caller's users.id; every route must scope its reads and
 * writes to that id.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { supabaseAdmin as supabase } from "@/lib/supabase";
import {
  hashApiToken,
  isWellFormedApiToken,
  parseAuthorizationHeader,
  shouldTouchLastUsed,
} from "@/lib/api-tokens";

export interface RequestUser {
  userId: string;
  email: string;
  via: "session" | "token";
}

/**
 * Token if an Authorization: Bearer header is present (a bad or revoked
 * token returns null — no fallback to the cookie), otherwise the session.
 */
export async function getRequestUser(
  req: NextRequest
): Promise<RequestUser | null> {
  const auth = parseAuthorizationHeader(req.headers.get("authorization"));
  if (auth.kind === "bearer") {
    return getTokenUser(auth.token);
  }
  return getSessionUser();
}

export async function getSessionUser(): Promise<RequestUser | null> {
  const session = await getServerSession(authOptions);
  const email = session?.user?.email;
  if (!email) return null;

  const { data: user } = await supabase
    .from("users")
    .select("id")
    .eq("email", email)
    .maybeSingle();
  if (!user) return null;

  return { userId: user.id, email, via: "session" };
}

async function getTokenUser(token: string): Promise<RequestUser | null> {
  if (!isWellFormedApiToken(token)) return null;

  const { data: row, error } = await supabase
    .from("api_tokens")
    .select("id, user_id, revoked_at, last_used_at")
    .eq("token_hash", hashApiToken(token))
    .maybeSingle();
  if (error) {
    console.error("api token lookup failed:", error.message);
    return null;
  }
  if (!row || row.revoked_at) return null;

  const { data: user } = await supabase
    .from("users")
    .select("id, email")
    .eq("id", row.user_id)
    .maybeSingle();
  if (!user) return null;

  if (shouldTouchLastUsed(row.last_used_at)) {
    const { error: touchErr } = await supabase
      .from("api_tokens")
      .update({ last_used_at: new Date().toISOString() })
      .eq("id", row.id);
    if (touchErr) {
      console.error("api token last_used_at update failed:", touchErr.message);
    }
  }

  return { userId: user.id, email: user.email, via: "token" };
}

export function unauthorized(): NextResponse {
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}
