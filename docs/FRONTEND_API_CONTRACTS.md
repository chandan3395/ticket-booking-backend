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
