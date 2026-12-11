# Frontend API inventory

Inventory before frontend implementation, 11 December 2026. Implemented contracts in blueprint
sections 16–19 supersede illustrative endpoints in section 9.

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

Existing APIs have no scenario/run collection lists, dashboard aggregates, browser sessions,
scenario descriptions/categories, or operator-authorized live seat/payment reads. Minimum additions:

- Session login/read/logout, HttpOnly SameSite cookie, trusted Origin and CSRF enforcement.
  Session-created run capabilities stay in server memory; CLI token contracts remain unchanged.
- Paginated GET scenarios/runs, dashboard totals/recent findings, scenario metadata migration.
- Paginated run seats/bookings/payments and user-filtered requests; enrich user rows with actual
  request/retry counts and latest observed activity. Add persisted payment counts to progress.
- Same-origin `/api` mount for browser traffic; Vite dev proxy and built frontend served by Express.

Unsupported: probabilistic outcomes, provider delays/timeouts, scripted delayed/duplicate/late
notifications, invalid signatures, seat constraint subsets, existing cross-run fixture reuse,
and comparison API. UI must label these unavailable. SUCCESS/FAILURE and payment enablement are
the only executable payment choices. Requests/user means booking journeys, not raw HTTP calls.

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
