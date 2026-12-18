import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase";
import { getRequestUser, unauthorized } from "@/lib/api-auth";

// Per-request auth (cookie or Bearer token): never prerender, and never
// cache fetches (a cached token lookup would keep revoked tokens alive).
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function DELETE(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const auth = await getRequestUser(request);
    if (!auth) return unauthorized();
    const user = { id: auth.userId };

    const { id } = params;
    const { data, error } = await supabase
      .from("jobs")
      .delete()
      .eq("id", id)
      .eq("user_id", user.id)
      .select("id");
    if (error && error.code !== "22P02") throw error; // 22P02: malformed uuid
    if (!data || data.length === 0) {
      return NextResponse.json({ error: "Job not found" }, { status: 404 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting job:", error);
    return NextResponse.json(
      { error: "Failed to delete job" },
      { status: 500 }
    );
  }
}
