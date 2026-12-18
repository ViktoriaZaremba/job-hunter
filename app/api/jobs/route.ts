import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase";
import { getRequestUser, unauthorized } from "@/lib/api-auth";

// Per-request auth (cookie or Bearer token): never prerender, and never
// cache fetches (a cached token lookup would keep revoked tokens alive).
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function GET(request: NextRequest) {
  try {
    const auth = await getRequestUser(request);
    if (!auth) return unauthorized();
    const user = { id: auth.userId };

    const { data: jobs, error } = await supabase
      .from("jobs")
      .select("*")
      .eq("user_id", user.id)
      .order("scraped_at", { ascending: false });

    if (error) throw error;

    const transformedJobs = jobs?.map(job => ({
      id: job.id,
      companyId: job.company_id,
      companyName: job.company_name,
      title: job.title,
      url: job.url,
      description: job.description,
      experience: job.experience,
      scrapedAt: job.scraped_at,
      isRelevant: job.is_relevant,
      matchedKeywords: job.matched_keywords ?? undefined,
      source: job.source ?? "company",
    }));

    return NextResponse.json(transformedJobs || []);
  } catch (error) {
    console.error("Error fetching jobs:", error);
    return NextResponse.json(
      { error: "Failed to fetch jobs" },
      { status: 500 }
    );
  }
}
