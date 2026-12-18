import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase";
import { getRequestUser, unauthorized } from "@/lib/api-auth";

// Per-request auth (cookie or Bearer token): never prerender, and never
// cache fetches (a cached token lookup would keep revoked tokens alive).
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function POST(request: NextRequest) {
  try {
    const auth = await getRequestUser(request);
    if (!auth) return unauthorized();
    const user = { id: auth.userId };

    const body = await request.json().catch(() => null);
    const ids: unknown = body?.ids ?? [];

    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      !ids.every((x) => typeof x === "string")
    ) {
      return NextResponse.json(
        { error: "ids must be a non-empty array of job id strings" },
        { status: 400 }
      );
    }

    const { data, error } = await supabase
      .from("jobs")
      .delete()
      .in("id", ids as string[])
      .eq("user_id", user.id) // ensure user can only delete their own jobs
      .select("id");

    if (error) {
      if (error.code === "22P02") {
        return NextResponse.json(
          { error: "ids must be valid job ids" },
          { status: 400 }
        );
      }
      throw error;
    }

    return NextResponse.json({ success: true, deleted: data?.length ?? 0 });
  } catch (error) {
    console.error("Error bulk deleting jobs:", error);
    return NextResponse.json(
      { error: "Failed to delete jobs" },
      { status: 500 }
    );
  }
}
