import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin as supabase } from "@/lib/supabase";
import { dbToApplication, applicationToDb } from "@/lib/api-transformers";
import { applyOperations, ValidationError } from "@/lib/pipeline-resolver";
import { getBusinessDaysSinceContact } from "@/lib/pipeline-helpers";
import { fetchPipelineForUser } from "@/lib/pipeline-store";
import {
  resolveRequestOperations,
  toCompactApplication,
} from "@/lib/pipeline-agent";
import { getRequestUser, unauthorized } from "@/lib/api-auth";
import { runWithOptimisticRetry } from "@/lib/optimistic-retry";

// Per-request auth (cookie or Bearer token): never prerender, and never
// cache fetches (a cached token lookup would keep revoked tokens alive).
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const notFound = () =>
  NextResponse.json({ error: "Application not found" }, { status: 404 });

/** Load an application only if it belongs to userId (else null → 404). */
async function loadOwnApplication(id: string, userId: string) {
  const { data, error } = await supabase
    .from("applications")
    .select("*")
    .eq("id", id)
    .eq("user_id", userId)
    .maybeSingle();
  // A malformed uuid makes Postgres error out (22P02); treat it as not found.
  if (error) {
    if (error.code === "22P02") return null;
    throw error;
  }
  return data;
}

/**
 * GET /api/applications/[id] — one application (full shape, or
 * ?view=compact). Adds stage names so an agent does not need the pipeline.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const auth = await getRequestUser(request);
    if (!auth) return unauthorized();

    const row = await loadOwnApplication(params.id, auth.userId);
    if (!row) return notFound();

    const app = dbToApplication(row);
    if (app.lastContactDate) {
      app.businessDaysSinceContact = getBusinessDaysSinceContact(
        app.lastContactDate
      );
    }
    const pipeline = await fetchPipelineForUser(auth.userId);
    const compact = toCompactApplication(app, pipeline);
    if (request.nextUrl.searchParams.get("view") === "compact") {
      return NextResponse.json(compact);
    }
    return NextResponse.json({
      ...app,
      stage: compact.stage,
      substatus: compact.substatus ?? null,
      rejectedAt: compact.rejectedAt ?? null,
    });
  } catch (error: any) {
    console.error("Error fetching application:", error);
    return NextResponse.json(
      { error: "Failed to fetch application" },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const auth = await getRequestUser(request);
    if (!auth) return unauthorized();

    const body = await request.json().catch(() => null);
    const { id } = params;

    if (!body || (!body.op && !Array.isArray(body.ops))) {
      return NextResponse.json(
        {
          error:
            "Operation required: send { op, ... } or { ops: [...] } payload",
        },
        { status: 400 }
      );
    }

    const pipeline = await fetchPipelineForUser(auth.userId);
    const today = new Date().toISOString().split("T")[0];

    // Optimistic concurrency: read the row, apply the ops, and write only
    // if updated_at is still what we read. If another request changed the
    // row in between (0 rows updated), re-read and re-apply, so parallel
    // PATCHes (e.g. several add_note calls) do not overwrite each other.
    // We also set updated_at ourselves, so this works even where the
    // update_applications_updated_at trigger is missing.
    const outcome = await runWithOptimisticRetry(async () => {
      // Ownership: only the caller's own application can be changed.
      const currentApp = await loadOwnApplication(id, auth.userId);
      if (!currentApp) return { ok: true as const, value: null };

      const ops = resolveRequestOperations(body, pipeline, {
        currentNotes: currentApp.notes,
        today,
      });

      const result = applyOperations(
        { stageStatuses: currentApp.stage_statuses ?? {} },
        ops,
        pipeline
      );

      const dbUpdates: any = {
        stage_statuses: result.stageStatuses,
        current_stage_id: result.currentStageId,
        rejected_at_stage_id: result.rejectedAtStageId,
      };
      if (Object.keys(result.fieldUpdates).length > 0) {
        Object.assign(dbUpdates, applicationToDb(result.fieldUpdates));
      }
      dbUpdates.updated_at = new Date().toISOString();

      let query = supabase
        .from("applications")
        .update(dbUpdates)
        .eq("id", id)
        .eq("user_id", auth.userId);
      query =
        currentApp.updated_at == null
          ? query.is("updated_at", null)
          : query.eq("updated_at", currentApp.updated_at);
      const { data: rows, error: updateError } = await query.select();
      if (updateError) throw updateError;
      if (!rows || rows.length === 0) return { ok: false as const };

      return {
        ok: true as const,
        value: { currentApp, result, updatedApp: rows[0] },
      };
    });

    if (!outcome.ok) {
      return NextResponse.json({ error: "Conflict, retry" }, { status: 409 });
    }
    if (!outcome.value) return notFound();
    const { currentApp, result, updatedApp } = outcome.value;

    // Activity log — record ALL changes, not just position moves
    const activityEvents: { event: string; details?: string }[] = [];

    // Stage position change
    const beforeStageId: string | null = currentApp.current_stage_id ?? null;
    const beforeRejected: string | null = currentApp.rejected_at_stage_id ?? null;
    if (
      beforeStageId !== result.currentStageId ||
      beforeRejected !== result.rejectedAtStageId
    ) {
      const afterStage = pipeline.stages.find(
        (s) => s.id === result.currentStageId
      );
      if (afterStage?.type === "aggregator" && result.rejectedAtStageId) {
        const source = pipeline.stages.find(
          (s) => s.id === result.rejectedAtStageId
        );
        activityEvents.push({ event: `Marked rejected at ${source?.name ?? "?"}` });
      } else {
        activityEvents.push({ event: `Moved to ${afterStage?.name ?? "?"}` });
      }
    }

    // Stage substatus changes (within same stage)
    const beforeStatuses = currentApp.stage_statuses ?? {};
    for (const [stageId, newVal] of Object.entries(result.stageStatuses)) {
      const oldVal = beforeStatuses[stageId] ?? null;
      if (oldVal !== newVal && newVal !== null && newVal !== "Rejected") {
        const stage = pipeline.stages.find((s) => s.id === stageId);
        if (stage && stage.type === "normal") {
          activityEvents.push({
            event: `${stage.name} status changed`,
            details: `${oldVal ?? "Not Started"} → ${newVal}`,
          });
        }
      }
    }

    // Field changes (from patch_fields)
    if (Object.keys(result.fieldUpdates).length > 0) {
      const fieldLabels: Record<string, string> = {
        rejectionReason: "Rejection reason",
        rejectionComment: "Rejection comment",
        hrName: "HR contact name",
        communicationChannel: "Communication channel",
        contactDetails: "Contact details",
        salary: "Salary",
        conditions: "Conditions",
        notes: "Notes",
        lastContactDate: "Last contact date",
        companyName: "Company name",
        position: "Position",
        url: "Vacancy URL",
      };

      // Notes changed only through add_note → log each note, not the
      // first 80 chars of the whole notes field.
      const rawOps: any[] = Array.isArray(body.ops) ? body.ops : [body];
      const addedNotes = rawOps
        .filter((o) => o?.op === "add_note")
        .map((o) => String(o.text).trim());
      const notesOnlyFromAddNote =
        addedNotes.length > 0 &&
        !rawOps.some(
          (o) => o?.op === "patch_fields" && o.fields && "notes" in o.fields
        );
      if (notesOnlyFromAddNote) {
        for (const text of addedNotes) {
          activityEvents.push({
            event: "Note added",
            details: text.length > 80 ? text.substring(0, 80) + "..." : text,
          });
        }
      }

      for (const [key, newValue] of Object.entries(result.fieldUpdates)) {
        if (key === "notes" && notesOnlyFromAddNote) continue;
        const label = Object.hasOwn(fieldLabels, key) ? fieldLabels[key] : key;
        const oldValue = (currentApp as any)[
          key.replace(/([A-Z])/g, "_$1").toLowerCase()
        ];
        // Only log if actually changed
        if (oldValue !== newValue && newValue !== undefined) {
          activityEvents.push({
            event: `${label} updated`,
            details: newValue
              ? String(newValue).length > 80
                ? String(newValue).substring(0, 80) + "..."
                : String(newValue)
              : "Cleared",
          });
        }
      }
    }

    // Write all activity events
    if (activityEvents.length > 0) {
      const { error: actErr } = await supabase.from("activity_log").insert(
        activityEvents.map((e) => ({
          application_id: id,
          event: e.event,
          details: e.details ?? null,
        }))
      );
      if (actErr) console.error("Activity log insert error:", actErr.message);
    }

    const updated = dbToApplication(updatedApp);
    if (request.nextUrl.searchParams.get("view") === "compact") {
      return NextResponse.json({
        success: true,
        data: toCompactApplication(updated, pipeline),
      });
    }
    return NextResponse.json({ success: true, data: updated });
  } catch (error: any) {
    if (error instanceof ValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("Error updating application:", error);
    return NextResponse.json(
      { error: error?.message ?? "Failed to update application" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const auth = await getRequestUser(request);
    if (!auth) return unauthorized();

    const { id } = params;
    const { data, error } = await supabase
      .from("applications")
      .delete()
      .eq("id", id)
      .eq("user_id", auth.userId)
      .select("id");
    if (error) {
      if (error.code === "22P02") return notFound();
      throw error;
    }
    if (!data || data.length === 0) return notFound();

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting application:", error);
    return NextResponse.json(
      { error: "Failed to delete application" },
      { status: 500 }
    );
  }
}
