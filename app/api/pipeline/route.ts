import { NextRequest, NextResponse } from "next/server";
import { fetchPipelineForUser } from "@/lib/pipeline-store";
import { compactPipeline } from "@/lib/pipeline-agent";
import { getRequestUser, unauthorized } from "@/lib/api-auth";

// Per-request auth (cookie or Bearer token): never prerender, and never
// cache fetches (a cached token lookup would keep revoked tokens alive).
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/**
 * GET /api/pipeline — the caller's pipeline (stages + substatuses).
 *   ?view=compact → names only: { stages: [{ name, substatuses }, ...] }
 */
export async function GET(request: NextRequest) {
  try {
    const auth = await getRequestUser(request);
    if (!auth) return unauthorized();

    const pipeline = await fetchPipelineForUser(auth.userId);
    if (request.nextUrl.searchParams.get("view") === "compact") {
      return NextResponse.json(compactPipeline(pipeline));
    }
    return NextResponse.json(pipeline);
  } catch (error: any) {
    console.error("GET /api/pipeline error:", error);
    return NextResponse.json(
      { error: "Failed to load pipeline" },
      { status: 500 }
    );
  }
}
