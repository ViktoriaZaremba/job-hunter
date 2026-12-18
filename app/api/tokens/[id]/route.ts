import { NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase";
import { getSessionUser, unauthorized } from "@/lib/api-auth";

// Per-request auth: never prerender, never cache fetches (stale token list).
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/**
 * DELETE /api/tokens/[id] — revoke one of the caller's tokens (SESSION
 * ONLY). The row is kept with revoked_at set, so the hash can never be
 * accepted again; it disappears from the list.
 */
export async function DELETE(
  _request: Request,
  { params }: { params: { id: string } }
) {
  try {
    const auth = await getSessionUser();
    if (!auth) return unauthorized();

    const { data, error } = await supabase
      .from("api_tokens")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", params.id)
      .eq("user_id", auth.userId)
      .is("revoked_at", null)
      .select("id");
    if (error && error.code !== "22P02") throw error; // 22P02: malformed uuid
    if (!data || data.length === 0) {
      return NextResponse.json({ error: "Token not found" }, { status: 404 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("DELETE /api/tokens/[id]:", error);
    return NextResponse.json(
      { error: "Failed to revoke token" },
      { status: 500 }
    );
  }
}
