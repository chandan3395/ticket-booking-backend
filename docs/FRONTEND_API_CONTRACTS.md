# Frontend API inventory

Current inventory, audited 12 December 2026. Implemented contracts in blueprint
sections 16–23 supersede illustrative endpoints in section 9. The complete route inventory
and authentication boundaries are also in [FINAL_PROJECT_AUDIT.md](FINAL_PROJECT_AUDIT.md).

| Existing API | Response / use |
| --- | --- |
| GET /health, /health/db | Process and actual database health |
| GET /simulation/capabilities | engine, verification, sse, schemaVersion capabilities |
| POST /simulation/scenarios | `{name,config}` -> `{scenario}`; immutable config v1/v2 |
| GET /simulation/scenarios/:id | `{scenario}` |
| POST /simulation/runs | `{scenario_id}` -> `{run,run_token}` for internal/CLI callers |
| GET /simulation/runs/:id | `{run}`, excludes token hash |
| POST /simulation/runs/:id/start | 202 `{run}`; requires internal run capability |
| POST /simulation/runs/:id/stop | 200/202 `{run}` |
| GET /simulation/runs/:id/progress | `{progress}`; actual persisted user/request/booking counts |
| GET /simulation/runs/:id/users, /requests, /events | `{items,nextCursor}`, limit 1–500, after cursor |
| GET /simulation/runs/:id/stream | authenticated SSE, initial snapshot, run-scoped publication IDs |
| POST /simulation/runs/:id/verifications | 201 `{report}` on terminal runs |
| GET /simulation/runs/:id/verifications | `{items}`, limit/offset |
| GET /simulation/runs/:id/verifications/:reportId | `{report}` with immutable evidence |
| GET /simulation/runs/:id/verifications/:reportId/checks | `{items}`, status/check_id filters |
| POST /simulation/runs/:id/recovery, /payments/:paymentId/recover | Explicit recovery, not ordinary UI success controls |
| GET/POST /events; GET /events/:id/seats | Application fixtures; run capability required |
| POST /seats/:id/hold; GET /bookings/:id; POST /bookings/:id/cancel | Real hold/booking lifecycle |
| POST /payments/bookings/:id/payments; GET /payments/:id | Idempotent payment initiation/state |
| POST /payments/:id/simulate; /payments/webhooks/mock | Internal provider token/HMAC; never exposed to browser |

Implemented frontend integration includes:

- Session login/read/logout, HttpOnly SameSite cookie, trusted Origin and CSRF enforcement.
  Session-created run capabilities stay in server memory; CLI token contracts remain unchanged.
- Paginated GET scenarios/runs, dashboard totals/recent findings, scenario metadata migration.
- Paginated run seats/bookings/payments and user-filtered requests; enrich user rows with actual
  request/retry counts and latest observed activity. Add persisted payment counts to progress.
- Same-origin `/api` mount for browser traffic; Vite dev proxy and built frontend served by Express.

Payment fault experiments and comparisons are implemented as detailed below. Seat constraint
subsets and existing cross-run fixture reuse remain unsupported. Requests/user means booking
journeys, not raw HTTP calls. Unsupported choices must not appear executable.

Final audit contract changes: `GET /events` accepts `limit` (default 100, maximum 500) and
`afterId` (default 0), returning `{status,count,events,nextCursor}`. `count` is the page count;
use `afterId=nextCursor` until null. Invalid pagination returns 400. Holds reject oversized
integer IDs and emails over 255 characters with 400. Verification returns 413 when evidence
exceeds 100,000 rows per collection or 20 MB serialized total; no partial report is stored.
New verifier version 3 leaves P99 unavailable below 100 samples; historical reports are unchanged.

Typed runtime-consumer contracts live in `frontend/src/api/contracts.ts`. No frontend response
substitutes or sample metrics are permitted. Empty collections and unavailable backend remain visible.

## Implemented integration extensions

The listed minimum additions are implemented. Session routes use the existing simulation profile,
trusted Origin/CSRF checks and HttpOnly SameSite cookies. No browser token injection proxy exists.
All existing CLI endpoints still accept their original headers. Browser-created runs return `{run}`;
their internal capability stays in server memory. Lost sessions require a fresh run from the scenario.

Collections use limit (1–100)/offset and return `{items,total,limit,offset}`. Entity collections use
limit (1–500)/after and return `{items,nextCursor}`. `/requests` accepts `user_id`; `/users` adds
`request_count`, `retry_count`, `current_activity`; `/progress` adds `payments` counts. All are
actual persisted reads, and entity reads omit emails, idempotency keys and provider credentials.
Scenario POST accepts additive `description` (0–2000 chars) and `category` (1–80 chars), persisted
by migration 1792800000000. All browser routes use the same-origin `/api` alias. See README for
exact request/response shapes and startup instructions.

## Advanced payment experiments (11 December 2026)

The unsupported-payment list above describes the previous delivery. Schema v2 now accepts optional
`payment.experiments`. Existing v1/v2 scenarios remain valid. No new public mutation endpoint exists;
the engine uses payment initiation, manual provider event generation, signed HTTP webhooks,
booking cancellation and explicit run-scoped payment recovery. Capabilities adds `paymentExperiments:true`.

| Field | Default / contract |
| --- | --- |
| `successProbability` | `null`: fixed `payment.outcome`; otherwise 0–1, seeded by user ordinal/journey; failure probability = 1 minus success |
| `providerMode` | `normal`, `timeout`, `accepted_response_lost` |
| `providerDelayMs` | 0; 0–10000 before provider order acceptance |
| `providerTimeoutMs` | 1000; 10–10000, timeout mode waits then raises without creating an order |
| `recoverAmbiguous` | false; explicitly invoke evidence-based recovery for INITIATING responses |
| `outcomeDelayMs`, `webhookDelayMs` | 0 each; 0–10000; additive delay before first delivery of each generated outcome |
| `eventOrder` | `single`, `failure_then_success`, `success_then_failure`; paired events generated failure-first, transport can reverse order |
| `duplicateDeliveries` | 0; 0–5 additional deliveries of identical durable event bytes/ID |
| `invalidSignature` | false; all deliveries use an invalid HMAC; 400 is not retried |
| `temporaryFailures` | 0; 0–5 first attempts per delivery return injected 503 before processing |
| `deliveryRetries` | 0; 0–5 additional attempts for network failures/timeouts or HTTP 5xx |
| `deliveryIntervalMs` | 100; 0–10000 between retries |
| `deliveryTimeoutMs` | 3000; 10–10000 client webhook timeout |
| `acknowledgementDelayMs` | 0; 0–10000 after processing attempt zero; later retries respond normally |
| `holdTtlMs` | 300000; 100–300000; applies at normal hold creation only for this simulation run |
| `bookingAction` | `none`, `cancel`, `expire`; cancel via HTTP or wait for actual hold deadline before delivery |
| `cancelAfterMs` | 0; 0–10000 before cancellation |
| `competingAttempts` | false; requires normal provider/single order: fail first, initiate second, capture first then second |

For expiry retries use multiple journeys and same-seat selection; each journey performs a new HTTP
hold request after prior late capture settles the expired booking. This is bounded by configured
journeys, not an unlimited retry loop. Race winners are not deterministic, even with a fixed seed.

Unknown fields, invalid bounds and incompatible modes return 422. The conservative 10000-request
budget includes additional deliveries/retries; the existing 600000-ms maximum execution duration
and 100-request concurrency cap remain. Stop cancels scheduling and abortable client waits.

Engine-only delivery headers: `x-simulation-delivery-attempt`, existing run ID and capability. The
webhook fault hook validates capability, active run and provider order ownership. It does not bypass
the normal HMAC verification boundary. No arbitrary delay/body setting is accepted from browser
headers. Browser controls save validated scenario configuration through the authenticated API.

Persisted SSE/outbox events include PAYMENT_OUTCOME_SCHEDULED, PROVIDER_DELAY_INJECTED,
PROVIDER_TIMEOUT_INJECTED, PROVIDER_RESPONSE_LOST, WEBHOOK_DELIVERY_DISPATCHED,
WEBHOOK_DELIVERED, WEBHOOK_DELIVERY_FAILED, WEBHOOK_FAILURE_INJECTED,
WEBHOOK_ACK_DELAY_INJECTED, WEBHOOK_RETRY_SCHEDULED, HOLD_EXPIRY_WAIT_SCHEDULED,
BOOKING_CANCELLATION_OBSERVED, SUPERSEDED_CAPTURE_OBSERVED, LATE_CAPTURE_OBSERVED and
PAYMENT_RECOVERY_OBSERVED. Payloads contain IDs/timing/status/outcome, never signed bytes or secrets.

Verification version 2 adds checks for durable scheduled-provider evidence and rejected-event ledger
consistency. Report `summary.experiments` contains scheduled_outcomes, delivery_failures,
delivery_retries, duplicate_acknowledgements, provider_timeouts, lost_provider_responses and
recovery_observations. Existing report schemas/attempts are preserved; older reports omit this field.
Actual refund obligations remain in `refund_required_payments`. Transport ambiguity remains visible
even when later reads show a confirmed booking. No inferred HTTP success replaces persisted state.

No migration is required: immutable scenario/run JSON, provider event tables, request traces and
the committed outbox already persist the required data. Scheduling is process-local: on restart,
existing recovery marks incomplete execution interrupted; generated bytes/evidence survive, but
automatic delayed-job resumption is not implemented. Recovery never invents acceptance or refunds.

## Comparison and report exports (12 December 2026)

These endpoints use the existing simulation operator session/CSRF or CLI control-token authentication.
They are unavailable outside the simulation/test environment. Authorized local operators share access
to the simulation database; this is not a multi-tenant ownership model. Run UUIDs and selected
verification UUIDs are validated together, so a verification from another run returns 404.

| Endpoint | Contract |
| --- | --- |
| `POST /simulation/comparisons` | `{selections:[{run_id,verification_id?},...]}` -> `{comparison}`; 2–5 distinct terminal runs |
| `POST /simulation/reports` | Same selections, 1–5 runs -> 201 `{report:{id,document}}`; saves immutable snapshot |
| `POST /simulation/runs/:id/reports` | `{verification_id?}` -> same response for one run |
| `GET /simulation/reports/:reportId` | `{report:{id,created_at,document}}` |
| `GET /simulation/reports/:reportId/download?format=json\|html\|pdf` | Attachment; defaults to JSON; invalid format 400 |
| `GET /simulation/runs/:id/reports` | `{items:[{id,created_at}]}`; latest 50 associated exports |
| `GET /simulation/runs` | Adds `status`, `search` (scenario name, <=100 chars), `sort=newest\|oldest\|scenario`; existing limit/offset preserved |

`comparison` / saved `document` fields:

```json
{
  "schema_version": 1,
  "generated_at": "ISO timestamp",
  "runs": [],
  "definitions": [{"key":"p99","group":"Latency","label":"P99 response time","unit":"ms"}],
  "configuration_differences": [{"key":"users.count","values":[2,4]}],
  "warnings": []
}
```

Each run includes scenario/run identifiers, snapshot timestamp, status, selected verification ID/version,
recorded configuration, `metrics`, failure categories, bounded verification findings/evidence, important
timeline and limitations. A metric is `{value,unit,reason,samples?}`; unavailable values are null with a
reason, never zero-filled. Latency values use complete non-ambiguous request timestamps. P99 requires
at least 100 valid samples; all latency rows expose sample counts. Booking success uses distinct
observed user journeys as denominator; seat allocation uses persisted fixture seats.

Terminal states include COMPLETED, STOPPED, INTERRUPTED and FAILED; partial executions receive a
comparison warning. A selected verification pins its immutable evidence, not current application state.
Omitting the ID selects the latest report. With no verification, a read-only persisted-state snapshot
provides metrics and correctness remains unavailable. Export generation freezes its own document;
an unverified preview can differ from a later export if state/recovery changes between requests.
Generated exports never refresh or modify their source runs or verification records.

New snapshots include recorded `peak_concurrency`; old verification snapshots without it show
unavailable. Configuration differences are separate from outcomes and are not causal evidence.
Delayed-payment counts describe actual scheduled delayed outcomes, not inferred provider timings.
Late captures require capture time after the hold deadline or committed cancellation. HTTP hold 409
counts are labeled contention-like and may include consistency rejections. Failure categories can
overlap and distinguish request counts from failed-payment counts.

Report generation is bounded to five runs, 20 MB of verification evidence per selected run and a
1 MB stored document. Timeline output includes the latest 100 important insertion-order events and
10 evidence entries per check. PDF includes 20 timeline events/run, fields capped at 1500 characters,
and explicit Unicode escapes outside Latin-1. JSON/HTML preserve Unicode. PDF uses local ReportLab,
two simultaneous subprocesses maximum, a 15-second timeout and 10 MB output cap; busy returns 429,
missing/failed renderer returns 503. Install `backend/requirements-reports.txt`; `REPORT_PYTHON` optionally
selects the Python executable. No external assets, URLs or user-supplied templates are fetched.

Exports omit credentials, signed webhook bytes, emails and idempotency keys. Known configured secret
values are redacted, including if placed in user-entered labels/seeds. HTML is escaped, has a restrictive
sandbox CSP and is downloaded as an attachment. JSON is the fullest bounded machine-readable export;
full original verification evidence remains available through the existing authenticated report API.
