import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase";
import { getSessionUser, unauthorized } from "@/lib/api-auth";
import {
  generateApiToken,
  MAX_ACTIVE_TOKENS_PER_USER,
  validateTokenName,
} from "@/lib/api-tokens";

// Per-request auth: never prerender, never cache fetches (stale token list).
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/*
 * Personal API token management. SESSION ONLY: a token must not be able
 * to list, mint or revoke tokens, so these routes ignore Authorization.
 */

function toApiToken(row: any) {
  return {
    id: row.id,
    name: row.name,
    prefix: row.token_prefix,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? null,
  };
}

/** GET /api/tokens — the caller's active (not revoked) tokens. */
export async function GET() {
  try {
    const auth = await getSessionUser();
    if (!auth) return unauthorized();

    const { data, error } = await supabase
      .from("api_tokens")
      .select("id, name, token_prefix, created_at, last_used_at")
      .eq("user_id", auth.userId)
      .is("revoked_at", null)
      .order("created_at", { ascending: false });
    if (error) throw error;

    return NextResponse.json((data ?? []).map(toApiToken));
  } catch (error) {
    console.error("GET /api/tokens:", error);
    return NextResponse.json(
      { error: "Failed to load tokens" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/tokens { name } — mint a token. The plaintext is in this
 * response only; the database keeps its SHA-256 hash.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await getSessionUser();
    if (!auth) return unauthorized();

    const body = await request.json().catch(() => null);
    const nameCheck = validateTokenName(body?.name);
    if (!nameCheck.ok) {
      return NextResponse.json({ error: nameCheck.error }, { status: 400 });
    }

    const { count, error: countErr } = await supabase
      .from("api_tokens")
      .select("id", { count: "exact", head: true })
      .eq("user_id", auth.userId)
      .is("revoked_at", null);
    if (countErr) throw countErr;
    if ((count ?? 0) >= MAX_ACTIVE_TOKENS_PER_USER) {
      return NextResponse.json(
        {
          error: `You can have at most ${MAX_ACTIVE_TOKENS_PER_USER} active tokens. Revoke one first.`,
        },
        { status: 400 }
      );
    }

    const { token, hash, prefix } = generateApiToken();
    const { data, error } = await supabase
      .from("api_tokens")
      .insert({
        user_id: auth.userId,
        name: nameCheck.name,
        token_hash: hash,
        token_prefix: prefix,
      })
      .select("id, name, token_prefix, created_at, last_used_at")
      .single();
    if (error) throw error;

    return NextResponse.json(
      { ...toApiToken(data), token },
      { status: 201, headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    console.error("POST /api/tokens:", error);
    return NextResponse.json(
      { error: "Failed to create token" },
      { status: 500 }
    );
  }
}
