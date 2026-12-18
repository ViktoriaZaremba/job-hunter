import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase";
import { dbToApplication, applicationToDb } from "@/lib/api-transformers";
import { getBusinessDaysSinceContact } from "@/lib/pipeline-helpers";
import { fetchPipelineForUser } from "@/lib/pipeline-store";
import { applyOperations, ValidationError } from "@/lib/pipeline-resolver";
import {
  filterApplications,
  resolveRequestOperations,
  toCompactApplication,
  validateCreateApplicationBody,
  validatePatchFields,
} from "@/lib/pipeline-agent";
import { getRequestUser, unauthorized } from "@/lib/api-auth";

// Per-request auth (cookie or Bearer token): never prerender, and never
// cache fetches (a cached token lookup would keep revoked tokens alive).
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/**
 * GET /api/applications
 *   ?view=compact   one small object per application (for API agents)
 *   ?q=<text>       case-insensitive match on company or position
 *   ?stage=<name>   current stage name (e.g. "HR Interview", "Rejected")
 *   ?open=true|false  not rejected and not closed (Offer Accepted/Declined)
 * Without parameters the full list is returned, unchanged (the UI uses it).
 */
export async function GET(request: NextRequest) {
  try {
    const auth = await getRequestUser(request);
    if (!auth) return unauthorized();

    const params = request.nextUrl.searchParams;
    const view = params.get("view");
    if (view && view !== "compact" && view !== "full") {
      return NextResponse.json(
        { error: 'view must be "compact" or "full"' },
        { status: 400 }
      );
    }
    const filters = {
      q: params.get("q"),
      stage: params.get("stage"),
      open: params.get("open"),
    };
    const needsPipeline =
      view === "compact" || !!filters.stage || !!filters.open;

    const { data: applications, error } = await supabase
      .from("applications")
      .select("*")
      .eq("user_id", auth.userId)
      .order("created_at", { ascending: false });

    if (error) throw error;

    let transformed = (applications ?? []).map((app) => {
      const a = dbToApplication(app);
      if (a.lastContactDate) {
        a.businessDaysSinceContact = getBusinessDaysSinceContact(
          a.lastContactDate
        );
      }
      return a;
    });

    if (needsPipeline || filters.q) {
      const pipeline = needsPipeline
        ? await fetchPipelineForUser(auth.userId)
        : { id: "", userId: auth.userId, stages: [] };
      transformed = filterApplications(transformed, pipeline, filters);
      if (view === "compact") {
        return NextResponse.json(
          transformed.map((a) => toCompactApplication(a, pipeline))
        );
      }
    }

    return NextResponse.json(transformed);
  } catch (error: any) {
    if (error instanceof ValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("Error fetching applications:", error);
    return NextResponse.json(
      { error: "Failed to fetch applications" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/applications
 * Body: { companyName, position, url?, notes?,
 *         stage?, substatus?,              // start in a stage other than To-do
 *         fields?: { hrName, salary, ... } // any patch_fields field }
 *   ?view=compact returns the compact shape.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await getRequestUser(request);
    if (!auth) return unauthorized();

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "JSON body required" }, { status: 400 });
    }

    validateCreateApplicationBody(body); // throws ValidationError → 400

    const pipeline = await fetchPipelineForUser(auth.userId);
    const today = new Date().toISOString().split("T")[0];

    // Optional initial stage + extra fields, validated like PATCH.
    const ops: any[] = [];
    if (body.stage !== undefined) {
      ops.push({
        op: "set_stage_status",
        stage: body.stage,
        substatus: body.substatus ?? null,
      });
    }
    const extraFields =
      body.fields !== undefined ? validatePatchFields(body.fields) : {};
    const resolved =
      ops.length > 0
        ? resolveRequestOperations({ ops }, pipeline, {
            currentNotes: null,
            today,
          })
        : [];
    const state = applyOperations({ stageStatuses: {} }, resolved, pipeline);

    const dbData = {
      ...applicationToDb(extraFields),
      user_id: auth.userId,
      company_name: body.companyName,
      position: body.position,
      url: body.url ?? null,
      notes: body.notes ?? extraFields.notes ?? null,
      last_contact_date: extraFields.lastContactDate || today,

      // Single source of truth: empty stage_statuses → canonical = To-do
      stage_statuses: state.stageStatuses,
      current_stage_id: state.currentStageId,
      rejected_at_stage_id: state.rejectedAtStageId,
    };

    const { data: application, error } = await supabase
      .from("applications")
      .insert(dbData)
      .select()
      .single();

    if (error) throw error;

    await supabase.from("activity_log").insert({
      application_id: application.id,
      event: "Application created",
      details: `${body.position} at ${body.companyName}`,
    });

    const created = dbToApplication(application);
    if (request.nextUrl.searchParams.get("view") === "compact") {
      return NextResponse.json(toCompactApplication(created, pipeline), {
        status: 201,
      });
    }
    return NextResponse.json(created, { status: 201 });
  } catch (error: any) {
    if (error instanceof ValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("Error creating application:", error);
    return NextResponse.json(
      { error: error?.message ?? "Failed to create application" },
      { status: 500 }
    );
  }
}
