/**
 * Unit tests (no DB) for API tokens and the agent-friendly pipeline layer.
 * Run: npx tsx scripts/test-api-agent.ts
 */

import { createHash } from "crypto";
import {
  generateApiToken,
  hashApiToken,
  isWellFormedApiToken,
  parseAuthorizationHeader,
  shouldTouchLastUsed,
  tokenDisplayPrefix,
  validateTokenName,
} from "../lib/api-tokens";
import {
  appendNote,
  compactPipeline,
  filterApplications,
  isOpenApplication,
  isValidIsoDate,
  resolveRequestOperations,
  toCompactApplication,
  validateCreateApplicationBody,
  validatePatchFields,
} from "../lib/pipeline-agent";
import { retryDelayMs, runWithOptimisticRetry } from "../lib/optimistic-retry";
import type { ResolveContext } from "../lib/pipeline-agent";
import { applyOperations, ValidationError } from "../lib/pipeline-resolver";
import type { Application, Pipeline, StageType } from "../types";

let pass = 0;
let fail = 0;
function eq(actual: unknown, expected: unknown, label: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { pass++; console.log(`  ✓ ${label}`); }
  else { fail++; console.log(`  ✗ ${label}\n    expected: ${e}\n    actual:   ${a}`); }
}
function ok(cond: boolean, label: string) { eq(cond, true, label); }
function throws(fn: () => unknown, re: RegExp, label: string) {
  try {
    fn();
    fail++; console.log(`  ✗ ${label} (did not throw)`);
  } catch (e: any) {
    if (e instanceof ValidationError && re.test(e.message)) { pass++; console.log(`  ✓ ${label}`); }
    else { fail++; console.log(`  ✗ ${label}\n    got: ${e?.name}: ${e?.message}`); }
  }
}

/* ---------------- tokens ---------------- */
console.log("\n=== tokens ===");
const t1 = generateApiToken();
const t2 = generateApiToken();
ok(/^jt_[A-Za-z0-9_-]{43}$/.test(t1.token), "format jt_ + 43 base64url chars");
ok(t1.token !== t2.token, "tokens are random");
eq(t1.hash, createHash("sha256").update(t1.token).digest("hex"), "hash = sha256 hex of full token");
ok(/^[0-9a-f]{64}$/.test(t1.hash), "hash is 64 hex chars");
eq(hashApiToken(t1.token), t1.hash, "hash is deterministic");
eq(t1.prefix, t1.token.slice(0, 11), "prefix = jt_ + 8 chars");
eq(tokenDisplayPrefix("jt_abcdefghXYZ"), "jt_abcdefgh", "tokenDisplayPrefix");
ok(!t1.hash.includes(t1.token.slice(3)), "hash does not contain the secret");
ok(isWellFormedApiToken(t1.token), "well-formed");
ok(!isWellFormedApiToken(t1.token + "x"), "too long rejected");
ok(!isWellFormedApiToken("jt_short"), "too short rejected");
ok(!isWellFormedApiToken("xx_" + t1.token.slice(3)), "wrong prefix rejected");
ok(!isWellFormedApiToken(t1.token.slice(0, 20) + "+" + t1.token.slice(21)), "non-base64url char rejected");

eq(parseAuthorizationHeader(null), { kind: "none" }, "no header → none");
eq(parseAuthorizationHeader(`Bearer ${t1.token}`), { kind: "bearer", token: t1.token }, "Bearer token");
eq(parseAuthorizationHeader(`bearer   ${t1.token}  `), { kind: "bearer", token: t1.token }, "case/space-insensitive");
eq(parseAuthorizationHeader("Bearer "), { kind: "bearer", token: "" }, "empty Bearer → bearer '' (no fallback)");
eq(parseAuthorizationHeader("Bearer a b"), { kind: "bearer", token: "" }, "malformed Bearer → bearer ''");
eq(parseAuthorizationHeader("Basic abc"), { kind: "none" }, "Basic → none");

eq(validateTokenName("  Claude  "), { ok: true, name: "Claude" }, "name trimmed");
eq(validateTokenName("").ok, false, "empty name rejected");
eq(validateTokenName(42).ok, false, "non-string name rejected");
eq(validateTokenName("x".repeat(101)).ok, false, "long name rejected");

const now = Date.parse("2026-12-18T12:00:00Z");
ok(shouldTouchLastUsed(null, now), "touch when never used");
ok(!shouldTouchLastUsed("2026-12-18T11:59:30Z", now), "no touch within 60s");
ok(shouldTouchLastUsed("2026-12-18T11:58:59Z", now), "touch after 60s");

/* ---------------- pipeline fixture (seeded default after 019) ---------------- */
const stage = (id: string, name: string, order: number, type: StageType = "normal", subs: string[] = ["Scheduled / Sent", "Waiting", "Passed"], closing: string[] = []) => ({
  id, name, order, type,
  aggregatorOf: type === "aggregator" ? ("rejection" as const) : undefined,
  substatuses: subs.map((n, i) => ({ id: `${id}-${i}`, name: n, order: i, closesProcess: closing.includes(n) })),
});
const pipeline: Pipeline = {
  id: "p", userId: "u",
  stages: [
    stage("todo", "To-do", 0, "normal", []),
    stage("resume", "Resume", 1),
    stage("hrc", "HR Communication", 2, "normal", ["In Progress", "Waiting", "Passed"]),
    stage("hr", "HR Interview", 3),
    stage("tech", "Technical Interview", 4),
    stage("final", "Final Interview", 5),
    stage("rej", "Rejected", 6, "aggregator", []),
    stage("offer", "Offer", 7, "normal", ["Pending", "Accepted", "Declined"], ["Accepted", "Declined"]),
  ],
};
const ctx: ResolveContext = { currentNotes: null, today: "2026-12-18" };
const R = (body: any, c = ctx) => resolveRequestOperations(body, pipeline, c);

/* ---------------- stage names ---------------- */
console.log("\n=== resolveRequestOperations: names ===");
eq(R({ op: "set_stage_status", stage: "HR Communication", substatus: "Waiting" }),
   [{ op: "set_stage_status", stageId: "hrc", substatus: "Waiting" }], "stage + substatus by name");
eq(R({ op: "set_stage_status", stage: "  hr   communication ", substatus: "waiting" }),
   [{ op: "set_stage_status", stageId: "hrc", substatus: "Waiting" }], "case/whitespace-insensitive");
eq(R({ op: "set_stage_status", stageId: "hr", substatus: "Passed" }),
   [{ op: "set_stage_status", stageId: "hr", substatus: "Passed" }], "id form still works (UI)");
eq(R({ op: "set_stage_status", stage: "Resume", substatus: null }),
   [{ op: "set_stage_status", stageId: "resume", substatus: null }], "null clears");
eq(R({ op: "set_stage_status", stage: "Resume", substatus: "Not Started" }),
   [{ op: "set_stage_status", stageId: "resume", substatus: null }], '"Not Started" → null');
eq(R({ op: "set_stage_status", stage: "Resume", substatus: "rejected" }),
   [{ op: "set_stage_status", stageId: "resume", substatus: "Rejected" }], '"rejected" → Rejected');
eq(R({ op: "set_stage_status", stage: "To-do", substatus: null }),
   [{ op: "set_stage_status", stageId: "todo", substatus: null }], "To-do null");

throws(() => R({ op: "set_stage_status", stage: "HR Screen", substatus: "Waiting" }),
  /Unknown stage "HR Screen"\. Valid stages: To-do, Resume, HR Communication, HR Interview, Technical Interview, Final Interview, Rejected, Offer/,
  "unknown stage lists valid stages");
throws(() => R({ op: "set_stage_status", stage: "Resume", substatus: "Done" }),
  /Substatus "Done" is not valid\. Valid for "Resume": Scheduled \/ Sent, Waiting, Passed, Rejected, or null to clear/,
  "bad substatus lists valid substatuses");
throws(() => R({ op: "set_stage_status", stage: "To-do", substatus: "Waiting" }),
  /no substatuses/, "To-do accepts only null/Rejected");
throws(() => R({ op: "set_stage_status", stage: "Rejected", substatus: "Rejected" }),
  /aggregator/, "aggregator stage explains how to reject");
throws(() => R({ op: "set_stage_status", stage: "Resume" }),
  /substatus is required/, "missing substatus");
throws(() => R({ op: "set_stage_status", stageId: "nope", substatus: null }),
  /stageId "nope" is not a stage.*Valid stages/, "unknown stageId");
throws(() => R({ op: "frobnicate" }), /Unknown op "frobnicate"\. Valid ops: /, "unknown op lists valid ops");
throws(() => R({}), /Operation required/, "empty body");
throws(() => R({ ops: [{ op: "add_note", text: "ok" }, { op: "set_stage_status", stage: "X", substatus: null }] }),
  /\(ops\[1\]\)$/, "error names the failing op index");

console.log("\n=== move_to_aggregator / set_stage_statuses ===");
eq(R({ op: "move_to_aggregator", sourceStage: "HR Interview" }),
   [{ op: "move_to_aggregator", aggregatorStageId: "rej", sourceStageId: "hr" }], "defaults to rejection aggregator");
eq(R({ op: "move_to_aggregator", aggregatorStage: "rejected", sourceStage: "resume" }),
   [{ op: "move_to_aggregator", aggregatorStageId: "rej", sourceStageId: "resume" }], "aggregator by name");
eq(R({ op: "move_to_aggregator", aggregatorStageId: "rej", sourceStageId: "tech" }),
   [{ op: "move_to_aggregator", aggregatorStageId: "rej", sourceStageId: "tech" }], "id form still works (UI)");
throws(() => R({ op: "move_to_aggregator", aggregatorStage: "Offer", sourceStage: "Resume" }),
  /must be an aggregator/, "non-aggregator target");
throws(() => R({ op: "move_to_aggregator", sourceStage: "Rejected" }), /must be a normal stage/, "aggregator as source");
eq(R({ op: "set_stage_statuses", stageStatuses: { Resume: "Passed", "hrc": "in progress", rej: null } }),
   [{ op: "set_stage_statuses", stageStatuses: { resume: "Passed", hrc: "In Progress" } }], "mixed name/id keys, aggregator skipped");

console.log("\n=== patch_fields / add_note ===");
eq(validatePatchFields({ hrName: "Anna", lastContactDate: "2026-12-17", rejectionReason: null, url: "" }),
   { hrName: "Anna", lastContactDate: "2026-12-17", rejectionReason: null, url: "" }, "valid fields pass");
throws(() => validatePatchFields({ userId: "other-user" }), /Unknown field "userId"\. Valid fields: companyName/, "userId cannot be patched");
throws(() => validatePatchFields({ stageStatuses: {} }), /Unknown field "stageStatuses"/, "stageStatuses cannot be patched");
throws(() => validatePatchFields({ currentStageId: "x" }), /Unknown field "currentStageId"/, "currentStageId cannot be patched");
throws(() => validatePatchFields({ rejectionReason: "Ghosted" }), /Valid values: Found another candidate earlier/, "rejectionReason enum");
throws(() => validatePatchFields({ communicationChannel: "Phone" }), /Valid values: Email, Telegram/, "channel enum");
throws(() => validatePatchFields({ lastContactDate: "18.12.2026" }), /YYYY-MM-DD/, "date format");
throws(() => validatePatchFields({ salary: 5000 }), /must be a string or null/, "type check");
throws(() => validatePatchFields({ companyName: null }), /must be a non-empty string/, "companyName not null");

eq(appendNote(null, "First", "2026-12-18"), "[2026-12-18] First", "note on empty");
eq(appendNote("Old\n\n", " Second ", "2026-12-18"), "Old\n\n[2026-12-18] Second", "note appended");
eq(R({ op: "add_note", text: "Recruiter replied" }, { currentNotes: "Old", today: "2026-12-18" }),
   [{ op: "patch_fields", fields: { notes: "Old\n\n[2026-12-18] Recruiter replied" } }], "add_note → patch_fields notes");
eq(R({ ops: [{ op: "add_note", text: "a" }, { op: "add_note", text: "b" }] }, { currentNotes: "", today: "2026-12-18" }).at(-1),
   { op: "patch_fields", fields: { notes: "[2026-12-18] a\n\n[2026-12-18] b" } }, "two add_notes accumulate");
throws(() => R({ op: "add_note", text: "  " }), /non-empty text/, "empty note");

/* ---------------- end-to-end with applyOperations ---------------- */
console.log("\n=== named ops through applyOperations ===");
const r1 = applyOperations({ stageStatuses: { resume: "Passed" } },
  R({ op: "set_stage_status", stage: "HR Communication", substatus: "Waiting" }), pipeline);
eq([r1.currentStageId, r1.rejectedAtStageId, r1.stageStatuses.hrc], ["hrc", null, "Waiting"], "move to HR Communication / Waiting");
const r2 = applyOperations({ stageStatuses: { resume: "Passed", hrc: "Passed", hr: "Waiting" } },
  R({ op: "set_stage_status", stage: "HR Interview", substatus: "Rejected" }), pipeline);
eq([r2.currentStageId, r2.rejectedAtStageId], ["rej", "hr"], "reject at HR Interview");

/* ---------------- compact views & filters ---------------- */
console.log("\n=== compact / filters ===");
const app = (id: string, company: string, position: string, ss: Record<string, string | null>, extra: Partial<Application> = {}): Application => {
  const r = applyOperations({ stageStatuses: ss }, [], pipeline);
  return { id, userId: "u", companyName: company, position, stageStatuses: ss, currentStageId: r.currentStageId, rejectedAtStageId: r.rejectedAtStageId, createdAt: "", updatedAt: "", ...extra };
};
const apps = [
  app("a1", "Acme Corp", "QA Engineer", {}),
  app("a2", "Globex", "Senior QA", { resume: "Passed", hrc: "Waiting" }, { lastContactDate: "2026-12-14", businessDaysSinceContact: 5 }),
  app("a3", "Initech", "SDET", { resume: "Rejected" }),
  app("a4", "Umbrella", "QA Lead", { resume: "Passed", hrc: "Passed", hr: "Passed", tech: "Passed", final: "Passed", offer: "Accepted" }),
];
eq(toCompactApplication(apps[1], pipeline),
   { id: "a2", company: "Globex", position: "Senior QA", stage: "HR Communication", substatus: "Waiting", lastContact: "2026-12-14", daysSinceContact: 5 },
   "compact app in a stage");
eq(toCompactApplication(apps[2], pipeline),
   { id: "a3", company: "Initech", position: "SDET", stage: "Rejected", rejectedAt: "Resume" }, "compact rejected app");
eq(toCompactApplication(apps[0], pipeline), { id: "a1", company: "Acme Corp", position: "QA Engineer", stage: "To-do" }, "compact To-do app");
eq(filterApplications(apps, pipeline, { q: "glob" }).map((a) => a.id), ["a2"], "q matches company, case-insensitive");
eq(filterApplications(apps, pipeline, { q: "qa" }).map((a) => a.id), ["a1", "a2", "a4"], "q matches position");
eq(filterApplications(apps, pipeline, { stage: "rejected" }).map((a) => a.id), ["a3"], "stage filter by name");
eq(filterApplications(apps, pipeline, { open: "true" }).map((a) => a.id), ["a1", "a2"], "open=true excludes rejected + closed offer");
eq(filterApplications(apps, pipeline, { open: "false" }).map((a) => a.id), ["a3", "a4"], "open=false");
throws(() => filterApplications(apps, pipeline, { stage: "Screening" }), /Valid stages:/, "bad stage filter lists names");
throws(() => filterApplications(apps, pipeline, { open: "yes" }), /open must be/, "bad open value");
ok(isOpenApplication(apps[0], pipeline), "To-do is open");
eq(compactPipeline(pipeline).stages[0], { name: "To-do", substatuses: [] }, "compact pipeline To-do");
eq(compactPipeline(pipeline).stages[6], { name: "Rejected", aggregator: true }, "compact pipeline aggregator");
eq(compactPipeline(pipeline).stages[7], { name: "Offer", substatuses: ["Pending", "Accepted", "Declined"], closing: ["Accepted", "Declined"] }, "compact pipeline closing substatuses");

/* ---------------- QA regressions ---------------- */
console.log("\n=== QA regressions: patch_fields ===");
// 3a: prototype keys are not fields
throws(() => validatePatchFields({ constructor: "x" }), /Unknown field "constructor"/, "constructor is not a field");
throws(() => validatePatchFields(JSON.parse('{"__proto__":"x"}')), /Unknown field "__proto__"/, "__proto__ is not a field");
throws(() => validatePatchFields({ toString: "x" }), /Unknown field "toString"/, "toString is not a field");
throws(() => validatePatchFields({ hasOwnProperty: "x" }), /Unknown field "hasOwnProperty"/, "hasOwnProperty is not a field");
// 3b: dates
throws(() => validatePatchFields({ lastContactDate: "2026-02-30" }), /real date/, "2026-02-30 rejected");
throws(() => validatePatchFields({ lastContactDate: "2026-13-01" }), /real date/, "month 13 rejected");
throws(() => validatePatchFields({ lastContactDate: "2026-02-29" }), /real date/, "2026-02-29 (not leap) rejected");
eq(validatePatchFields({ lastContactDate: "2028-02-29" }), { lastContactDate: "2028-02-29" }, "2028-02-29 (leap) accepted");
eq(validatePatchFields({ lastContactDate: "" }), { lastContactDate: null }, 'lastContactDate "" → null (UI clears date)');
eq(validatePatchFields({ lastContactDate: null }), { lastContactDate: null }, "lastContactDate null stays null");
eq(validatePatchFields({ followupDismissedAt: "" }), { followupDismissedAt: null }, 'followupDismissedAt "" → null');
eq(validatePatchFields({ followupDismissedAt: "2026-12-18T10:00:00.000Z" }), { followupDismissedAt: "2026-12-18T10:00:00.000Z" }, "ISO date-time accepted (UI dismiss)");
throws(() => validatePatchFields({ followupDismissedAt: "2026-02-30T10:00:00Z" }), /ISO date-time/, "impossible date-time rejected");
ok(isValidIsoDate("2026-12-18") && !isValidIsoDate("2026-12-32") && !isValidIsoDate("26-12-18"), "isValidIsoDate");
// 3c: companyName / position not blank
throws(() => validatePatchFields({ companyName: "" }), /companyName must be a non-empty string/, 'companyName "" rejected');
throws(() => validatePatchFields({ position: "   " }), /position must be a non-empty string/, "blank position rejected");
throws(() => validatePatchFields({ position: 42 }), /position must be a non-empty string/, "numeric position rejected");
eq(validatePatchFields({ companyName: "Acme", position: "QA" }), { companyName: "Acme", position: "QA" }, "non-blank names accepted");
throws(() => R({ op: "patch_fields", fields: { companyName: " " } }), /non-empty string/, "blank companyName via PATCH op rejected");

console.log("\n=== QA regressions: POST body ===");
const okBody = { companyName: "Acme", position: "QA" };
validateCreateApplicationBody(okBody); ok(true, "minimal body accepted");
validateCreateApplicationBody({ ...okBody, url: null, notes: "n", stage: "Resume", substatus: "Waiting" }); ok(true, "full body accepted");
throws(() => validateCreateApplicationBody({ ...okBody, url: 123 }), /url must be a string or null/, "non-string url rejected");
throws(() => validateCreateApplicationBody({ ...okBody, notes: { a: 1 } }), /notes must be a string or null/, "non-string notes rejected");
throws(() => validateCreateApplicationBody({ ...okBody, substatus: "Waiting" }), /substatus needs stage/, "substatus without stage rejected");
throws(() => validateCreateApplicationBody({ companyName: " ", position: "QA" }), /companyName and position are required/, "blank companyName rejected");
throws(() => validateCreateApplicationBody({ companyName: "Acme" }), /companyName and position are required/, "missing position rejected");
throws(() => validateCreateApplicationBody([]), /JSON body required/, "array body rejected");

async function retryTests() {
  console.log("\n=== optimistic retry ===");
  eq([retryDelayMs(1, () => 0), retryDelayMs(1, () => 0.999)], [15, 30], "attempt 1 delay 15–30 ms");
  eq([retryDelayMs(4, () => 0), retryDelayMs(4, () => 1)], [120, 240], "attempt 4 delay 120–240 ms");

  const slept: number[] = [];
  const sleep = async (ms: number) => { slept.push(ms); };
  // conflict, conflict, success
  let calls = 0;
  const r1 = await runWithOptimisticRetry(async () => (++calls < 3 ? { ok: false } : { ok: true, value: "saved" }), { sleep, random: () => 0 });
  eq(r1, { ok: true, value: "saved", attempts: 3 }, "succeeds on 3rd attempt");
  eq(slept, [15, 30], "sleeps only between attempts, growing");

  // always conflicting → gives up after 5, no sleep after the last
  slept.length = 0; calls = 0;
  const r2 = await runWithOptimisticRetry(async () => { calls++; return { ok: false }; }, { sleep, random: () => 0 });
  eq([r2, calls, slept.length], [{ ok: false, attempts: 5 }, 5, 4], "gives up after 5 attempts (→ 409)");

  // first try succeeds → no sleep
  slept.length = 0;
  const r3 = await runWithOptimisticRetry(async () => ({ ok: true, value: 1 }), { sleep });
  eq([r3.attempts, slept.length], [1, 0], "no retry when the first write wins");

  // errors (e.g. ValidationError) propagate immediately, no retry
  calls = 0;
  try {
    await runWithOptimisticRetry(async () => { calls++; throw new ValidationError("bad"); }, { sleep });
    fail++; console.log("  ✗ error propagates (did not throw)");
  } catch (e) {
    eq([e instanceof ValidationError, calls], [true, 1], "errors propagate without retry");
  }

  // Simulated race: 5 concurrent add_notes against an in-memory row with a
  // version check, like the route's WHERE updated_at = <read value>.
  const row = { notes: "" as string | null, version: 0 };
  const addNote = (text: string) =>
    runWithOptimisticRetry(async () => {
      const read = { ...row };
      await new Promise((r) => setTimeout(r, Math.random() * 3)); // interleave
      const ops = resolveRequestOperations({ op: "add_note", text }, pipeline, { currentNotes: read.notes, today: "2026-12-18" });
      const next = applyOperations({ stageStatuses: {} }, ops, pipeline).fieldUpdates.notes;
      if (row.version !== read.version) return { ok: false };
      row.notes = next; row.version++;
      return { ok: true, value: true };
    }, { maxAttempts: 50, sleep: (ms) => new Promise((r) => setTimeout(r, ms / 10)) });
  const results = await Promise.all(["n1", "n2", "n3", "n4", "n5"].map(addNote));
  ok(results.every((r) => r.ok), "all 5 concurrent add_notes succeed");
  eq(["n1", "n2", "n3", "n4", "n5"].every((n) => row.notes!.includes(`] ${n}`)), true, "no note lost under concurrency");
}

retryTests().then(() => {
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
});
