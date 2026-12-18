import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase";
import { getRequestUser, unauthorized } from "@/lib/api-auth";

// Per-request auth (cookie or Bearer token): never prerender, and never
// cache fetches (a cached token lookup would keep revoked tokens alive).
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const EVENT_MAX = 200;
const DETAILS_MAX = 5000;

/**
 * True if application `id` exists and belongs to userId. Someone else's
 * application is reported as not found (404), so ids do not leak.
 */
async function ownsApplication(id: string, userId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from("applications")
    .select("id")
    .eq("id", id)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) {
    if (error.code === "22P02") return false; // malformed uuid
    throw error;
  }
  return !!data;
}

const notFound = () =>
  NextResponse.json({ error: "Application not found" }, { status: 404 });

/**
 * GET /api/applications/[id]/activity
 * Get activity log for a specific application
 */
export async function GET(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const auth = await getRequestUser(request);
    if (!auth) return unauthorized();

    const { id } = params;
    if (!(await ownsApplication(id, auth.userId))) return notFound();

    // Get activity log
    const { data: activities, error } = await supabase
      .from("activity_log")
      .select("*")
      .eq("application_id", id)
      .order("timestamp", { ascending: false });

    if (error) throw error;

    // Transform to camelCase
    const transformedActivities = activities?.map((activity) => ({
      id: activity.id,
      applicationId: activity.application_id,
      timestamp: activity.timestamp,
      event: activity.event,
      details: activity.details,
    }));

    return NextResponse.json(transformedActivities || []);
  } catch (error) {
    console.error("Error fetching activity log:", error);
    return NextResponse.json(
      { error: "Failed to fetch activity log" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/applications/[id]/activity
 * Add a new activity log entry: { event, details? }
 */
export async function POST(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const auth = await getRequestUser(request);
    if (!auth) return unauthorized();

    const { id } = params;
    const body = await request.json().catch(() => null);

    if (!body || typeof body.event !== "string" || !body.event.trim()) {
      return NextResponse.json(
        { error: "event (non-empty string) is required" },
        { status: 400 }
      );
    }
    if (body.event.length > EVENT_MAX) {
      return NextResponse.json(
        { error: `event must be at most ${EVENT_MAX} characters` },
        { status: 400 }
      );
    }
    if (
      body.details != null &&
      (typeof body.details !== "string" || body.details.length > DETAILS_MAX)
    ) {
      return NextResponse.json(
        { error: `details must be a string of at most ${DETAILS_MAX} characters` },
        { status: 400 }
      );
    }

    if (!(await ownsApplication(id, auth.userId))) return notFound();

    // Create activity log entry
    const { data: activity, error } = await supabase
      .from("activity_log")
      .insert({
        application_id: id,
        event: body.event.trim(),
        details: body.details ?? null,
      })
      .select()
      .single();

    if (error) throw error;

    // Transform to camelCase
    const transformedActivity = {
      id: activity.id,
      applicationId: activity.application_id,
      timestamp: activity.timestamp,
      event: activity.event,
      details: activity.details,
    };

    return NextResponse.json(transformedActivity, { status: 201 });
  } catch (error) {
    console.error("Error creating activity log entry:", error);
    return NextResponse.json(
      { error: "Failed to create activity log entry" },
      { status: 500 }
    );
  }
}
