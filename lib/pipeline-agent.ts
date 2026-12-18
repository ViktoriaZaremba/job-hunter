/**
 * Agent-friendly layer over the pipeline model (pure, no DB access).
 *
 *   - resolveRequestOperations: accepts operations that name stages and
 *     substatuses by NAME (case-insensitive) as well as by id, plus an
 *     `add_note` convenience op, validates them with error messages that
 *     list the valid names, and returns plain `Operation`s for
 *     `applyOperations`.
 *   - validatePatchFields: whitelist + type checks for `patch_fields`.
 *   - toCompactApplication / compactPipeline / filterApplications: small
 *     JSON shapes for GET ?view=compact.
 */

import {
  Application,
  CommunicationChannel,
  Pipeline,
  RejectionReason,
  StageDef,
  StageStatuses,
} from "@/types";
import { Operation, ValidationError } from "@/lib/pipeline-resolver";
import { getBusinessDaysSinceContact } from "@/lib/pipeline-helpers";

/* ============================================================
 * Name lookups
 * ============================================================ */

const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

function sortedStages(pipeline: Pipeline): StageDef[] {
  return [...pipeline.stages].sort((a, b) => a.order - b.order);
}

export function stageNames(pipeline: Pipeline): string[] {
  return sortedStages(pipeline).map((s) => s.name);
}

/** Exact name first, then case/whitespace-insensitive. */
export function findStageByNameLoose(
  pipeline: Pipeline,
  name: string
): StageDef | undefined {
  return (
    pipeline.stages.find((s) => s.name === name) ??
    pipeline.stages.find((s) => norm(s.name) === norm(name))
  );
}

function requireStageByName(pipeline: Pipeline, name: unknown, field: string): StageDef {
  if (typeof name !== "string" || !name.trim()) {
    throw new ValidationError(
      `${field} must be a stage name. Valid stages: ${stageNames(pipeline).join(", ")}`
    );
  }
  const stage = findStageByNameLoose(pipeline, name);
  if (!stage) {
    throw new ValidationError(
      `Unknown stage "${name}". Valid stages: ${stageNames(pipeline).join(", ")}`
    );
  }
  return stage;
}

function requireStageById(pipeline: Pipeline, id: unknown, field: string): StageDef {
  const stage =
    typeof id === "string" ? pipeline.stages.find((s) => s.id === id) : undefined;
  if (!stage) {
    throw new ValidationError(
      `${field} "${String(id)}" is not a stage in your pipeline. ` +
        `You can pass stage names instead. Valid stages: ${stageNames(pipeline).join(", ")}`
    );
  }
  return stage;
}

/** Valid substatus values for a normal stage, as shown in error messages. */
export function validSubstatusValues(stage: StageDef): string[] {
  return [...stage.substatuses.map((s) => s.name), "Rejected"];
}

function substatusHint(stage: StageDef): string {
  return `Valid for "${stage.name}": ${validSubstatusValues(stage).join(", ")}, or null to clear`;
}

/**
 * Map a requested substatus to the exact stored name.
 * null / "" / "Not Started" (when the stage has no such row) → null.
 */
export function canonicalSubstatus(
  stage: StageDef,
  value: unknown
): string | null {
  if (stage.type !== "normal") {
    throw new ValidationError(
      `Stage "${stage.name}" is an aggregator and has no substatus. To reject, ` +
        `set substatus "Rejected" on the stage where the rejection happened ` +
        `(op set_stage_status) or use op move_to_aggregator with sourceStage.`
    );
  }
  if (value === null || value === "") return null;
  if (typeof value !== "string") {
    throw new ValidationError(`substatus must be a string or null. ${substatusHint(stage)}`);
  }
  const exact = stage.substatuses.find((s) => s.name === value);
  if (exact) return exact.name;
  const loose = stage.substatuses.find((s) => norm(s.name) === norm(value));
  if (loose) return loose.name;
  if (norm(value) === "rejected") return "Rejected";
  if (norm(value) === "not started") return null;
  if (stage.substatuses.length === 0) {
    throw new ValidationError(
      `Stage "${stage.name}" has no substatuses; only null or "Rejected" is allowed`
    );
  }
  throw new ValidationError(`Substatus "${value}" is not valid. ${substatusHint(stage)}`);
}

/* ============================================================
 * patch_fields validation
 * ============================================================ */

export const REJECTION_REASONS: RejectionReason[] = [
  "Found another candidate earlier",
  "Decided to move with another candidate",
  "Country location",
  "Requirement mismatch",
  "Job no longer open",
  "No explanation provided",
  "Withdrawn by candidate",
  "Other",
];

export const COMMUNICATION_CHANNELS: CommunicationChannel[] = [
  "Email",
  "Telegram",
  "LinkedIn",
  "WhatsApp",
  "Other",
];

type FieldKind = "required-string" | "string" | "date" | "datetime" | "enum";
const PATCHABLE_FIELDS: Record<string, { kind: FieldKind; values?: readonly string[] }> = {
  companyName: { kind: "required-string" },
  position: { kind: "required-string" },
  url: { kind: "string" },
  rejectionReason: { kind: "enum", values: REJECTION_REASONS },
  rejectionComment: { kind: "string" },
  hrName: { kind: "string" },
  communicationChannel: { kind: "enum", values: COMMUNICATION_CHANNELS },
  contactDetails: { kind: "string" },
  salary: { kind: "string" },
  conditions: { kind: "string" },
  notes: { kind: "string" },
  lastContactDate: { kind: "date" },
  followupDismissedAt: { kind: "datetime" },
};

export const PATCHABLE_FIELD_NAMES = Object.keys(PATCHABLE_FIELDS);

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date in YYYY-MM-DD form (rejects 2026-02-30). */
export function isValidIsoDate(value: string): boolean {
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return (
    dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
  );
}

/**
 * Only whitelisted fields may be patched. Without this, patch_fields could
 * set userId (hand the application to another user) or stageStatuses /
 * currentStageId (bypass pipeline validation) through applicationToDb.
 *   - companyName / position must be non-blank strings;
 *   - date and date-time fields map "" to null (the UI sends "" when a
 *     date input is cleared) and must be real dates;
 *   - other fields accept a string, "" or null.
 */
export function validatePatchFields(fields: unknown): Record<string, any> {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    throw new ValidationError("patch_fields needs a fields object");
  }
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(fields as Record<string, unknown>)) {
    // Object.hasOwn: "constructor", "__proto__" etc. are not fields.
    const spec = Object.hasOwn(PATCHABLE_FIELDS, key) ? PATCHABLE_FIELDS[key] : undefined;
    if (!spec) {
      throw new ValidationError(
        `Unknown field "${key}". Valid fields: ${PATCHABLE_FIELD_NAMES.join(", ")}`
      );
    }
    if (value === undefined) continue;

    if (spec.kind === "required-string") {
      if (typeof value !== "string" || !value.trim()) {
        throw new ValidationError(`${key} must be a non-empty string`);
      }
      out[key] = value;
      continue;
    }

    if (spec.kind === "date" || spec.kind === "datetime") {
      if (value === null || value === "") {
        out[key] = null;
        continue;
      }
      if (typeof value !== "string") {
        throw new ValidationError(`${key} must be a string or null`);
      }
      if (spec.kind === "date" && !isValidIsoDate(value)) {
        throw new ValidationError(`${key} must be a real date in YYYY-MM-DD format`);
      }
      if (
        spec.kind === "datetime" &&
        (Number.isNaN(Date.parse(value)) || !isValidIsoDate(value.slice(0, 10)))
      ) {
        throw new ValidationError(`${key} must be an ISO date-time string`);
      }
      out[key] = value;
      continue;
    }

    if (value === null || value === "") {
      out[key] = value;
      continue;
    }
    if (typeof value !== "string") {
      throw new ValidationError(`${key} must be a string or null`);
    }
    if (spec.kind === "enum" && !spec.values!.includes(value)) {
      throw new ValidationError(
        `Invalid ${key} "${value}". Valid values: ${spec.values!.join(", ")}`
      );
    }
    out[key] = value;
  }
  return out;
}

/**
 * POST /api/applications body checks that need no pipeline:
 * companyName / position required, url / notes strings, and substatus
 * only together with stage. Stage/substatus names and `fields` are
 * validated afterwards against the pipeline.
 */
export function validateCreateApplicationBody(body: any): void {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ValidationError("JSON body required");
  }
  if (
    typeof body.companyName !== "string" ||
    !body.companyName.trim() ||
    typeof body.position !== "string" ||
    !body.position.trim()
  ) {
    throw new ValidationError("companyName and position are required");
  }
  for (const key of ["url", "notes"]) {
    if (body[key] != null && typeof body[key] !== "string") {
      throw new ValidationError(`${key} must be a string or null`);
    }
  }
  if (body.substatus !== undefined && body.stage === undefined) {
    throw new ValidationError("substatus needs stage (the stage name it belongs to)");
  }
}

/* ============================================================
 * Operation resolution
 * ============================================================ */

export const VALID_OPS = [
  "set_stage_status",
  "move_to_aggregator",
  "set_stage_statuses",
  "patch_fields",
  "add_note",
] as const;

export const NOTE_MAX_LENGTH = 5000;

export interface ResolveContext {
  /** Current value of applications.notes (for add_note). */
  currentNotes: string | null | undefined;
  /** YYYY-MM-DD used to date-stamp notes. */
  today: string;
}

/** Append a dated note to existing notes, separated by a blank line. */
export function appendNote(existing: string | null | undefined, text: string, today: string): string {
  const entry = `[${today}] ${text.trim()}`;
  const base = (existing ?? "").replace(/\s+$/, "");
  return base ? `${base}\n\n${entry}` : entry;
}

/**
 * Turn the request body into validated `Operation`s.
 * Body: { op, ... } or { ops: [ { op, ... }, ... ] }.
 */
export function resolveRequestOperations(
  body: any,
  pipeline: Pipeline,
  ctx: ResolveContext
): Operation[] {
  if (!body || typeof body !== "object") {
    throw new ValidationError("Send { op, ... } or { ops: [...] }");
  }
  const rawOps: unknown[] = Array.isArray(body.ops) ? body.ops : body.op ? [body] : [];
  if (rawOps.length === 0) {
    throw new ValidationError(
      `Operation required: send { op, ... } or { ops: [...] }. Valid ops: ${VALID_OPS.join(", ")}`
    );
  }

  let notes = ctx.currentNotes ?? null;
  const out: Operation[] = [];

  rawOps.forEach((raw: any, i) => {
    const where = rawOps.length > 1 ? ` (ops[${i}])` : "";
    try {
      if (!raw || typeof raw !== "object") {
        throw new ValidationError(`Each op must be an object`);
      }
      switch (raw.op) {
        case "set_stage_status": {
          const stage =
            raw.stageId !== undefined
              ? requireStageById(pipeline, raw.stageId, "stageId")
              : requireStageByName(pipeline, raw.stage, "stage");
          if (!("substatus" in raw)) {
            throw new ValidationError(
              `substatus is required (use null to clear). ${
                stage.type === "normal" ? substatusHint(stage) : ""
              }`.trim()
            );
          }
          out.push({
            op: "set_stage_status",
            stageId: stage.id,
            substatus: canonicalSubstatus(stage, raw.substatus),
          });
          break;
        }

        case "move_to_aggregator": {
          const agg =
            raw.aggregatorStageId !== undefined
              ? requireStageById(pipeline, raw.aggregatorStageId, "aggregatorStageId")
              : raw.aggregatorStage !== undefined
                ? requireStageByName(pipeline, raw.aggregatorStage, "aggregatorStage")
                : pipeline.stages.find(
                    (s) => s.type === "aggregator" && s.aggregatorOf === "rejection"
                  );
          if (!agg || agg.type !== "aggregator") {
            throw new ValidationError(
              `aggregatorStage must be an aggregator stage. Aggregators: ${
                pipeline.stages.filter((s) => s.type === "aggregator").map((s) => s.name).join(", ") || "none"
              }`
            );
          }
          const source =
            raw.sourceStageId !== undefined
              ? requireStageById(pipeline, raw.sourceStageId, "sourceStageId")
              : requireStageByName(pipeline, raw.sourceStage, "sourceStage");
          if (source.type !== "normal") {
            throw new ValidationError(`sourceStage "${source.name}" must be a normal stage`);
          }
          out.push({
            op: "move_to_aggregator",
            aggregatorStageId: agg.id,
            sourceStageId: source.id,
          });
          break;
        }

        case "set_stage_statuses": {
          const input = raw.stageStatuses;
          if (!input || typeof input !== "object" || Array.isArray(input)) {
            throw new ValidationError(
              "set_stage_statuses needs a stageStatuses object keyed by stage name or id"
            );
          }
          const mapped: StageStatuses = {};
          for (const [key, value] of Object.entries(input)) {
            const stage =
              pipeline.stages.find((s) => s.id === key) ??
              requireStageByName(pipeline, key, "stageStatuses key");
            if (stage.type !== "normal") continue; // aggregators hold no substatus
            mapped[stage.id] = canonicalSubstatus(stage, value);
          }
          out.push({ op: "set_stage_statuses", stageStatuses: mapped });
          break;
        }

        case "patch_fields": {
          const fields = validatePatchFields(raw.fields);
          if ("notes" in fields) notes = fields.notes;
          out.push({ op: "patch_fields", fields });
          break;
        }

        case "add_note": {
          if (typeof raw.text !== "string" || !raw.text.trim()) {
            throw new ValidationError("add_note needs a non-empty text");
          }
          if (raw.text.length > NOTE_MAX_LENGTH) {
            throw new ValidationError(`add_note text must be at most ${NOTE_MAX_LENGTH} characters`);
          }
          notes = appendNote(notes, raw.text, ctx.today);
          out.push({ op: "patch_fields", fields: { notes } });
          break;
        }

        default:
          throw new ValidationError(
            `Unknown op "${String(raw.op)}". Valid ops: ${VALID_OPS.join(", ")}`
          );
      }
    } catch (e) {
      if (e instanceof ValidationError && where) {
        throw new ValidationError(e.message + where);
      }
      throw e;
    }
  });

  return out;
}

/* ============================================================
 * Compact views
 * ============================================================ */

export interface CompactApplication {
  id: string;
  company: string;
  position: string;
  stage: string | null;
  substatus?: string;
  rejectedAt?: string;
  lastContact?: string;
  daysSinceContact?: number;
}

export function toCompactApplication(app: Application, pipeline: Pipeline): CompactApplication {
  const stage = pipeline.stages.find((s) => s.id === app.currentStageId);
  const out: CompactApplication = {
    id: app.id,
    company: app.companyName,
    position: app.position,
    stage: stage?.name ?? null,
  };
  if (stage?.type === "normal") {
    const sub = app.stageStatuses?.[stage.id];
    if (sub) out.substatus = sub;
  }
  if (stage?.type === "aggregator" && app.rejectedAtStageId) {
    const src = pipeline.stages.find((s) => s.id === app.rejectedAtStageId);
    if (src) out.rejectedAt = src.name;
  }
  if (app.lastContactDate) {
    out.lastContact = app.lastContactDate;
    out.daysSinceContact =
      app.businessDaysSinceContact ?? getBusinessDaysSinceContact(app.lastContactDate);
  }
  return out;
}

/** Stage and substatus names only — enough for an agent to build ops. */
export function compactPipeline(pipeline: Pipeline) {
  return {
    stages: sortedStages(pipeline).map((s) =>
      s.type === "aggregator"
        ? { name: s.name, aggregator: true }
        : {
            name: s.name,
            substatuses: s.substatuses.map((ss) => ss.name),
            ...(s.substatuses.some((ss) => ss.closesProcess)
              ? { closing: s.substatuses.filter((ss) => ss.closesProcess).map((ss) => ss.name) }
              : {}),
          }
    ),
  };
}

/** Open = not rejected and not in a substatus that closes the process. */
export function isOpenApplication(app: Application, pipeline: Pipeline): boolean {
  const stage = pipeline.stages.find((s) => s.id === app.currentStageId);
  if (!stage) return true;
  if (stage.type === "aggregator") return false;
  const sub = app.stageStatuses?.[stage.id];
  if (!sub) return true;
  return !stage.substatuses.some((ss) => ss.name === sub && ss.closesProcess);
}

export interface ApplicationFilters {
  q?: string | null;
  stage?: string | null;
  open?: string | null;
}

export function filterApplications(
  apps: Application[],
  pipeline: Pipeline,
  filters: ApplicationFilters
): Application[] {
  let result = apps;

  if (filters.q && filters.q.trim()) {
    const q = norm(filters.q);
    result = result.filter(
      (a) =>
        norm(a.companyName ?? "").includes(q) || norm(a.position ?? "").includes(q)
    );
  }

  if (filters.stage && filters.stage.trim()) {
    const stage = requireStageByName(pipeline, filters.stage, "stage");
    result = result.filter((a) => a.currentStageId === stage.id);
  }

  if (filters.open != null && filters.open !== "") {
    const v = filters.open.toLowerCase();
    if (v !== "true" && v !== "false") {
      throw new ValidationError('open must be "true" or "false"');
    }
    const wantOpen = v === "true";
    result = result.filter((a) => isOpenApplication(a, pipeline) === wantOpen);
  }

  return result;
}
