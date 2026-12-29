# Ticket Booking Backend Simulation Platform

Repository layout and current commands are documented in [Repository structure](docs/architecture/REPOSITORY_STRUCTURE.md).
The audit results below describe the earlier application audit.

Final audit (12 December 2026): **180 backend tests, 37 frontend tests and four
Chromium/PostgreSQL flows passed**; frontend build and lint passed. All 14 migrations
are applied to development, test and simulation databases. See
[FINAL_PROJECT_AUDIT.md](docs/FINAL_PROJECT_AUDIT.md) for the architecture, complete API
and page inventory, exact PowerShell startup, migration/rollback evidence, three
demonstrations and remaining limitations. Backend dependency audit still reports
19 moderate advisories (zero high/critical); frontend reports zero.

For existing private PostgreSQL configuration, `node backend/scripts/setup-simulation.js`
fills missing simulation settings safely, verifies the dedicated database and generates
separate local secrets. Then run `npm run migrate:simulation`,
`npm --prefix frontend run build` and `npm run start:simulation`.
Open `http://127.0.0.1:3001`; read the operator password privately from `.env.simulation`.
Never overwrite an existing environment file with an example.

Node.js, Express, PostgreSQL, and Jest backend demonstrating concurrent seat holds,
transactional booking transitions, idempotent payments, and verified payment events.
Payments use a local mock provider. No external gateway requests or money transfers occur.

The React dashboard is now available. See [Frontend setup](#frontend-setup-and-operation) for
operator sign-in, local development, builds and browser tests. The dashboard uses real APIs,
persisted seat state, replayable SSE and immutable verification reports.

## Setup (Windows PowerShell)

Install dependencies with `npm ci`, `npm --prefix backend ci` and `npm --prefix frontend ci`. Copy `.env.example` to `.env` and
`.env.test.example` to `.env.test`; supply local PostgreSQL credentials privately.
Create the databases `ticket_booking` and `ticket_booking_test` first.
Never point tests at the development database: integration tests insert and delete fixtures.

```powershell
npm run migrate:dev
npm run migrate:test
npm test
npm run dev
```

`migrate:test` and the Jest setup require `PGDATABASE=ticket_booking_test`.
The test runner uses the real PostgreSQL database, the real mock provider, and signed events;
it does not mock the database or call an external gateway. Payment tests set test-only
mock secrets in the test process. Run just those tests with:

```powershell
npm test -- --runTestsByPath tests/payment.test.js
```

## Configuration

- PostgreSQL: `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`; optional
  `DATABASE_URL` for development, targeting the same database as `PGDATABASE`.
- `PORT`: defaults to 3000.
- `MOCK_PAYMENT_WEBHOOK_SECRET`: locally generated secret for HMAC-SHA256 events.
- `MOCK_PAYMENT_SIMULATION_ENABLED`: explicitly set to `true` to enable the testing endpoint.
  Defaults to disabled. Production remains disabled unless the simulation profile also has
  the deployment-only `PORTFOLIO_DEMO_MODE=true` opt-in.
- `MOCK_PAYMENT_SIMULATION_TOKEN`: separate locally generated token required by the testing
  endpoint. Do not reuse the webhook secret or commit actual values.
- `DEFAULT_TICKET_PRICE_PAISE`: default event price (10000 = INR 100).
- `HOLD_EXPIRATION_INTERVAL_MS`: worker interval, default 15000.
- `HOLD_EXPIRATION_BATCH_SIZE`: worker batch size, default 100.

For the hosted portfolio deployment, see [Render + Neon deployment](docs/DEPLOYMENT_RENDER_NEON.md).

Generate each local secret separately, for example with
`node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
The `replace_me` entries in the templates must be replaced before use.

## API

- `POST /events`: create seats and an event with `name`, `venue`, `starts_at`, `capacity`,
  and optional `price_paise`.
- `GET /events?limit=100&afterId=0`: list events and prices (maximum 500/page); follow `nextCursor`.
- `POST /seats/:seatId/hold`: hold a seat with `{ "user_email": "person@example.com" }`.
- `GET /bookings/:bookingId`: retrieve a booking.
- `POST /bookings/:bookingId/cancel`: cancel a pending booking and release its seat.
- `POST /payments/bookings/:bookingId/payments`: create a pending mock order using the
  database price. Requires `Idempotency-Key` (8â€“255 letters/numbers/`.`/`_`/`:`/`-`).
  Returns `payment` and `checkout: { provider, order_id, amount, currency }`.
  The legacy response name `checkout` is retained for compatibility; no checkout UI is required.
  Returns 201 for a new order, 200 for an existing attempt, or 202 while it is initiating.
  Reuse the same key for retries of the same action; use a new key after a failed attempt.
- `GET /payments/:paymentId`: retrieve payment status.
- `POST /payments/:paymentId/simulate`: **simulation/testing only**. Requires
  `x-mock-simulation-token` and `{ "outcome": "SUCCESS" }` or `{ "outcome": "FAILURE" }`.
  The service loads the stored order, amount, and currency; callers cannot supply them or
  a booking state. A signed event is generated and processed through the normal verifier.
  Returns 404 when disabled/in production, 401 for a bad token, 400 for an invalid outcome,
  and 503 when required mock configuration is missing.
- `POST /payments/webhooks/mock`: receives signed mock events using `x-mock-signature`.

### Create and resolve a payment

Enable simulation and set both secrets in `.env`, then start the app. Use the IDs returned
by event creation and the hold endpoint. For an existing pending booking:

```powershell
$base = "http://localhost:3000"
$bookingId = 1 # Replace with the booking returned by the hold endpoint.
$created = Invoke-RestMethod -Method Post -Uri "$base/payments/bookings/$bookingId/payments" -Headers @{ "Idempotency-Key" = "demo-payment-0001" }
$paymentId = $created.payment.id
# Set this variable to the same private token configured in the server's .env.
$simulationToken = "<your-local-simulation-token>"
Invoke-RestMethod -Method Post -Uri "$base/payments/$paymentId/simulate" -Headers @{ "x-mock-simulation-token" = $simulationToken } -ContentType "application/json" -Body '{"outcome":"SUCCESS"}'
Invoke-RestMethod -Uri "$base/payments/$paymentId"
```

For a failure, create another pending booking/payment and send `{"outcome":"FAILURE"}`
instead. Its booking remains pending and its seat stays held until cancellation/expiration.
Order creation alone never confirms a booking. Simulation responses contain the processing
`outcome` and generated `event_id`. They wait for the local event transaction to finish;
there is no background event scheduler in this task.

### Signed event contract

```json
{
  "id": "mock_event_unique-id",
  "type": "payment.captured",
  "payment": {
    "id": "mock_payment_unique-id",
    "order_id": "mock_order_existing-order-id",
    "amount": 10000,
    "currency": "INR"
  }
}
```

Failure events use `payment.failed` and may include `payment.error_description`.
The hex `x-mock-signature` is HMAC-SHA256 over the **exact JSON bytes**, including the event
ID, using `MOCK_PAYMENT_WEBHOOK_SECRET`. `backend/src/services/mockPaymentProvider.js` exports
`createOutcomeEvent({ order: { id, amount, currency }, outcome, secret })`, returning
`event`, `rawBody`, and `signature`; external test drivers can send those bytes unchanged
with `Content-Type: application/json`. Replaying the same bytes demonstrates duplicate
protection. No request is sent by the provider itself.

Invalid signatures/events return 400; unknown orders return 503 so delivery can be retried.
Accepted events return 200 with `received: true` and a processing outcome. Amount/currency
mismatches return `payment_mismatch`, record a review reason, and leave statuses unchanged.
Duplicate IDs return `duplicate_event`; a new capture notification for an already completed
payment returns `already_processed`. Failed notifications cannot downgrade a successful capture.

## Lifecycle and safeguards

- Seat: `AVAILABLE -> HELD -> BOOKED`; cancellation/expiration releases the hold.
- Booking: `PENDING -> CONFIRMED`, or `PENDING -> EXPIRED/CANCELLED`.
- Payment: `INITIATING -> PENDING -> SUCCEEDED/FAILED`.
- A verified capture after expiration/cancellation becomes `REFUND_REQUIRED` without
  confirming the booking or claiming a seat held by someone else.

Order creation and outcome generation are separate operations. The provider has no database
access. Payment orchestration stays in `paymentService.js`: signature verification, strict
payload validation, correlation by mock provider/order, and amount/currency comparison precede
confirmation. Transactions lock seat, booking, then payment. Unique idempotency keys,
provider references, event IDs, and the active-attempt partial index remain in force.
Event deduplication and state transitions commit in the same transaction.

`backend/src/index.js` starts the expiration worker; importing `backend/src/server.js` in tests does not start it.
`npm run payments:refund-queue` lists payments requiring review. It issues no refund.

## Simulation foundation

Use a separate **`ticket_booking_simulation`** database on the existing PostgreSQL server.
Copy `.env.simulation.example` to `.env.simulation` and set private database credentials and
three separate generated tokens/secrets. Prefer a role restricted to that database. Do not
set `DATABASE_URL` to your development database in the simulation environment.

```powershell
npm run migrate:simulation
npm run start:simulation
```

The server binds to loopback, port 3001 in the example. Startup checks configured and actual
database identity, rejects production, and acquires a database session lock allowing one
simulation instance. The test-profile exception is available only in NODE_ENV=test.

All controls require `x-simulation-control-token: <SIMULATION_CONTROL_TOKEN>`. Controls are
not mounted in the ordinary app. The dashboard also supports authenticated operator sessions;
internal control/run/provider secrets remain server-side.

```powershell
$base = "http://127.0.0.1:3001"
$control = @{ "x-simulation-control-token" = "<your-private-control-token>" }
$scenario = Invoke-RestMethod -Method Post -Uri "$base/simulation/scenarios" -Headers $control -ContentType "application/json" -Body '{"name":"Foundation demo","config":{"schemaVersion":1,"fixture":{"capacity":1,"pricePaise":10000},"payment":{"outcome":"SUCCESS"}}}'
$run = Invoke-RestMethod -Method Post -Uri "$base/simulation/runs" -Headers $control -ContentType "application/json" -Body (@{ scenario_id = $scenario.scenario.id } | ConvertTo-Json)
$runId = $run.run.id
Invoke-RestMethod -Method Post -Uri "$base/simulation/runs/$runId/prepare" -Headers $control
$scoped = @{ "x-simulation-run-id" = $runId; "x-simulation-run-token" = $run.run_token }
$event = Invoke-RestMethod -Method Post -Uri "$base/events" -Headers $scoped -ContentType "application/json" -Body '{"name":"Demo","venue":"Local","starts_at":"2027-01-01T00:00:00Z","capacity":1,"price_paise":10000}'
Invoke-RestMethod -Uri "$base/events/$($event.event.id)/seats" -Headers $scoped
```

Keep the run token private; only its hash is stored. Apply `$scoped` headers to ordinary
event/hold/booking/payment requests. Fixture capacity/price must match the snapshot. Use
discovered seat IDs with existing hold/payment APIs. Payment creation also requires
`Idempotency-Key`; outcome simulation also requires `x-mock-simulation-token`.
The manual flow above does not launch users. Starting the engine executes `payment.outcome`.

| Control endpoint | Behavior |
| --- | --- |
| `GET /simulation/capabilities` | Reports engine, verification, SSE and frontend available; schemaVersion 2 |
| `POST /simulation/scenarios` | Creates immutable UUID scenario; validates supported config |
| `GET /simulation/scenarios/:id` | Reads saved scenario |
| `POST /simulation/runs` | `{scenario_id}` creates UUID run, snapshot and private capability |
| `GET /simulation/runs/:id` | Reads lifecycle/timestamps/snapshot without token hash |
| `POST /simulation/runs/:id/prepare` | Admits manual HTTP work; does not launch users |
| `POST /simulation/runs/:id/start` | Starts HTTP execution, returns 202; also requires `x-simulation-run-token` |
| `GET /simulation/runs/:id/users` | Persistent user traces and journey results |
| `GET /simulation/runs/:id/requests` | Redacted HTTP request/response traces |
| `GET /simulation/runs/:id/events` | Committed domain transitions and observed engine events |
| `POST /simulation/runs/:id/stop` | Closes new work; 202 STOPPING while holds/payments/events remain unresolved, otherwise STOPPED |
| `POST /simulation/runs/:id/recovery` | Explicitly reopens INTERRUPTED into STOPPING for recovery only |
| `POST /simulation/runs/:id/payments/:paymentId/recover` | Reconciles one owned payment using durable evidence |

Only one run may be active. Stop does not cancel bookings, assume payment failure or refund.
Cancel holds through the normal endpoint or let expiration handle them. Deliver/recover
known events, then repeat stop. Unknown acceptance remains unresolved; STOPPING is intentional.
Restart marks unfinished active runs INTERRUPTED. Explicit recovery admits draining operations,
not new holds/payments. STOPPED is a lifecycle state, **not** a verification verdict.

Triggers enforce immutable run ownership/snapshots and close terminal mutations. Domain
writes share-lock the run row; stop takes an exclusive lock before checking pending work.
HTTP access also enforces run membership. Database/profile separation is the primary boundary.

## Run the HTTP simulation engine

Create a scenario and run using the same foundation endpoints. This example competes for
one seat with eight users. Start does fixture preparation itself; `/prepare` is optional.

```powershell
$config = @{
  schemaVersion = 2
  fixture = @{ capacity = 1; pricePaise = 10000 }
  payment = @{ enabled = $true; outcome = "SUCCESS" }
  users = @{ count = 8; requestsPerUser = 1 }
  seatSelection = "same"
  arrivals = @{ mode = "simultaneous"; batchSize = 4; batchDelayMs = 100; intervalMs = 100; windowMs = 1000 }
  execution = @{ maxConcurrentRequests = 4; perUserRequestDelayMs = 0; requestTimeoutMs = 3000; maxDurationMs = 60000; drainTimeoutMs = 2000 }
  retry = @{ onConflict = $false; maxRetries = 0; intervalMs = 100 }
  releasePendingHolds = $false
  seed = "demo-1"
}
$scenario = Invoke-RestMethod -Method Post -Uri "$base/simulation/scenarios" -Headers $control -ContentType "application/json" -Body (@{name="Seat competition"; config=$config} | ConvertTo-Json -Depth 8)
$run = Invoke-RestMethod -Method Post -Uri "$base/simulation/runs" -Headers $control -ContentType "application/json" -Body (@{scenario_id=$scenario.scenario.id} | ConvertTo-Json)
$runId = $run.run.id
$startHeaders = $control.Clone()
$startHeaders["x-simulation-run-token"] = $run.run_token
Invoke-RestMethod -Method Post -Uri "$base/simulation/runs/$runId/start" -Headers $startHeaders
Invoke-RestMethod -Uri "$base/simulation/runs/$runId" -Headers $control
Invoke-RestMethod -Uri "$base/simulation/runs/$runId/users?limit=100" -Headers $control
Invoke-RestMethod -Uri "$base/simulation/runs/$runId/requests?limit=100" -Headers $control
Invoke-RestMethod -Uri "$base/simulation/runs/$runId/events?limit=100" -Headers $control
# Optional while running:
# Invoke-RestMethod -Method Post -Uri "$base/simulation/runs/$runId/stop" -Headers $control
```

Trace pages return `{items,nextCursor}`; pass a non-null cursor as `after` to fetch the next
page (limit 1–500). These are inspection pages, not a lossless live event stream.

`requestsPerUser` counts **booking journeys**, each comprising several HTTP calls, not raw
HTTP requests. Users execute journeys sequentially. Configuration supports:

- Seats: `same` selects the first seat; `sequential` makes each user walk seats in order;
  `distributed` offsets each user's starting seat and strides by user count;
  `random` selects deterministically from the seed, user, journey and retry.
- Arrivals: `simultaneous`, `batch` (batch size/delay), `staggered` (interval), or
  `randomized` (seeded offsets within the window). These are earliest eligible start times;
  occupied worker slots may delay actual starts. A seed does not make database races deterministic.
- Up to 1,000 users, 100 journeys/user, 100 concurrent client requests, 10 conflict retries,
  and 10,000 estimated/runtime HTTP calls per run. Unsupported keys and oversized configs return 422.
- Request timeout 10–30,000 ms; execution duration 50–600,000 ms; drain 0–120,000 ms.
  Defaults and other bounds are defined in `backend/src/simulation/scenarioSchema.js` and the blueprint.
- `payment.enabled=false` exercises holds without payments. Outcomes remain only SUCCESS/FAILURE.
  `releasePendingHolds=true` explicitly cancels remaining pending bookings through HTTP during
  normal journeys, useful for failed/no-payment scenarios. It never silently cancels during stop.

Each fixed worker sends actual loopback HTTP to this application, using the run capability.
The caller cannot supply an arbitrary target URL. The flow is hold, booking read, optional
payment initiation, mock event generation, signed webhook HTTP delivery, and final reads.
`POST /payments/:paymentId/simulate` accepts additive `delivery:"manual"`, returning
`{outcome:"event_generated",event_id,raw_body,signature}` without applying the event.
The engine POSTs those exact bytes to `/payments/webhooks/mock` with `x-mock-signature`.
Default `delivery:"immediate"` preserves the existing endpoint behavior and authentication.
Signed bytes, credentials, authorization headers and user email are omitted from traces.

Progress counters, user results and request timestamps persist. The existing outbox stores
observed engine events alongside actual committed domain transitions; no lock events are invented.
Finalization reads persisted bookings/payments/provider evidence. COMPLETED means execution
settled, even if some users lost a conflict; it is not a full correctness-verification verdict.

Stop/deadline prevents new work and aborts client requests, joins workers, then performs a bounded
read-only drain. STOPPED means stopped and settled; INTERRUPTED preserves pending or ambiguous
work for explicit recovery. Aborting a client cannot undo a committed backend operation.
Unknown holds are never automatically retried. Retry applies only to eligible observed hold 409s.
Restart preserves partial traces, marks unfinished work INTERRUPTED and does not replay users.
Reopen using `/recovery`, reconcile through ordinary cancellation/payment recovery, then `/stop`.
Closed-run holds are retained; the expiration worker skips them until recovery reopens the run.

Existing schemaVersion 1 scenarios remain valid: execution resolves them to version 2 defaults
without changing their immutable snapshot. The resolved configuration persists on the run.

## Durable provider and explicit recovery

Orders persist in `mock_provider_orders` under unique `payment:<local-id>` keys. Generated
events and exact signed bytes persist in `mock_provider_events`. Repeating an order/outcome
replays the same event and returns `duplicate_event`. FAILURE followed by later SUCCESS is
representable for late-capture testing; failure after capture cannot downgrade the payment.

If order creation/persistence throws, acceptance may already have committed. Payment remains
INITIATING and the API returns 202. Recovery is explicit, not an automatic age-based heuristic:

```powershell
# Ordinary local payment with no simulation run:
npm run payments:recover -- 123
# Simulation payment:
$env:APP_PROFILE = "simulation"
npm run payments:recover -- 123 "<run-uuid>"
Remove-Item Env:APP_PROFILE
```

Recovery attaches a matching durable order and replays stored signed events through normal
verification/transactions. Missing evidence returns `acceptance_unknown`; a known order with
no event returns `awaiting_provider_event`. Neither means failure or confirmation. Invalid
signatures/mismatched evidence remain unapplied. Recovery attempts are logged. No outcome is
generated, gateway contacted, or refund performed by recovery.

If A fails, B becomes selected, then A captures, A becomes REFUND_REQUIRED while B and its
booking stay unchanged. B may subsequently confirm a valid hold. `payment_captures` records
capture/refund obligations without duplicate liability. A selected-attempt guard and separate
active/success indexes enforce this behavior.

## Migrations and compatibility

Apply new migrations before starting the updated app. Historical files remain unchanged.

- `1792100000000_simulation-foundation`: scenarios/runs, fixture scope, DB guards and
  transactional status evidence in `domain_event_outbox`.
- `1792200000000_durable-mock-provider`: provider orders/events, webhook payload hashes,
  recovery log; backfills existing local mock orders without relabeling legacy rows.
- `1792300000000_competing-payment-captures`: selected-attempt guards, capture/refund ledger,
  separate pending/success indexes and confirmed-seat uniqueness. Conflicting historical
  data aborts migration instead of being silently repaired.
- `1792400000000_interrupted-run-recovery`: explicit INTERRUPTED -> STOPPING transition.
- `1792500000000_http-simulation-engine`: execution metadata on existing runs, persistent users
  and request attempts, engine observations in the existing outbox, lifecycle guard extension.
  Its downgrade refuses to destroy execution evidence.

The old broad payment index is replaced by constraints distinguishing one active attempt/
fulfillment from multiple possible refund obligations. Price, currency, idempotency and
provider-reference constraints remain. Payment downgrade fails if new data cannot fit the
old index. Foundation/provider downgrades refuse live run/event evidence deletion. The
recovery-transition downgrade leaves its safe additive capability until foundation removal.

Existing endpoints/fields remain. Errors add `code`, `request_id` and `x-request-id`.
Malformed JSON/missing bodies and out-of-range payment/booking IDs return JSON 400.
Event validation matches PostgreSQL bounds. Reusing an event ID with different signed bytes
returns 409. Failure after capture retains the legacy outcome with `ignored` and `payment_status`.
Intentional payment response changes: repeat simulation -> `duplicate_event`; ambiguous
order creation -> 202 INITIATING instead of falsely marking FAILED.

## Remaining work

Automatic recovery/refund and configurable probability/delay controls remain future work.
The frontend uses local operator sessions, not production multi-user accounts. Outbox rows record committed
transitions; SSE uses separate publication positions on those rows, not their insertion IDs. Hold/event idempotency and full
service extraction remain future work; existing hold changes are preserved. Legacy internal
confirmation helpers remain for service tests and are not exposed by HTTP. Restricted database
roles are recommended but not automatically provisioned. Controls use local tokens, not accounts.

See [the blueprint](docs/SIMULATION_PLATFORM_BLUEPRINT.md) for completed work and remaining phases.

## Engine verification

`npm test` uses real PostgreSQL and loopback HTTP integration tests. Engine-delivery result:
**8 suites passed, 106 tests passed, 0 snapshots; 11.154 s**. Run engine coverage alone with
`npm test -- --runTestsByPath tests/engine.test.js`. Coverage includes seat competition,
arrival/seat strategies, actual concurrency bounds, retries, timeouts after commits, stop,
process termination/recovery, isolation, payments and durable redacted traces. A separate
dedicated simulation-database smoke run completed four users, 32 HTTP calls and four confirmed
bookings at peak concurrency two. This is not a throughput benchmark or invariant report.

## Durable correctness verification

Apply `npm run migrate:simulation` (and `npm run migrate:test` for tests). Migration
`1792600000000_verification-reports.js` adds immutable verification reports associated with
existing runs. No historical migrations or booking/payment behavior changed in this delivery.

Verification is explicit and available for COMPLETED, INTERRUPTED, STOPPED and FAILED runs.
It reads a PostgreSQL **REPEATABLE READ, READ ONLY** transaction, then inserts a separate report.
It does not change application data, engine traces, run status or prior reports. A report insert
now atomically records verification notifications in the existing outbox. Recovery after
verification cannot rewrite that report's saved snapshot. Repeat verification creates a new UUID.

Using the `$base`, `$control` and `$runId` from the engine example:

```powershell
$verification = Invoke-RestMethod -Method Post -Uri "$base/simulation/runs/$runId/verifications" -Headers $control
$verificationId = $verification.report.id
# Historical attempts and summaries (default limit 100; maximum 500):
Invoke-RestMethod -Uri "$base/simulation/runs/$runId/verifications?limit=100&offset=0" -Headers $control
# Complete durable result, checks and redacted database evidence:
Invoke-RestMethod -Uri "$base/simulation/runs/$runId/verifications/$verificationId" -Headers $control
# Failed checks; optionally add &check_id=payment.amount:
Invoke-RestMethod -Uri "$base/simulation/runs/$runId/verifications/$verificationId/checks?status=FAIL" -Headers $control
```

All endpoints require the existing simulation control token and remain disabled in production.
POST returns 201 `{report}`; an active run returns 409. GET report returns `{report}`, lists and
checks return `{items}`. Unknown runs/reports or reports from another run return 404. Checks
accept `status=PASS|FAIL|WARNING` and/or `check_id`. Existing `/users`, `/requests` and `/events`
endpoints provide current traces; report `evidence` preserves the corresponding historical
snapshot, including associated bookings/payments, captures, provider event identifiers and
committed backend history. Secrets, signed raw bodies, idempotency keys and emails are excluded.

Checks cover seat occupancy/holds, closed-booking reservations, permitted recorded booking
transitions, payment pricing, successful selected/fulfilled attempts, capture/refund obligations,
duplicate fulfillment transitions, webhook hashes/correlation, user outcomes, interrupted
success claims, request references/timestamps and run isolation. Each check has a stable ID,
name, PASS/FAIL/WARNING status, explanation, relevant IDs, evidence and verification timestamp.
Reports retain the verifier version and database snapshot timestamp.

The summary distinguishes three measurements:

- **Execution:** the persisted run status; execution success means COMPLETED, not every user won.
- **Business:** actual confirmed bookings/payments and per-user journey outcomes. Conflicts and
  intended payment failures can occur in a correctly executed and consistent simulation.
- **Correctness:** FAIL for a detected contradiction, WARNING for unresolved/incomplete evidence,
  PASS when the implemented checks find neither. Overall outcome is INCORRECT, INCONCLUSIVE,
  VERIFIED, or VERIFIED_PARTIAL_EXECUTION. It never changes the run lifecycle status.

Counts come from persisted users, requests, bookings and payments, **not engine counters or HTTP
success totals**. `failed_bookings` means non-confirmed bookings with a FAILED payment: the
booking schema has no FAILED state, so this may overlap expired/cancelled counts. Pending or
unresolved payments include INITIATING, PENDING and REFUND_REQUIRED. Interrupted users include
stopped/not-started users. HTTP totals count dispatched attempts; transport failures and missing
responses are retained separately. Retry count counts dispatched retry attempts, not the sum of
retry ordinal values. Response min/max/mean/p50/p95/p99 use complete non-ambiguous client
wall-clock samples; missing, negative and transport-ambiguous durations are excluded.

Evidence limits: the outbox does not record an event ID on every domain transition, so checks
can detect duplicate fulfillment effects and correlate provider/webhook/capture records, but
cannot reconstruct every delivery's causality. Missing booking history, overdue holds awaiting
expiration, pending work and refund obligations produce warnings. Historical held/failed outcomes
that later changed through supported transitions are distinguished from false success claims.
Pricing is checked against the persisted event price because bookings have no price snapshot.
Reports are explicit snapshots, not continuous monitoring or automatic repair; failed database
reads do not create a fabricated report. Privileged database administrators can bypass constraints;
this is consistency verification, not a tamper-proof audit system.

Latest full verification: `npm test` — **9 suites passed, 127 tests passed, 0 snapshots,
12.354 seconds**. The 21 new PostgreSQL/HTTP tests include valid and inconsistent runs,
constraint-enforced double-booking prevention, payment mismatches/missing confirmation,
incorrect user summaries, interruption, isolation, late/superseded captures, duplicate delivery,
immutable historical attempts and unchanged application/trace records. The report migration
was applied to test and simulation databases; ordinary development data was not used.

## Live run events (SSE)

Apply `npm run migrate:simulation` before starting the updated simulation server. New migration
`1792700000000_sse-publication.js` adds publication positions/indexes to the **existing outbox**,
a per-run publication counter, and transactional verification notification recording. There is
no second event payload store. Existing historical migrations and booking/payment flows remain.

```powershell
# Keep open while starting a run from another terminal:
curl.exe --no-buffer -H "x-simulation-control-token: <your-private-control-token>" "$base/simulation/runs/$runId/stream"
# Reconnect after the last fully handled durable event:
curl.exe --no-buffer -H "x-simulation-control-token: <your-private-control-token>" -H "Last-Event-ID: <run-uuid>:42" "$base/simulation/runs/$runId/stream"
# Current persisted progress, without opening a stream:
Invoke-RestMethod -Uri "$base/simulation/runs/$runId/progress" -Headers $control
```

`GET /simulation/runs/:id/stream` returns `text/event-stream`. It uses the existing control
token or an authenticated operator session, with simulation-only restrictions. Never put tokens
in query strings. The frontend uses authenticated fetch-based SSE with HttpOnly session cookies;
CLI callers retain the existing custom-header contract.

The first frame is `RUN_SNAPSHOT` with no event ID. It includes `id`, `status`, `started_at`,
`finished_at`, `observed_at`, `configured_users`, and persisted counts:

```json
{
  "users": {"total":3,"completed":1,"failed":2,"interrupted":0,"running":0,"scheduled":0},
  "requests": {"dispatched":13,"completed":13,"successful":11,"failed":2,"unresolved":0},
  "bookings": {"total":1,"confirmed":1,"pending":0,"cancelled":0,"expired":0}
}
```

This is an illustrative shape, not a live measurement. `configured_users` comes from saved
configuration; `users.total` counts actual persisted virtual users (zero before engine admission).
Counts come from one database statement, not assumed success or copied engine counters.
`GET /simulation/runs/:id/progress` returns the same shape as `{progress}`. An unresolved request
can overlap failed transport counts. Snapshot state may be newer than replayed events: treat it
as a state replacement, not an instruction to increment counters again during replay.

Durable frames have this format:

```text
id: <run-uuid>:42
event: REQUEST_COMPLETED
data: {"event_id":"<run-uuid>:42","type":"REQUEST_COMPLETED","run_id":"<run-uuid>","stream_position":"42","id":"original-outbox-id",...}

```

`data` contains the original outbox identity, source, entity references, transition statuses,
timestamp and redacted payload. Engine event names are retained, including run/user/request,
hold/booking/payment, retry and terminal events. Database transition rows without a named engine
type use `DOMAIN_TRANSITION`. New reports persist `VERIFICATION_COMPLETED` and one
`VERIFICATION_FINDING` per FAIL/WARNING check, with report/check references; full evidence remains
available through report APIs. Pre-migration reports remain available through REST and are not
retroactively assigned notifications. Only persisted notifications are streamed.

**Delivery contract:**

- Event IDs are opaque `<run UUID>:<publication position>` strings. Keep bigint positions as
  strings. IDs remain stable across connections and process restarts.
- Ordering is durable **publication order per run**, not insertion-ID, timestamp or global order.
  A short serialized publisher assigns positions only to visible committed rows; late commits
  with lower insertion IDs are discovered and assigned later positions without being skipped.
- No `Last-Event-ID` means replay retained history from the beginning after the snapshot.
  A valid cursor replays strictly later positions. A malformed/cross-run cursor returns 400;
  an unavailable/future cursor returns 409. Missing runs return 404, capacity exhaustion 429,
  and new streams during shutdown 503. Authentication failures retain existing API behavior.
- Delivery is replayable **at-least-once**, not exactly-once. Persist the last fully handled ID
  and deduplicate IDs. Snapshot frames and `: heartbeat` comments have no IDs and do not advance
  the cursor. The stream advertises a 2-second reconnect delay.

One shared non-overlapping poller per app runs only while clients are connected (500 ms between
completed polls). Publication and replay are bounded to 200 rows per batch, shared where clients
have the same cursor. No database connection/transaction is held for a client's lifetime.
Heartbeats are sent after roughly 15 seconds without data. Defaults allow 100 connections/app
and 20/run. Socket backpressure pauses that client, with a 5-second threshold before disconnect;
frames/buffering are bounded at 64 KiB. Reconnect can replay missed data. A permanently oversized
row cannot be streamed and requires REST investigation. Slow clients do not get unbounded queues.

Disconnect removes subscriptions/listeners and the final disconnect cancels polling. Streams
remain open for terminal runs so later verification is visible. Shutdown closes streams and
awaits outstanding publication work before the pool closes. Database polling failures close
affected streams; clients reconnect using their saved cursor. Heartbeats and polling are best
effort under database load, not latency guarantees. Run access remains local control-token
access, not per-account authorization; cursor isolation is not a substitute for authentication.

Frontend data APIs now cover run details (`/runs/:id`), progress (`/progress`), users (`/users`),
paginated request traces (`/requests`), existing inspection history (`/events`), live replay
(`/stream`) and durable results/checks (`/verifications`). Existing `/events?after=` uses insertion
IDs for inspection and must not be used as a lossless live cursor. Use SSE IDs for live replay.

SSE delivery verification: `npm test` — **10 suites passed, 140 tests passed, 0 snapshots,
16.67 seconds**. The 13 added real HTTP/PostgreSQL SSE tests cover initial state, live engine
events, replay/duplicates, late commits, rollback/concurrent publication, multiple clients,
isolation/auth, heartbeats/disconnect, terminal runs, shutdown/restart, verification notifications
and a 450-event backlog across bounded batches. Migration applied to test and simulation DBs.

## Frontend setup and operation

`frontend/` is a separate React + TypeScript + Vite package with its own pinned dependencies and
lockfile. The backend remains CommonJS. Tested with Node 24.13.0. No charting library is added:
tables, actual progress bars and measured response-time statistics are sufficient for this phase.

Install from the repository root:

```powershell
npm ci
npm --prefix backend ci
npm --prefix frontend ci
if (!(Test-Path .env.simulation)) { Copy-Item .env.simulation.example .env.simulation }
if (!(Test-Path frontend/.env.local)) { Copy-Item frontend/.env.example frontend/.env.local }
```

Edit `.env.simulation` privately. Keep the existing database/provider/control configuration and
set a **distinct private `SIMULATION_OPERATOR_PASSWORD` of at least 16 characters**. Placeholder
passwords are rejected. `SIMULATION_UI_ORIGIN=http://127.0.0.1:5173` permits the Vite origin.
Use `127.0.0.1` consistently in the URL. No database credentials, signing secrets or control/run
tokens belong in frontend environment files or any `VITE_` variable.

Frontend `.env.local` contains only:

```dotenv
VITE_API_BASE_URL=/api
SIMULATION_BACKEND_URL=http://127.0.0.1:3001
```

The first variable is a public browser API prefix. The second is read only by Vite's server-side
proxy. The browser uses same-origin `/api` requests with credentials and CSRF protection. Changing
the proxy backend requires restarting Vite; Environment Settings can change the same-origin API
base URL/prefix, not enable arbitrary cross-origin access. No permissive CORS or token-in-URL
shortcut is introduced.

Start development in two terminals, both initially at the repository root:

```powershell
# Terminal 1
npm run migrate:simulation
npm run start:simulation

# Terminal 2
npm --prefix frontend run dev
```

Open **http://127.0.0.1:5173** and sign in with the operator password. For a single-process static
build, run `npm --prefix frontend run build`, then `npm run start:simulation`, and open
**http://127.0.0.1:3001**. Express serves `frontend/dist` only in the simulation/test app. This
remains a local educational simulation profile and is intentionally disabled in production.

### Pages and data ownership

- **Dashboard:** database totals, active execution count, recent scenarios/runs and findings from
  the latest 20 verification reports. Empty data remains empty; unavailable data shows an error.
- **Scenario Builder:** metadata, seats/price, all four selection/arrival modes, users/journeys,
  concurrency/delays/timeouts/retries, fixed SUCCESS/FAILURE, seed, save/load/clone and start.
  Shows request-budget validation and an execution preview before starting. Legacy v1 scenarios
  display backend defaults. New runs always use isolated fixtures.
- **Live Execution:** authoritative progress and seat reads every two seconds, user pagination,
  request trace dialogs, actual payment counts, stop confirmation and SSE publication-order
  timeline. Snapshot/replay never increments metrics. The timeline retains the latest 500 events,
  filters actual records and deduplicates bigint IDs; 409 resets replay explicitly, and connection
  loss reconnects with Last-Event-ID. Heartbeat inactivity triggers reconnect after 45 seconds.
- **Run History:** server-paginated actual runs, scenario, times, users, bookings, execution and
  verification statuses, detail/results links, and re-run as a new execution.
- **Results & Analysis:** separate execution/business/correctness sections, measured durations,
  check filters/evidence/entity IDs, archived records and repeat verification with historical reports.
- **Environment:** same-origin API configuration, actual health/capability checks and environment
  restrictions. No secret values are displayed. Light/dark theme and responsive navigation are included.

Reusable UI components cover panels/metrics/status badges, empty/error/loading states, pagination,
run tables, event timeline and trace dialog. `frontend/src/api/contracts.ts` inventories DTOs;
`client.ts` centralizes fetch, credentials, CSRF and cancellation; `stream.ts` owns bounded parsing,
reconnect and duplicate handling. See [the complete API inventory](docs/FRONTEND_API_CONTRACTS.md).

### Minimal backend additions

| Endpoint | Browser contract |
| --- | --- |
| `POST /simulation/session` | `{password}` -> `{authenticated,csrfToken,environment}` and HttpOnly SameSite=Strict cookie |
| `GET /simulation/session` | Session availability/CSRF for a page reload; never internal tokens |
| `DELETE /simulation/session` | Origin + `x-csrf-token`; revoke session |
| `GET /simulation/overview` | `{totals,scenarios,runs,findings}` from persisted records |
| `GET /simulation/scenarios`, `/simulation/runs` | `{items,total,limit,offset}`; limit 1–100 |
| `GET /simulation/runs/:id/entities/seats`, `/bookings`, `/payments` | Redacted run-scoped `{items,nextCursor}`, limit 1–500, `after` |
| Existing `/users` | Adds actual request/retry counts and latest observed request activity |
| Existing `/requests?user_id=<uuid>` | Optional scoped user filter |
| Existing `/progress` | Adds persisted payment counts |

All browser paths also work under `/api`. Cookie-authenticated mutations require a trusted Origin
and matching CSRF token. The backend limits login attempts, sessions and remembered capabilities;
sessions expire after eight hours or backend restart. Logout/expiry terminates cookie-authorized
streams. Origin checks permit the configured UI origin and loopback backend origin. Cookies are
HttpOnly/SameSite on local HTTP; this is not an internet deployment/authentication solution.

Browser run creation retains its capability in the session's server-side map (maximum 100 recent
run capabilities), returning `{run}` without `run_token`. Internal/CLI callers retain `{run,run_token}`.
Start uses the retained capability. An old unstarted run whose session/capability is gone cannot
be adopted: re-run its immutable scenario. No capability rotation/bypass was added.

Migration `1792800000000_dashboard-metadata.js` adds description/category defaults and a scenario
list index. Existing scenarios/config snapshots are preserved; scenario immutability remains.
Applied to test and simulation databases. No domain state machine or historical migration changed.

### Frontend testing

```powershell
# Root: real PostgreSQL backend tests (configure .env.test first)
npm run migrate:test
npm test

# Frontend unit/component/mocked API tests, build and lint
npm --prefix frontend test
npm --prefix frontend run build
npm --prefix frontend run lint

# Real Chromium + backend + PostgreSQL end-to-end flows
Set-Location frontend
npx playwright install chromium
npm run test:browser
```

Browser tests start a test-only server on port 3187 using `ticket_booking_test`, test-only
credentials and the built frontend. They create real fixtures and clean up only their recorded
run/scenario IDs afterward. Do not run them concurrently with backend tests: the shared test
database enforces one active run. Screenshots are written to ignored `frontend/test-results/`.

### Unsupported controls and limits

Advanced payment/webhook experiments and run comparison are supported as described below. Existing-event reuse
and seat-subset constraints remain unsupported. There is no standalone recovery UI,
refund action, public account system or scenario editing in place; cloning creates a new record.
Live data is provisional and can become stale during a connection failure; errors/reconnection
state remain visible. Historical findings and correctness come from reports, not UI assumptions.

### Frontend delivery validation (11 December 2026)

| Command/check | Result |
| --- | --- |
| `npm test` (backend) | 148 passed across 11 suites, 14.848 seconds |
| `npm --prefix frontend test` | 25 passed across 4 files, 992 ms |
| `npm run test:browser` (frontend) | 2 Chromium/PostgreSQL flows passed, 11.3 seconds |
| `npm --prefix frontend run build` | TypeScript and Vite passed |
| `npm --prefix frontend run lint` | Passed |
| Development proxy smoke check | Page, authenticated session and database overview passed through port 5173 |

The browser flows cover save/load/clone/start, live persisted seats and traces, repeated verification,
stopping and verifying an interrupted run, dashboard findings, history/re-run, settings, theme and
mobile layout. They use actual HTTP and PostgreSQL; mocked API responses are confined to frontend
unit/component tests. See blueprint section 20 for architecture, migration and remaining limitations.

## Advanced payment and failure experiments

In Scenario Builder, enable mock payments and **Enable advanced payment experiments**. Controls now
support seeded success/failure probabilities, provider response delay, provider timeout, accepted
order with lost response, delayed outcomes/webhooks, duplicate deliveries, reordered paired outcomes,
invalid signatures, temporary 503 delivery failures, retry limits/intervals, delivery timeout and
delayed acknowledgement. Hold controls support short simulation lifetimes, cancellation during
payment, capture after expiry and competing payment attempts. Every operation uses real backend
paths; live seat state and verification still come from PostgreSQL.

Example `config` for the existing authenticated `POST /simulation/scenarios` endpoint:

```json
{
  "schemaVersion": 2,
  "fixture": { "capacity": 4, "pricePaise": 10000 },
  "users": { "count": 4, "requestsPerUser": 1 },
  "seatSelection": "distributed",
  "seed": "payment-experiment-01",
  "payment": {
    "enabled": true,
    "outcome": "SUCCESS",
    "experiments": {
      "successProbability": 0.75,
      "outcomeDelayMs": 250,
      "webhookDelayMs": 100,
      "duplicateDeliveries": 1,
      "temporaryFailures": 1,
      "deliveryRetries": 2,
      "deliveryIntervalMs": 100
    }
  }
}
```

Wrap this config in `{ "name": "Payment experiment", "config": ... }`, then create/start a run
through the existing API or dashboard. Omitted experiment fields receive documented defaults.
Failure probability is `1 - successProbability`; editing either UI input updates both. Probability
is ignored by explicitly ordered paired-event experiments, which exercise both outcomes.

Useful configurations inside `payment.experiments`:

- Ambiguous acceptance: `providerMode: "accepted_response_lost"`; set `recoverAmbiguous: true`
  to explicitly reconcile durable provider acceptance. Without recovery the payment stays INITIATING.
- No acceptance: `providerMode: "timeout", providerTimeoutMs: 500`; recovery reports unknown,
  never creates an order or assumes failure.
- Committed delivery with missing acknowledgement: `acknowledgementDelayMs: 500`,
  `deliveryTimeoutMs: 100`, `deliveryRetries: 1`. The next delivery observes deduplication;
  the run preserves transport uncertainty even if the booking is confirmed.
- Late capture: `holdTtlMs: 1000, bookingAction: "expire"`. Capture follows the actual deadline
  and produces REFUND_REQUIRED. With same-seat selection and multiple journeys, each next journey
  sends another real hold request after the previous expired booking is settled.
- Cancellation: `bookingAction: "cancel", cancelAfterMs: 100` cancels via HTTP before delivery.
- Competing attempts: `competingAttempts: true` fails the first attempt, starts another, then
  captures both; the superseded capture requires refund. Requires normal provider/single event order.
- Reordering: `eventOrder: "success_then_failure"` delivers capture before the earlier-generated
  failure. `failure_then_success` delivers the same logical pair in provider order.

The Live Execution timeline's **Experiments** filter shows persisted schedules, provider faults,
delivery failures/retries, late captures and recovery observations. Verification results include
experiment metrics separately from execution, business success and correctness. Expected unresolved
payments/refund obligations may yield INCONCLUSIVE; a timed-out request never becomes execution
success merely because a later read observes confirmation.

All controls are simulation-only and production-disabled. Individual delays are bounded to 10s,
retries/duplicates to five, hold lifetime to 100–300000ms, and the existing request/concurrency/run
duration limits still apply. Temporary 503s occur before processing; delayed acknowledgements occur
after verified processing. Invalid signatures are rejected normally. No database mutation shortcut,
external provider, credential exposure or automatic refund was added.

Configuration, provider bytes, request traces and observations persist using existing tables; **no
new migration is needed**. Scheduling timers remain process-local: stop cancels scheduling, and
process restart leaves partial work for explicit recovery rather than automatically resuming jobs.
Arbitrary fault scripting, probabilistic network faults, process-kill and corruption controls are
not implemented. Seeds reproduce inputs, not race winners. See [API contracts](docs/FRONTEND_API_CONTRACTS.md)
for exact defaults/bounds and [blueprint section 21](docs/SIMULATION_PLATFORM_BLUEPRINT.md) for design.

Advanced experiment validation (11 December 2026):

| Command | Actual result |
| --- | --- |
| `npm test` | **167 passed, 12 suites**, 0 snapshots, 21.897 seconds |
| `npm --prefix frontend test` | **29 passed, 5 files**, 2.68 seconds |
| `npm --prefix frontend run build` | TypeScript and Vite passed |
| `npm --prefix frontend run lint` | Passed |
| `npm run test:browser` from frontend | **3 passed**, Chromium + real HTTP/PostgreSQL, 15.4 seconds |
| `git diff --check` | Passed |

This adds 19 backend experiment tests, four frontend tests and one browser flow. The backend suite
also retains the original 148 tests. Test helpers clean only their recorded test-database fixtures;
do not run browser and backend suites concurrently against the shared test database.

## Run comparison, analytics and exported reports

Run History now supports scenario-name search, execution-status filtering and sorting. Select **2–5
terminal runs** and choose **Compare selected**. Completed, stopped, failed and interrupted runs can
be inspected together; partial execution and configuration differences are flagged explicitly.
Comparison separates configuration from outcomes and never claims that correlation establishes cause.

The comparison includes request counts/latency/timeouts/retries, observed concurrency and duration,
booking/seat outcomes, payment/fault outcomes and correctness totals. Seven SVG charts show booking
success, request latency, concurrency versus bookings, payment distribution, failure categories,
retries and verification. All values come from persisted evidence. Missing values say **Unavailable**.
P99 requires at least 100 complete non-ambiguous response samples. Booking success uses observed
journeys as denominator; seat allocation uses persisted fixture seats. Labels explain units/sample sizes.

Results & Analysis and comparison pages offer **Create report preview**, **Export JSON**, **Export HTML**
and **Export PDF**. The selected verification attempt is pinned; exports do not replace it or change
completed runs. **Open saved report** shows an immutable preview with full configuration, comparisons,
findings, bounded timeline, missing-data explanations and download links. Existing exports can be
reopened from a run's results page (latest 50 shown). If no verification exists, metrics are read from
persisted state and correctness is unavailable; creating an export freezes that observation.

Install the local PDF dependency and apply the new migration before using report storage:

```powershell
python -m pip install -r backend/requirements-reports.txt
npm run migrate:test
npm run migrate:simulation
npm --prefix frontend run build
```

PDF generation requires Python with ReportLab (`backend/requirements-reports.txt` pins the tested version).
Optionally set backend `REPORT_PYTHON` to the Python executable. JSON/HTML do not require Python.
No Python server, external renderer or browser download is required by report generation.

Migration `1792900000000_export-reports.js` adds the immutable `simulation_reports` table and a run-ID
index. No historical migration or completed run is modified. The migration has been applied to the
test database. The final audit resolved the missing private simulation PostgreSQL settings,
applied this migration to simulation and development, and verified all three databases are current.
Keep PGDATABASE set to `ticket_booking_simulation` for simulation. No credentials were committed.

API summary (existing operator session/CSRF or CLI control-token authentication):

| Action | Endpoint |
| --- | --- |
| Compare | `POST /simulation/comparisons` with `{selections:[{run_id,verification_id?},...]}` |
| Generate comparison/individual report | `POST /simulation/reports` with the same selections (1–5) |
| Generate one run report | `POST /simulation/runs/:id/reports` with `{verification_id?}` |
| Retrieve immutable report | `GET /simulation/reports/:reportId` |
| Download | `GET /simulation/reports/:reportId/download?format=json`, `html` or `pdf` |
| Reopen associated reports | `GET /simulation/runs/:id/reports` |

See [API contracts](docs/FRONTEND_API_CONTRACTS.md) for response DTOs and metric definitions, and
[blueprint section 22](docs/SIMULATION_PLATFORM_BLUEPRINT.md) for architecture and validation scope.

Report generation is bounded: five runs, 20 MB source evidence/run, a 1 MB saved document, latest 100
important timeline records and ten evidence items/check. PDF contains the latest 20 timeline records/run
and caps fields at 1500 characters; JSON/HTML retain the larger bounded view. PDF uses Latin-1 fonts;
other characters are shown as explicit Unicode escapes. PDF rendering permits two concurrent processes,
with a 15-second timeout and 10 MB output limit. A busy renderer returns 429; an unavailable renderer
returns 503. Full source evidence remains in the original verification API.

Exports omit sensitive fields and redact configured secrets, escape HTML and fetch no external assets.
Access follows the existing trusted local operator model, not per-user tenancy or public sharing.
Historical peak concurrency may be unavailable because older snapshots did not record it. Unverified
previews and later exports are separate reads; saved documents never refresh. There is no statistical
significance analysis, causal inference, full-trace export, retention UI or automatic report deletion.

Historical comparison-feature validation (superseded by the final audit linked above):

| Command/check | Result |
| --- | --- |
| `npm test` | 175 tests passed, 13 suites; 41.943 s |
| `npm --prefix frontend test -- --run` | 34 tests passed, 6 files; 26.19 s |
| `npm --prefix frontend run test:browser` | 4 Chromium/PostgreSQL flows passed; 24.0 s |
| `npm --prefix frontend run build` | TypeScript and Vite build passed |
| `npm --prefix frontend run lint` | ESLint passed |
| PDF visual inspection | All pages inspected: individual 5 pages, comparison 8 pages |

The browser export flow generated and downloaded JSON, HTML and PDF from the authenticated API.
Tests used PostgreSQL application state and actual HTTP simulation execution. PDF inspection used
rendered pages, including table continuation, escaped input, evidence and event timeline layout.
