# Job Tracker API (for agents)

Read and update the owner's job applications over HTTP. All bodies and responses are JSON.

## Auth

Create a token on **Dashboard → API** (`/dashboard/api-tokens`). It is shown once. Send it on every request:

```
Authorization: Bearer $JOB_TRACKER_TOKEN
```

The token acts as the owner. It cannot create or revoke tokens or run the scraper. A missing, malformed or revoked token returns `401`.

Shell setup used below:

```bash
H=(-H "Authorization: Bearer $JOB_TRACKER_TOKEN" -H "Content-Type: application/json")
```

## Conventions

- Errors: `{"error": "..."}`. `400` = invalid input (the message lists the valid values). `401` = bad token. `404` = not found, or not yours. `409` = the application kept changing under you (see below). `500` = server error.
- Send PATCHes for **one application sequentially**, not in parallel. Put several changes in one `ops` array. On `409 {"error":"Conflict, retry"}`, wait a moment and send the same request again.
- Stage and substatus **names** are case-insensitive (`"hr interview"` works). Get them from `GET /api/pipeline?view=compact`.
- Add `?view=compact` wherever it is supported. It saves a lot of tokens.
- Compact objects leave out empty fields (`substatus`, `rejectedAt`, `lastContact`, `daysSinceContact`).

## Pipeline model (read once)

- Stages are in order: To-do → Resume → HR Communication → HR Interview → Technical Interview → Final Interview → Offer. **Rejected** is a special column (an aggregator).
- Each stage has its own substatus (e.g. Resume: `Scheduled / Sent`, `Waiting`, `Passed`). `null` means not started. **To clear a stage, send `null`**, not `"Not Started"`. In some pipelines a stage has a real `Not Started` substatus (check `/api/pipeline?view=compact`). There, `"Not Started"` *sets* that substatus and moves the card into the stage. It only means `null` for stages without that row.
- An application sits in the latest stage that has a substatus. Setting a stage **clears every later stage**.
- Substatus `"Rejected"` on any stage moves the card to **Rejected**, with `rejectedAt` set to that stage.
- `open` = not rejected and not closed (Offer `Accepted`/`Declined`).

## Endpoints

### GET /api/pipeline?view=compact — stage and substatus names

```bash
curl -s "${H[@]}" "$JOB_TRACKER_URL/api/pipeline?view=compact"
```
```json
{"stages":[{"name":"To-do","substatuses":[]},
 {"name":"Resume","substatuses":["Scheduled / Sent","Waiting","Passed"]},
 {"name":"HR Communication","substatuses":["In Progress","Waiting","Passed"]},
 {"name":"HR Interview","substatuses":["Scheduled / Sent","Waiting","Passed"]}, "...",
 {"name":"Rejected","aggregator":true},
 {"name":"Offer","substatuses":["Pending","Accepted","Declined"],"closing":["Accepted","Declined"]}]}
```

### GET /api/applications?view=compact — list and search

Filters, which can be combined: `q` matches part of the company or position, case-insensitive. `stage` is the current stage name. `open` is `true` or `false`.

```bash
curl -s "${H[@]}" "$JOB_TRACKER_URL/api/applications?view=compact&q=globex"
```
```json
[{"id":"8f0c…","company":"Globex","position":"Senior QA","stage":"HR Communication",
  "substatus":"Waiting","lastContact":"2026-12-14","daysSinceContact":5},
 {"id":"1a2b…","company":"Globex Labs","position":"SDET","stage":"Rejected","rejectedAt":"Resume"}]
```
`daysSinceContact` counts business days. Without `view=compact` you get the full objects (the same shape the UI uses).

### GET /api/applications/{id} — one application, all fields

```bash
curl -s "${H[@]}" "$JOB_TRACKER_URL/api/applications/$ID"
```
```json
{"id":"8f0c…","companyName":"Globex","position":"Senior QA","url":"https://…",
 "stageStatuses":{"<stage id>":"Passed","<stage id>":"Waiting"},
 "hrName":"Anna","communicationChannel":"LinkedIn","notes":"[2026-12-10] Applied via referral",
 "lastContactDate":"2026-12-14","businessDaysSinceContact":5,
 "stage":"HR Communication","substatus":"Waiting","rejectedAt":null, "...": "…"}
```

### POST /api/applications — create

`companyName` and `position` are required. Optional: `url`, `notes`, `stage` + `substatus` (to start somewhere other than To-do), and `fields` (any field from the `patch_fields` list below).

```bash
curl -s "${H[@]}" -X POST "$JOB_TRACKER_URL/api/applications?view=compact" \
  -d '{"companyName":"Initech","position":"QA Engineer","url":"https://initech.example/jobs/42",
       "stage":"Resume","substatus":"Scheduled / Sent"}'
```
```json
{"id":"c3d4…","company":"Initech","position":"QA Engineer","stage":"Resume",
 "substatus":"Scheduled / Sent","lastContact":"2026-12-18","daysSinceContact":1}
```
Returns `201`. `lastContactDate` defaults to today.

### PATCH /api/applications/{id} — change stage, fields, notes

Send one op, `{ "op": ... }`, or several, `{ "ops": [ ... ] }`. Several ops are applied in order and saved together. Every change is written to the activity log.

| op | body | effect |
|---|---|---|
| `set_stage_status` | `{"stage":"HR Interview","substatus":"Scheduled / Sent"}` | set one stage; `null` clears; `"Rejected"` rejects at that stage |
| `move_to_aggregator` | `{"sourceStage":"Technical Interview"}` | reject at that stage (same as substatus `"Rejected"`) |
| `patch_fields` | `{"fields":{"hrName":"Anna","lastContactDate":"2026-12-18"}}` | update fields (list below) |
| `add_note` | `{"text":"Recruiter asked for salary expectations"}` | appends `[YYYY-MM-DD] text` to `notes` |
| `set_stage_statuses` | `{"stageStatuses":{"Resume":"Passed","HR Interview":"Waiting"}}` | **replaces the whole map**; stages you leave out are cleared. Avoid this; use `set_stage_status` instead |

`patch_fields` fields (string, or `null` to clear): `companyName`, `position`, `url`, `hrName`, `contactDetails`, `salary`, `conditions`, `notes` (replaces the whole notes field; use `add_note` to append), `rejectionComment`, `lastContactDate` (`YYYY-MM-DD`), `followupDismissedAt` (ISO date-time),
`communicationChannel`: `Email`, `Telegram`, `LinkedIn`, `WhatsApp`, `Other`,
`rejectionReason`: `Found another candidate earlier`, `Decided to move with another candidate`, `Country location`, `Requirement mismatch`, `Job no longer open`, `No explanation provided`, `Withdrawn by candidate`, `Other`.

```bash
curl -s "${H[@]}" -X PATCH "$JOB_TRACKER_URL/api/applications/$ID?view=compact" \
  -d '{"ops":[{"op":"set_stage_status","stage":"HR Interview","substatus":"Scheduled / Sent"},
             {"op":"patch_fields","fields":{"lastContactDate":"2026-12-18"}},
             {"op":"add_note","text":"Interview on Dec 22, 15:00, Google Meet"}]}'
```
```json
{"success":true,"data":{"id":"8f0c…","company":"Globex","position":"Senior QA",
 "stage":"HR Interview","substatus":"Scheduled / Sent","lastContact":"2026-12-18","daysSinceContact":1}}
```
Validation error example (`400`):
```json
{"error":"Substatus \"Done\" is not valid. Valid for \"Resume\": Scheduled / Sent, Waiting, Passed, Rejected, or null to clear"}
```
Rejecting with a reason:
```json
{"ops":[{"op":"set_stage_status","stage":"Technical Interview","substatus":"Rejected"},
        {"op":"patch_fields","fields":{"rejectionReason":"Decided to move with another candidate"}}]}
```

### GET / POST /api/applications/{id}/activity — activity log

GET lists entries, newest first. POST adds a custom entry, `{"event": "...", "details": "..."}`. For free-text notes, prefer `add_note`: it shows in the UI's Notes section and is logged automatically.

```bash
curl -s "${H[@]}" "$JOB_TRACKER_URL/api/applications/$ID/activity"
```
```json
[{"id":"…","applicationId":"8f0c…","timestamp":"2026-12-18T10:02:11Z","event":"Note added",
  "details":"Interview on Dec 22, 15:00, Google Meet"}]
```

### DELETE /api/applications/{id}

Permanent. Use it only when the owner explicitly asks. Returns `{"success":true}` or `404`.

### Other endpoints (same token)

- `GET /api/jobs` lists scraped vacancies. `DELETE /api/jobs/{id}` deletes one. `POST /api/jobs/bulk-delete {"ids":[...]}` returns `{"success":true,"deleted":N}`.
- `GET /api/companies` lists your companies (`?scope=scraper` adds the shared ones). `POST`, `PATCH`, `DELETE /api/companies/{id}`.
- `GET/POST /api/search-profiles`, `PATCH/DELETE /api/search-profiles/{id}`.

## Typical workflow: "Globex invited me to an HR interview"

```bash
# 1. Find the application (one cheap call)
curl -s "${H[@]}" "$JOB_TRACKER_URL/api/applications?view=compact&q=globex&open=true"
#    → [{"id":"8f0c…","company":"Globex","stage":"HR Communication","substatus":"Waiting",…}]
#    No match? Create it with POST /api/applications. Several matches? Pick by position.

# 2. Move its stage, set the contact date and add a note in one PATCH
curl -s "${H[@]}" -X PATCH "$JOB_TRACKER_URL/api/applications/8f0c…?view=compact" \
  -d '{"ops":[{"op":"set_stage_status","stage":"HR Interview","substatus":"Scheduled / Sent"},
             {"op":"patch_fields","fields":{"lastContactDate":"2026-12-18"}},
             {"op":"add_note","text":"HR interview Dec 22 15:00 with Anna (LinkedIn)"}]}'
```
If a name is rejected, the `400` message lists the valid names. Fix it and retry; you don't need to call `/api/pipeline` first.
