# Ticket Booking Backend Simulation Platform â€” Implementation Blueprint

The 29 December 2026 structural refactor moved the backend under `backend/`. See
[Repository structure](architecture/REPOSITORY_STRUCTURE.md) for current
installation commands and the move map. Earlier baseline descriptions record
the project state at the time of each phase.

Status: foundation, HTTP simulation engine, durable verification, replayable SSE, React dashboard, run comparison and immutable report exports implemented. Updated 12 December 2026.

**Section 23 is the current audited status and supersedes the earlier remaining-work lists.**
Section 16 records the earlier foundation delivery. Earlier sections preserve the target architecture
and original inspection; target features are not completion claims.

The platform will create real contention and failures, observe actual backend behavior,
and verify outcomes against PostgreSQL. It is an educational modular monolith, not a
commercial ticketing product. The original planning task changed only this document; implementation is detailed in sections 16–19.

## 1. Review scope and current baseline

The local working tree is the source of this review, including pending mock-provider
changes and existing hold-route/test edits. This does not assume those changes are already
committed or deployed to GitHub. No pre-existing blueprint or repository AGENTS.md was found.

| Area | Files reviewed |
| --- | --- |
| Entry points/configuration | `backend/src/index.js`, `backend/src/server.js`, `backend/src/db.js`, `package.json`, `package-lock.json`, `backend/jest.config.js`, `.gitignore`, `.env.example`, `.env.test.example` |
| Routes | `backend/src/routes/events.js`, `backend/src/routes/holds.js`, `backend/src/routes/bookings.js`, `backend/src/routes/payments.js` |
| Services/worker | `backend/src/services/bookingService.js`, `backend/src/services/holdExpirationService.js`, `backend/src/services/paymentService.js`, `backend/src/services/mockPaymentProvider.js`, `backend/src/workers/holdExpirationWorker.js` |
| Migrations | `1791625170632_create-events-and-seats.js`, `1791728011205_create-bookings-table.js`, `1791820000000_add-hold-expiration-indexes.js`, `1791900000000_add-event-pricing-and-payments.js`, `1792000000000_default-mock-payment-provider.js` |
| Tests | `backend/tests/setup.js`, `backend/tests/health.test.js`, `backend/tests/holds.test.js`, `backend/tests/bookings.test.js`, `backend/tests/bookingService.test.js`, `backend/tests/holdExpirationService.test.js`, `backend/tests/payment.test.js` |
| Scripts/docs | `backend/scripts/migrate.mjs`, `backend/scripts/list-refund-required.js`, `backend/scripts/test-concurrency.ps1`, `README.md`, `README-INTEGRATION.md` |

Generated dependencies and private environment values are not design inputs. The lockfile
root matches the manifest dependencies; no frontend package exists yet.

Baseline executed during this review: `npm test` against the configured dedicated PostgreSQL
test database: **6 suites passed, 60 tests passed, 0 snapshots, 3.273 seconds**. This includes
27 payment cases. One test deliberately expects the competing-attempt 500 and transaction
rollback; a passing suite does not mean that defect is fixed. No migrations were applied
or changed during this planning task.

## 2. Current architecture and functionality to preserve

### 2.1 Application structure

CommonJS Node.js + Express + `pg`, with `node-pg-migrate`. `backend/src/server.js` builds the application
and preserves exact raw JSON bytes for webhook verification. `backend/src/index.js` starts HTTP and
the expiration worker and handles shutdown. Tests import the app without starting workers.
`backend/src/db.js` configures a pool of at most 10 connections and a 2-second acquisition timeout.
Tests use explicit PG environment fields; development may use `DATABASE_URL`.

Event creation and seat holding currently contain transactional SQL in route handlers.
Booking cancellation/lookup and payments use services. Expiration scans candidates then
rechecks each under row locks; overlapping worker ticks are prevented within a process.
There is no simulation engine, frontend, SSE stream, durable audit trail or run history.

### 2.2 Existing API contract

| Endpoint | Behavior to preserve |
| --- | --- |
| `GET /health`, `GET /health/db` | Process health and actual database name |
| `POST /events`, `GET /events` | Transactional event/seat creation and database prices |
| `POST /seats/:seatId/hold` | Five-minute hold; 201 acquisition, 409 contention; safe stale-booking expiration before re-hold |
| `GET /bookings/:bookingId` | Booking, event and seat details |
| `POST /bookings/:bookingId/cancel` | Pending cancellation and seat release; confirmed cancellation rejected |
| `POST /payments/bookings/:bookingId/payments` | Database-derived INR amount; required idempotency key; 201 new, 200 replay, 202 initiating |
| `GET /payments/:paymentId` | Persisted payment state |
| `POST /payments/:paymentId/simulate` | Guarded immediate SUCCESS/FAILURE generation and local processing |
| `POST /payments/webhooks/mock` | Exact-body HMAC verification and transactional processing |

The refund queue script only lists records. The PowerShell concurrency script sends real
hold HTTP requests, checks the test database and summarizes response codes. It lacks a
coordinated arrival schedule, durable history, latency analysis and final-state verification.

### 2.3 State machines and constraints

- Seat: `AVAILABLE -> HELD -> BOOKED`; cancellation/expiration releases a held seat.
- Booking: `PENDING -> CONFIRMED | EXPIRED | CANCELLED`.
- Payment: `INITIATING -> PENDING -> SUCCEEDED | FAILED`; unusable captures become
  `REFUND_REQUIRED`. Schema permits `REFUNDED`, but no refund workflow is implemented.
- Mutations lock **seat -> booking -> payment**, use PostgreSQL time, and commit related
  changes atomically. Expiration/re-hold must never release somebody else's new hold.
- Seat number is unique within an event. Check constraints enforce states and require
  seat hold timestamps exactly when status is HELD.
- Partial unique indexes enforce one PENDING booking per seat and one
  INITIATING/PENDING/SUCCEEDED/REFUND_REQUIRED payment per booking.
- Idempotency keys, provider orders/payments, and webhook event IDs are unique.
- Amounts are positive integer paise; currency is constrained to INR.
- Event deduplication and payment/booking changes share a transaction; rollback permits retry.
- Booking confirmation requires a verified payment event on the application HTTP path.

Preserve meaningful PostgreSQL tests, current APIs, database-derived prices, lock order and
late-capture safeguards. Do not add a public confirmation endpoint or use simulation to
bypass services. Historical migrations remain immutable.

## 3. Mock provider review and gaps

### 3.1 Working implementation

`mockPaymentProvider.js` creates UUID orders and SUCCESS/FAILURE events without database or
network access. HMAC-SHA256 covers the complete event, including its ID; signature/token
checks use constant-time comparison. Each generated event gets a new UUID; the payment ID
is derived from its order. The service loads stored price/order data, generates the event,
and enters `receivePaymentEvent`, the same verifier used by the HTTP webhook.

The testing endpoint is opt-in, token-protected and disabled in production. Legacy provider
rows remain readable but cannot be simulated. No live gateway implementation remains;
historical migration and rollback literals preserve compatibility.

### 3.2 Findings and planned treatment

| Finding | Consequence | Planned correction |
| --- | --- | --- |
| Failed A, retry B, then capture A violates the active-payment index | HTTP 500; capture accounting rolls back | Explicit payment constraint correction before advanced scenarios; section 7 |
| No durable provider ledger/request key | Cannot recover accepted orders after response loss; stranded INITIATING possible | Provider-owned persistence and idempotent lookup |
| Any order-creation exception marks INITIATING failed | Future timeouts could incorrectly imply definite rejection | Separate definite rejection from unknown acceptance |
| Immediate simulation processes events in-process | Does not exercise HTTP delivery failure | Retain compatibility endpoint; runner uses actual signed webhook HTTP |
| Every simulation call generates a new event ID | Calling twice is not exact duplicate delivery | Persist and redeliver identical signed bytes |
| Outcomes are not frozen per order | Repeated calls can contradict earlier outcomes without a script | Persist fixed outcome; contradictory notifications require explicit advanced script |
| Dedupe table lacks payload hash/correlation/decision | Cannot distinguish changed payload under same event ID; little investigation evidence | Add nullable metadata; separate delivery attempts from committed decisions |
| Mismatched events consume their IDs and return 200 | HTTP acceptance does not imply payment acceptance | Preserve explicit mismatch decision; corrected payload uses a new ID |
| Failure after success reports `payment_failed` despite unchanged state | UI could falsely show a downgrade | Add decision/resulting-state metadata; committed facts drive state |
| Internal `confirmBookingTransaction` bypasses payment and duplicates confirmation SQL | Future callers could violate payment-backed confirmation | Restrict application confirmation to verified payment processing; deliberately adapt helper tests |
| No seat-list API | HTTP-only runner cannot discover generated seat IDs | Add paginated seat discovery; never guess sequences |
| Hold acquisition is not idempotent | A lost hold response cannot be safely recovered by blind retry | Optional hold idempotency and operation lookup before response-loss scenarios |
| Business SQL in event/hold routes | Harder to instrument consistently | Small service extraction preserving behavior |
| No run scope, scheduler, audit log, results or SSE | UI counters cannot prove correctness | Add isolated control, execution, observation and verification modules |
| Some JS-safe values exceed PostgreSQL INTEGER/string bounds | Malformed requests may return database errors/500 | Align validators with schema and normalize parser errors |
| No DB statement/lock deadlines or structured tracing | Drain can hang; contention is hard to explain | Bounded deadlines and measured request/SQL correlation |
| Expiration assumes consistent booking/seat timestamps | Inconsistent data may be released incorrectly | Preserve shared expiry writes; detect drift as an invariant violation |
| No unique CONFIRMED-booking-per-seat index | Guarantee depends on application locks/state | Audit first, then add a confirmed-booking partial unique index |
| Old `README-INTEGRATION.md` suggests renaming migration timestamps | Conflicts with immutable migration policy | Replace obsolete patch instructions in a later documentation change |
| Simulation token does not authorize ordinary booking APIs | Shared instance could be contaminated | Dedicated local instance and trusted run-scoped capabilities |

The same-key/different-booking race can return generic active-attempt conflict in one catch
path; preserve 409 while making the error code accurate. Pool size and a shared event loop
are real experiment limits: this is not a calibrated production benchmark.

## 4. Proposed architecture and isolation

### 4.1 Modular monolith

One repository, one Express application, one PostgreSQL installation. The simulation profile
runs that application against **`ticket_booking_simulation`** on a separate local port from
optional normal development. Run management, scheduler, provider, verifier and SSE publisher
are modules in the same process. This is another profile/instance of the monolith, not a
simulator microservice. No Redis, broker, Kafka, Kubernetes or additional infrastructure.

```mermaid
flowchart LR
  UI[React + TypeScript] -->|control HTTP| MANAGER[Run manager]
  MANAGER --> RUNNER[Virtual-user scheduler]
  RUNNER -->|real loopback HTTP| API[Express application APIs]
  API --> SERVICES[Domain services and row locks]
  SERVICES --> DB[(Application tables)]
  SERVICES --> PROVIDER[Mock provider]
  PROVIDER --> LEDGER[(Provider orders and events)]
  LEDGER --> DELIVERY[Delivery scheduler]
  DELIVERY -->|signed HTTP webhook| API
  SERVICES --> OUTBOX[(Transactional outbox)]
  OUTBOX --> STREAM[Durable SSE publisher]
  STREAM --> UI
  VERIFY[Read-only verifier] --> DB
  VERIFY --> LEDGER
  VERIFY --> RESULTS[(Persisted reports)]
  RESULTS --> UI
```

Proposed incremental organization:

```text
config/                       validated application/simulation profiles
services/                     existing services; extracted event/hold services
simulation/
  routes.js                   controls and investigation reads
  runService.js               lifecycle, immutable configuration snapshots
  runner.js                   bounded virtual-user execution
  httpClient.js               HTTP deadlines and retry classification
  scenarioSchema.js           versioned validation and presets
  deterministic.js            seeded decisions independent of completion order
  requestContext.js           validated run/user/action capabilities
  recorder.js                 request observations and control events
  scheduler.js                persistent due actions/delivery leases
  verifier.js                 read-only invariant queries and reports
  recovery.js                 interrupted runs and stale attempts
services/mockProviderStore.js  provider-only persistence
observability/                transactional outbox and SSE publication
frontend/                     React + TypeScript; separate package/lockfile
```

Keep the backend CommonJS; a full TypeScript conversion is unnecessary. The runner may write
its own metadata but cannot import domain mutation services or execute SQL against booking,
seat or payment tables. Fixture creation also uses `POST /events`. Only the verifier reads
application data directly. Scoped maintenance deletion is distinct from simulated outcomes.

### 4.2 Isolation and access

- Add `.env.simulation.example`, explicit simulation start/migrate commands and one validated
  configuration loader before pool imports. Prevent `.env` from overriding the chosen profile.
- Check both resolved configuration and `SELECT current_database()`. Interactive simulation
  refuses `ticket_booking` and `ticket_booking_test`. Prefer a PostgreSQL role restricted to
  the simulation database on the existing server.
- Automated engine integration tests use the dedicated test database under an explicit test
  profile; they must not share the interactive database or concurrently run the manual script.
- Default controls off. Production refuses simulation-enabled startup, mounts no control
  routes, and starts no simulation workers; service guards provide defense in depth.
- Bind to loopback by default. Derive the runner target from the listening server address;
  scenario JSON cannot supply arbitrary URLs. Do not introduce an arbitrary HTTP load generator.
- Frontend controls use a local operator session: HttpOnly SameSite cookie and Origin/CSRF
  checks. Provider signing secrets and internal runner tokens remain server-side. SSE uses
  same-origin cookies, never tokens in query strings.
- Issue run capabilities to the runner. Validate run/user/action and entity membership; a
  client-provided run header is not authorization. Derive booking/payment membership through
  seat and event relationships, including background work and requests without tracing headers.
- Scope events at creation. Reject cross-run entity access and unscoped writes during runs.
  Start with one active run per instance, enforced in PostgreSQL as well as the manager.

## 5. Backend modification plan

1. Extract event/hold services without changing existing endpoints or responses. Add stable
   machine-readable error codes/request IDs while preserving current fields.
2. Add seat discovery and paginated investigation reads. These are read-only projections,
   not database mutation backdoors.
3. Keep normal holds at five minutes. For trusted simulation runs only, derive a bounded hold
   duration from saved configuration, not a public body override. Compute one database expiry
   and write it to both seat and booking. Running scenarios use real time, not global fake timers.
4. Add optional idempotency to hold and event creation. Store scope/key, fingerprint and resulting
   entity/response atomically. Same key/different input returns 409. Existing callers without
   keys retain their behavior. Add a guarded operation lookup for recovery after response loss.
5. Propagate validated run/user/action/request IDs. Workers derive scope from persisted entities.
   Instrument real committed transitions in the same transaction as mutations.
6. Improve provider acceptance/error classification and lookup before adding timeout controls.
   Provider calls remain outside booking transactions and use stable provider request keys.
7. Add reconciliation as a domain workflow with normal locks and verified events. The simulator
   invokes it through HTTP; it cannot overwrite statuses to satisfy an expected result.
8. Add explicit start/stop/drain for new workers. Keep importing `backend/src/server.js` free of background
   timers. Configure bounded request, statement and lock deadlines with clear error classification.

## 6. Simulation engine and scenario model

### 6.1 Virtual users

Each user is an asynchronous state machine, not a browser or thread:
`SCHEDULED -> ACQUIRING -> HELD -> PAYING -> OBSERVING -> DONE`, with explicit conflict,
cancellation, abandonment, timeout, retry-exhaustion and interruption alternatives.

Create fixtures through HTTP, list seat IDs, then release users according to burst or ramp
arrivals. Use a bounded async pool and HTTP in-flight cap, not an unbounded Promise.all.
Persist logical actions, due times, attempt numbers and retry decisions. Record scheduled
versus actual start, end, duration and launch lag so scheduler overload is visible.

Seat strategies: same-seat contention, round-robin and seeded uniform initially; hot-seat
distributions later. Use synthetic emails such as `run.<id>.user.17@example.test`.
The runner reads IDs from responses; it never guesses auto-increment sequences.

A versioned seeded PRNG selects inputs by `(seed, userIndex, action, attemptIndex)`, avoiding
global random consumption driven by completion order. Save resolved decisions and algorithm
version. A seed reproduces inputs and intended schedules, **not UUIDs, race winners, exact
latencies, OS scheduling or database lock interleavings**.

Timeout means no observed response, not rollback. Keep transport and application outcomes
separate. Retry a logical action with the same idempotency key; use a new payment key only
after verified failure and an explicit new attempt. Poll after 202. Hold-response-loss
scenarios require hold idempotency/operation lookup first. Retry selected network/5xx/429
errors with capped deterministic backoff, never blindly retry invalid input or same-seat 409.
A scenario may explicitly select another seat after conflict. All retries consume a budget.

### 6.2 Versioned configuration

Illustrative final configuration; unsupported fields must be rejected until their phase ships:

```json
{
  "schemaVersion": 1,
  "name": "Twenty users competing for one seat",
  "seed": "contention-demo-01",
  "fixture": { "capacity": 1, "pricePaise": 10000, "holdDurationMs": 10000 },
  "users": {
    "count": 20,
    "concurrency": 20,
    "arrival": { "kind": "burst", "spreadMs": 0 }
  },
  "seatSelection": { "kind": "sameSeat", "seatIndex": 0 },
  "behavior": { "afterHold": "pay", "thinkTimeMs": { "min": 0, "max": 0 } },
  "http": { "timeoutMs": 3000, "maxAttempts": 2, "backoffMs": 200 },
  "payment": {
    "outcome": { "kind": "fixed", "value": "SUCCESS" },
    "processingDelayMs": { "min": 0, "max": 0 },
    "orderResponse": "normal",
    "webhook": { "delayMs": 0, "duplicateCopies": 0, "retryMaxAttempts": 3 }
  },
  "execution": { "maxDurationMs": 60000, "drainTimeoutMs": 20000 },
  "expectations": { "maxConfirmedBookings": 1, "requireSettled": true }
}
```

Support fixed SUCCESS/FAILURE first. Later add seeded probability (finite 0â€“1), processing
delays, rejected creation, accepted-request response loss, and explicit ordered notification
scripts. Distinguish provider capture time from delivery time. Fixed and scripted modes are
mutually exclusive. Duplicate copies redeliver one event; they do not regenerate its ID.
Named injection points: `before_accept`, `after_accept_before_response`, `before_delivery`,
`after_commit_before_ack`. Failure modes must state which component actually observed what.

Validate server-side and mirror in UI. Reject unknown fields, non-finite numbers, unsafe
integers, negative durations and impossible references. Proposed starting ceilings: 1â€“1,000
users, 1â€“100 concurrency, 1â€“1,000 seats, 10,000 HTTP attempts/deliveries, 10-minute execution
and 2-minute maximum drain. These are configurable server caps, not throughput promises.
Prices remain within PostgreSQL INTEGER bounds. Show worst-case request/duration estimates.
Expectations are assertions, never instructions to force database outcomes.

### 6.3 Run lifecycle

`CREATED -> PREPARING -> RUNNING -> DRAINING -> VERIFYING -> COMPLETED`.
Stop: `PREPARING/RUNNING -> STOPPING -> DRAINING -> VERIFYING -> STOPPED`.
Failures record FAILED; restart after process death marks unfinished execution INTERRUPTED.
Execution status and verification verdict are independent: COMPLETED may still have FAIL.

Start uses an idempotent compare-and-set transaction. Stop prevents new actions, lets
in-flight requests drain for a bounded interval, and records unknown outcomes. It cannot
undo committed bookings. Do not implicitly cancel every held booking on stop: that changes
the experiment. Accepted provider notifications drain within the window; intentionally
unresolved deliveries are reported as incomplete.

A heartbeat and fenced executor token prevent competing run owners. Initially do not resume
virtual-user scripts automatically after a crash. Reclaim expired delivery leases safely,
mark execution interrupted, and offer explicit reconciliation/verification. Never blindly
replay a non-idempotent action. Persist progress and stop workers before closing pools.

## 7. Payment correctness and recovery prerequisites

### 7.1 Durable mock provider

Add provider-owned order/event storage behind a module that cannot update seats, bookings
or local payment states. It uses the same PostgreSQL server but a separate transaction from
application order persistence: combining them would hide the response-loss failure boundary.

Create/replay one provider order per stable request key. Persist immutable amount/currency,
chosen outcome and signed notification bytes. Lookup by request key recovers acceptance after
a lost response. Provider records must be representable before local `provider_order_id`
is written; do not require a linkage that makes orphan acceptance impossible to demonstrate.

The delivery scheduler sends actual HTTP to `/payments/webhooks/mock`. Persist due time,
copy/attempt identity, lease, status, HTTP response/outcome and transport errors. Claim work
in a short transaction, release the connection, then send HTTP. Retry exact bytes/event IDs.
A crash after delivery but before acknowledgment produces a duplicate, handled by consumer
idempotency. Do not claim exactly-once transport.

The immediate `/simulate` endpoint remains compatible for local manual use, but the run
engine must use scheduled signed HTTP delivery. Controls select provider behavior, never
desired booking state. Basic outcome per order is immutable; advanced contradictory event
scripts are explicit and separately tested.

### 7.2 Competing capture defect â€” explicit schema decision

The current payment index combines active attempts with captured/refund-required money.
Failed A followed by pending B prevents A from becoming even REFUND_REQUIRED. Dropping
the index without replacement, discarding A's capture, or falsely failing B is incorrect.

Proposed correction, implemented as a distinct reviewed migration/test phase:

- Add a payment guard keyed by booking ID with one selected attempt and an optional fulfilled
  payment reference. Composite foreign keys enforce booking/attempt correlation.
- Lock seat, booking, guard, then payment rows in ascending ID order; update all affected
  paths consistently. Instrumentation/publication must not introduce reverse lock dependencies.
- Install separate partial unique indexes for INITIATING/PENDING attempts and SUCCEEDED
  payments per booking. Preserve idempotency/provider-reference uniqueness.
- Persist unique provider captures and refund obligations. Multiple captures may require
  refunds, but only the selected eligible attempt can fulfill a booking once.
- If old A captures after B is selected, mark A REFUND_REQUIRED and leave B's real state
  intact. If already fulfilled, another genuine capture requires refund. Duplicate capture
  delivery reuses its obligation; it cannot create another refund liability.
- Block creation on expired/cancelled/confirmed bookings and unresolved selected attempts.
  Preserve conservative ordinary single-attempt refund behavior.
- Audit/backfill guards from unambiguous existing rows; abort on anomalies instead of silently
  repairing them. Install replacement constraints before removing the overly broad index in
  the coordinated release. Do not edit historical migrations.

This deliberately corrects the domain constraint, not merely simplifies the mock. It permits
accurate refund accounting while preserving one selected active attempt and one successful
fulfillment. Existing status names remain. Replace the test expecting 500 with assertions
for durable refund accounting and an unchanged competing attempt. Do not enable advanced
out-of-order scenarios before this phase passes.

### 7.3 Reconciliation

For stale INITIATING, query provider request identity: attach an accepted order, mark failure
only on definite rejection/non-acceptance, or retain unresolved state with retry metadata.
Elapsed time alone is not proof of failure. For captured-but-unapplied events, replay the
original signed notification through HTTP. Never invent a capture from local PENDING state.

Record recovery actions and decisions. Verification remains read-only; separately requested
recovery produces report revision N+1 with before/after evidence. Mock refund execution can
be a later optional feature; a documented REFUND_REQUIRED obligation is already meaningful.

## 8. Database plan and migrations

Add migrations after the current latest timestamp; never rename/edit applied files. Use
nullable historical fields when backfill cannot be proven. Preserve business deletion FKs.

| New table/change | Essential fields/constraints | Delivery phase |
| --- | --- | --- |
| `simulation_runs` | UUID, immutable config/seed/version, lifecycle/version, executor fence/heartbeat, limits/timestamps, finish reason; unique active-instance slot | Foundation |
| `events.simulation_run_id` | Nullable indexed FK; unique non-null run ID for one fixture event per run initially | Foundation |
| `simulation_users` | Run + user ordinal unique, synthetic identity, planned decisions and final reason | Runner |
| `simulation_actions` | Unique run/user/logical-action identity, request key/hash, kind, due time, state, retry budget, lease/version | Runner |
| `simulation_request_attempts` | Action + attempt unique, request ID, method/path, transport/HTTP outcome, entity IDs, timings; redacted | Runner |
| `operation_idempotency` | Operation scope + key unique, fingerprint, entity/response; atomic with hold/event creation | Foundation/recovery |
| `domain_event_outbox` | UUID, run/entity/request correlation, type/schema version, before/after states, DB time, publication marker | Instrumentation |
| `simulation_stream_events` | Run + published sequence PK, unique source-event ID, type/payload/published time | Instrumentation |
| `simulation_results` | Run + revision unique, snapshot time/watermark, verifier version, verdict, metrics/invariant details and incomplete reasons | Verification |
| `mock_provider_orders` | Unique request key/order ID, immutable price/currency, selected behavior, accepted/outcome time, run scope | Provider recovery |
| `mock_provider_events` | Unique event ID, immutable bytes/hash, local order reference, type, signing-key version; provider-order FK added with the durable ledger | Basic delivery in phase 3; extended in phase 5 |
| `mock_webhook_deliveries` | Event/copy/attempt identity, due time, lease, status and response/error | Basic delivery in phase 3 |
| `payment_webhook_events` additions | Nullable payment/run correlation, payload hash, processing decision/resulting state; existing PK retained | Instrumentation/recovery |
| Payment guard/capture/refund records | Selected attempt and fulfillment constraints; unique provider capture/refund references | Correctness prerequisite |
| Confirmed booking index | Unique seat where booking CONFIRMED, after existing-data audit | Correctness prerequisite |

Index due work on `(state,due_at)`, request history on `(run_id,started_at,id)` and stream
reads on `(run_id,sequence)`. Scope bookings/payments through their seat/event relationships
rather than introducing redundant writable ownership columns. Validate denormalized run
correlation in observations. Provider signatures/secrets are not exposed through public reads.

Phase 3 persists generated events and their HTTP delivery attempts even before the full
provider acceptance ledger exists. Phase 5 adds provider-order identity/lookup and backfills
eligible event references without treating missing historical acceptance evidence as known.
The verifier uses the evidence available in each capability version; it cannot certify
accepted-request recovery until the durable ledger has been implemented.

Cleanup accepts only terminal runs in the approved simulation database with no pending work.
Delete scoped dependent observations/provider records and payments before bookings/seats/event;
never use unrestricted TRUNCATE. Preserve summary/config or an explicit purged tombstone.
Retention cannot remove active-run evidence. Do not relabel or delete legacy provider rows.

## 9. API endpoint contracts

Existing application routes stay compatible. Add `code`, `request_id` and resulting-state
fields where useful without removing current response keys. New controls use `/simulation`
and are disabled outside the simulation/test profile. All list endpoints use bounded limits.

| Method/path | Request | Response and semantics |
| --- | --- | --- |
| `GET /events/:eventId/seats?afterId=&limit=` | Run capability in simulation mode | 200 `{seats:[{id,seat_number,status,hold_expires_at}],nextCursor}`; 404 missing event |
| `GET /simulation/capabilities` | Operator session | Schema/version, available fault modes, ceilings, profile identity; no secrets |
| `POST /simulation/scenarios/validate` | `{config}` | 200 normalized config/estimates/warnings; 422 `{errors:[{path,code,message}]}` |
| `POST /simulation/runs` | `{config}`, `Idempotency-Key` | 201 `{run}` in CREATED; same key/hash replays; changed input 409 |
| `GET /simulation/runs?cursor=&limit=` | Operator session | Paginated summaries |
| `POST /simulation/runs/:id/start` | Empty body, idempotency key | 202 `{run_id,status}`; repeat returns current state; capacity/lifecycle conflict 409 |
| `POST /simulation/runs/:id/stop` | `{reason}` | 202 stopping/draining; repeated terminal stop returns current state; never deletes data |
| `GET /simulation/runs/:id` | â€” | Immutable config, lifecycle, provisional counters, snapshot cursor/completeness flags |
| `GET /simulation/runs/:id/events` | `Last-Event-ID` or non-secret `after` cursor | Durable SSE stream, section 10 |
| `GET /simulation/runs/:id/results?revision=` | â€” | 200 immutable report; 202 `{status:"not_ready"}` before first verification |
| `GET /simulation/runs/:id/requests` | Cursor, user/action/status filters | Redacted paginated HTTP attempts |
| `GET /simulation/runs/:id/entities/:kind` | Allowlist: seats/bookings/payments/provider-events | Scoped persisted entity records and timeline links |
| `GET /simulation/runs/:id/operations/:operationId` | Runner capability or operator session | Committed operation/entity reference or pending/unknown classification; no inferred failure |
| `POST /simulation/runs/:id/verify` | Empty body | 202 verification job; only terminal/drained runs; domain data remains read-only |
| `POST /simulation/runs/:id/reconcile` | Bounded allowlisted recovery mode | 202 recovery job; terminal run only; creates new evidence/report revision |
| `POST /simulation/runs/:id/provider-events` | `{payment_id,scriptStepId}` and internal capability | 202 scheduled event references; behavior from saved config and price/order from server |
| `DELETE /simulation/runs/:id/data` | Explicit terminal-run cleanup | 202; 409 active/pending work; retain summary/tombstone |

For creation, send the complete section 6 configuration as `{ "config": ... }` with an
idempotency key. Start returns immediately, before virtual users finish. The UI obtains
a snapshot, opens SSE, and later fetches the verification report. Example start response:

```json
{"run_id":"9e909b60-c69e-4192-a17b-113999e6f469","status":"PREPARING"}
```

New controls return 401/403 for session/scope failures, 404 for disabled or missing resources,
409 for lifecycle conflicts, 422 for invalid config and 429 for resource limits. Webhook HMAC
is required independently of run/session authorization. The provider-events endpoint selects
a configured behavior step, not an arbitrary booking status, amount or currency.

## 10. Backend instrumentation and SSE

### 10.1 Separate intent, observation and committed facts

1. Intent: planned user actions/provider decisions from the engine.
2. Observation: actual HTTP starts, responses, timeouts and delivery attempts.
3. Committed fact: a domain transition recorded with its PostgreSQL transaction.

Example committed fact:

```json
{
  "schemaVersion": 1,
  "sourceEventId": "uuid",
  "runId": "uuid",
  "type": "booking.confirmed",
  "source": "application",
  "requestId": "uuid",
  "virtualUserId": "17",
  "entity": { "kind": "booking", "id": 42 },
  "occurredAt": "2026-12-10T10:00:00.000Z",
  "data": { "from": "PENDING", "to": "CONFIRMED", "paymentId": 73 }
}
```

Event types include `hold.acquired/rejected/expired`, `booking.cancelled/confirmed`,
`payment.order_created/failed/captured/refund_required`, `webhook.duplicate/rejected`,
`request.completed`, `run.state_changed` and `verification.completed`. A transport timeout
is not a payment failure. Failed requests/rolled-back transactions may have request evidence
but never a committed confirmation fact. Rejected-event observations are distinct from
the accepted-event dedupe table. Collect SQL duration/lock-wait data only when measured;
do not invent lock events from HTTP status codes. Redact emails, tokens and signatures.

### 10.2 Commit-safe publication

Write domain outbox facts inside the mutation transaction. A publisher reads only committed
rows and writes the durable stream in a separate short transaction. Do not use an outbox
BIGSERIAL directly as the SSE cursor: two transactions can allocate IDs then commit in the
opposite order, causing reconnecting readers to miss the later commit with a lower ID.

Use one fenced publisher per instance and a per-run stream counter allocated under a lock
during publication. Source-event uniqueness prevents double publication. Cursor order is
**publication order**, not a claim of global commit order. Preserve entity versions and
request correlation to explain causality. Publisher transactions hold no seat/booking locks;
domain transactions never wait on stream-counter locks or SSE clients.

SSE uses `text/event-stream`, no-cache headers, named events and `id: <run-id>:<sequence>`.
Heartbeat comments about every 15 seconds keep connections alive. Reconnect replays durable
rows after the cursor; clients deduplicate by sequence. Continuously read the durable log
instead of switching to an unsynchronized in-memory subscription. An EventEmitter can wake
a poller but is not authoritative storage.

Return an initial snapshot/watermark and entity versions. Older replay must not regress a
newer snapshot; refresh persisted state when uncertain. Foreign/invalid cursors return 400.
Expired cursors trigger a reset/new snapshot rather than silently omitting history. Bound
pages and client buffers, disconnect slow consumers and let them replay; never block commits.
Display connected/reconnecting/stale status explicitly. Do not count replayed events twice.

## 11. React + TypeScript frontend

Use a small separate frontend package, development proxy and same-origin local static build.
Server runtime validation is authoritative; typed DTOs/schema versions align the frontend.
The frontend cannot fabricate seat availability, successful payments or confirmed bookings.

| Page | Components and responsibilities |
| --- | --- |
| Scenario configuration | Presets, seed/config editor, bounded concurrency/arrival controls, payment behavior editor, server validation and request-budget estimate |
| Live run monitor | Start/stop status, connection banner, provisional metrics, latency/launch-lag charts, user table, seat grid and filtered event timeline |
| Results | Execution status versus PASS/FAIL/INCONCLUSIVE, persisted counts, invariant violations, unresolved actions and report revisions |
| Entity investigation | Booking/seat/payment details, provider event/delivery attempts, correlated requests and before/after transitions |
| Run history | Filter/search, compare seed/config/results, rerun as a new run and scoped cleanup |

Reusable components: ScenarioForm, ValidationSummary, RunStatus, RunControls, MetricCard,
SeatGrid, VirtualUserTable, EventTimeline, RequestDetail, PaymentTimeline, InvariantTable,
ConnectionStatus and ReportExport. Virtualize large lists, paginate history and cap chart
samples. Label live counters provisional. Only the verifier supplies correctness verdicts.
Use labels/icons as well as color; expose timing/seed limits. No customer checkout, account
management or production ticketing frontend is part of this platform.

## 12. Result storage and correctness verification

### 12.1 Establishing the final snapshot

User scripts finishing is not run completion. Drain tracked HTTP requests and provider
deliveries, account for expiration-worker transactions, and wait for hold expiry when the
scenario requires settled holds. At the deadline, list pending requests/events/holds and
unknown acceptances explicitly; unexplained work yields INCONCLUSIVE, not an invented pass.

Close run mutation admission after drain. Provider/expiration workers participate in the
same barrier and in-flight accounting. Already admitted operations may finish. Record a
cutoff, publish outstanding facts, then run all invariant queries in one short **REPEATABLE
READ, read-only transaction**. Save the resulting immutable report after collecting the
snapshot. Never hold a DB transaction open while waiting for network work. A provisional
snapshot can be taken earlier with a clear as-of timestamp.

STOPPED/INTERRUPTED runs remain inspectable without claiming settlement. Explicit recovery
reopens controlled admission and produces revision N+1; it never silently rewrites the old
report. Reading/verification cannot itself repair bookings or set expected outcomes.

### 12.2 Invariants

| Check | Persisted evidence / interpretation |
| --- | --- |
| No double booking | At most one confirmed booking per seat; confirmed seat count no greater than capacity |
| Booking/seat agreement | Confirmed bookings reference BOOKED seats; every BOOKED seat has exactly one confirmed booking |
| Hold agreement | HELD seat has one PENDING booking and matching expiry; settled runs have no overdue holds |
| Payment-backed confirmation | Exactly one applied verified capture for each confirmed booking at its database price/currency |
| Idempotency | One entity/provider order per logical key despite multiple HTTP attempts |
| Provider correlation | Local order/payment references match provider identity, amount, currency and run |
| Duplicate protection | One committed application/decision per event identity, even with multiple deliveries |
| Capture accounting | Every authoritative capture is applied, refunded or represented by a refund obligation; no lost captures |
| Late-capture safety | Expired/cancelled bookings stay unconfirmed; a different booking's new hold is not released |
| Isolation | All run entities/actions belong to its fixture; target is the approved simulation database |
| Completeness | No unexplained in-flight action, unknown acceptance, unaccounted capture or required pending event |
| Event truthfulness | State/audit versions agree; no rolled-back transaction supplies committed success evidence |

Store expected predicate, observed values, verdict and violating entity IDs for each check.
REFUND_REQUIRED can be the correct result of a late-capture experiment. Intended payment
failure differs from invariant failure. An intentionally lost notification may explain an
unsettled payment, but cannot be mislabeled complete settlement. Store scenario-expectation
checks separately from safety invariants and completeness.

Metrics: requested/launched/completed users, HTTP outcomes per endpoint, logical actions vs
retries, state counts, unique captures, refund amounts, webhook copies/retries/duplicates,
unresolved actions, elapsed time and throughput. Keep request p50/p95/p99, launch lag and
end-to-end user duration separate and label population/sample size. Bounded aggregates plus
paginated raw attempts support investigation. Reports include immutable seed/config, app
revision and dirty flag, schema/verifier versions and worker/runtime settings.

## 13. Testing strategy

Keep meaningful PostgreSQL-backed tests. Unit tests are suitable for configuration, PRNG
and scheduler decisions; they cannot establish booking/payment consistency.

- Compatibility: current endpoints, locks, state transitions, signatures and existing tests
  remain green. Replace only explicitly defective expectations with documented new assertions.
- Migrations: clean install and upgrade with legacy rows; anomaly detection; replacement
  constraints prevent concurrent active/successful attempts while allowing real refunds.
  Verify data preservation and explicitly document rollback limits.
- Real network: start the app on an ephemeral loopback port with a guarded test profile;
  engine users and webhook delivery use HTTP. Test fixtures may use SQL, but the runner cannot.
- Concurrency: many users/one seat, mixed seats, capture/cancellation/expiration races,
  same-key initiation, old capture after retry and simultaneous duplicate delivery. Assert
  allowed outcomes/invariants, not a specific winning user.
- Ambiguity/recovery: accepted order with response lost; crash before local linkage;
  webhook committed with ACK lost; leased-job restart; stop during HTTP; exhausted budgets.
- Instrumentation: rollback emits no fact; reversed transaction commit order loses no SSE
  event; reconnect, retained-history reset, dedupe and backpressure all work.
- Isolation: wrong DB/target/profile, forged headers, cross-run access, production guards,
  absent sessions/tokens and secret redaction. Reject arbitrary non-loopback targets.
- Verifier: consistent and deliberately corrupt fixtures; coherent snapshot; distinguish
  FAIL from INCONCLUSIVE; recovery generates a new immutable revision.
- Frontend: schema/capability validation, disabled controls, stale banner, replay dedupe,
  persisted refresh; browser smoke test from scenario configuration to verified results.
- Resource bounds: pool/timer cleanup, bounded buffers, stop deadlines, and no background
  worker leakage across tests. Record local load limits rather than asserting universal speed.

Keep the test database guard. Do not run the manual concurrency script against the automated
test database during tests. A future smoke script uses a scoped run on the simulation profile.
No external gateway or new infrastructure is needed for any of this coverage.

## 14. Implementation order, dependencies and acceptance gates

| Phase | Work | Dependencies | Acceptance gate |
| --- | --- | --- | --- |
| 0. Baseline/contract cleanup | Small event/hold service extraction, validation, internal confirmation boundary, outdated docs | Blueprint | Existing APIs preserved; tests green; no application confirmation bypass |
| 1. Isolation/run foundation | Simulation profile/DB guard, production disablement, config/run schema, capabilities, seat discovery, hold/fixture idempotency | 0 | Wrong database/run rejected; HTTP fixtures discoverable; duplicate start has one execution |
| 2. Evidence/verifier | Correlation, transactional outbox, publication sequence, read-only invariant queries/report revisions | 1 | Rollback truth and cursor-order tests pass; deliberate inconsistencies detected |
| 3. Minimal HTTP engine | Bounded users, burst/ramp/seat strategies, fixed outcomes, actual signed HTTP delivery, stop/drain | 1, 2 | Headless contention/success/failure runs have DB-verified reports; runner has no domain SQL |
| 4. SSE/React investigation | Configuration, monitor, results/history, entity timelines, reconnect/backpressure | 2, 3 | End-to-end UI shows persisted outcomes and survives reconnect |
| 5. Payment recovery prerequisites | Durable provider lookup, unknown acceptance, competing-attempt guard/capture correction, reconciliation | 0â€“3 | Old 500 defect replaced by correct refund accounting; crash/response-loss tests pass |
| 6. Configurable faults | Seeded probability, delays/timeouts, response loss, duplicate/delayed/out-of-order events and delivery failures | 5; UI extends 4 | Each capability has a named injection point, bounded execution and verified accounting |
| 7. Reproducibility/polish | Presets, compare/export, interruption/recovery UX, retention/cleanup and documentation | 4â€“6 | Honest seed limits, bounded resources and full regression/network/UI coverage |

Phase 3 is the first useful headless simulation platform; phase 4 adds observation UI.
Phase 5 can precede UI work if backend correctness is the priority. Phases 5â€“6 are required
before advertising ambiguous or out-of-order outcomes. Each phase should be a small,
reviewable change with its own necessary migrations and measured test evidence.

Recommended first implementation task: phase 0 followed by run isolation/profile foundation.
Keep advanced configuration controls unavailable until prerequisites are implemented.

## 15. Non-goals and chosen defaults

No microservices, Kafka, Redis, Kubernetes, broker, real gateway/money, customer accounts,
ticket-delivery product or virtual browser fleet. PostgreSQL outbox/due-work tables provide
local durability without separate infrastructure. The UI configures experiments and displays
evidence; it never invents a successful booking.

Chosen defaults: dedicated simulation database, one active run, HTTP-only virtual users and
webhooks, real database time, seeded inputs rather than deterministic races, persistent
committed facts, read-only verification and explicit recovery. These are proposed features;
the current mock provider does not already implement the advanced controls described here.

## 16. Implemented foundation — 10 December 2026

This section supersedes earlier findings that provider persistence and the competing-capture
correction are unimplemented. Other sections remain the architectural target; this delivery
does not include an engine, frontend, SSE publisher or correctness-report verifier.

### 16.1 Database/run boundary and lifecycle

`backend/src/config/runtime.js` resolves development/test/simulation profiles before pool construction.
Simulation requires exactly `ticket_booking_simulation`, agrees with any DATABASE_URL,
forbids production and checks actual `current_database()`. Development refuses reserved
test/simulation databases. `backend/src/server.js` verifies imported app instances before data access;
`backend/src/index.js` verifies before listening. The test-only simulation app factory is restricted to
NODE_ENV=test and the existing guarded test pool.

The simulation profile uses `.env.simulation`, `start:simulation`, `migrate:simulation`,
and loopback binding. A lifetime PostgreSQL advisory lock admits one application instance.
It is not a new service or infrastructure dependency. A database role restricted to simulation
is recommended, but was not automatically provisioned.

Scenarios have UUIDs and immutable validated configuration. Runs have UUIDs, immutable
scenario snapshots, capability hashes and lifecycle/timestamps. Scenario/run creation is
not yet idempotent: each successful POST creates a new resource. Prepare/stop are repeat-safe.
There is no engine start endpoint or fabricated COMPLETED result.

Manual prepare enables normal HTTP fixture/application operations. The active-run partial
index permits one PREPARING/RUNNING/STOPPING run. Fixture capacity/price must match the
snapshot. Only the fixture event stores ownership; dependent entities derive it relationally.
Triggers reject ownership changes and unscoped events in the simulation database. They also
prevent simulation records in ordinary development databases.

Controls use a private operator token. Application requests require a separate run token
and run ID, with membership enforcement for list/read/write operations. Encoded and alternative
numeric URL forms cannot bypass the ownership lookup. Webhooks independently authenticate
their bytes and derive run identity from the persisted payment/order.

Stop rejects new work and stays STOPPING while PENDING bookings, INITIATING/PENDING payments
or unprocessed durable provider events exist. It does not cancel holds, infer failures or
refund. Cancellation, expiration and verified payment handling can drain existing work;
repeat stop then makes it STOPPED. Domain mutations share-lock the run row and stop exclusively
locks it before checking pending work. This serializes terminal decisions with admitted writes.

Startup marks unfinished active runs INTERRUPTED after acquiring the instance lock. Explicit
run recovery changes INTERRUPTED to STOPPING, admitting only draining/recovery work. STOPPED
and INTERRUPTED describe execution lifecycle, not a correctness-verification verdict.

### 16.2 Durable provider and explicit recovery

`mockPaymentProvider.js` remains a pure generator/verifier. `mockProviderStore.js` persists
immutable orders/events in separate provider transactions. Stable request key is
`payment:<local-payment-id>`; retry verifies price, currency and run against stored evidence.
Migration backfills existing local mock-order references without changing legacy providers.

One signed event is retained per order/outcome. Repeating SUCCESS/FAILURE replays identical
bytes and ID. FAILURE followed by SUCCESS is deliberately supported for late-success tests;
failure after capture cannot reverse it. This adjusts the earlier proposed single-outcome
default to preserve manual testing capability without implementing a scripting engine.
Signatures persist with their bytes. Key rotation/versioning is not implemented; if the
configured secret changes, old unverifiable events remain unapplied rather than bypassing
authenticity during recovery.

`paymentRecoveryService.js` is an explicit workflow, not part of ordinary initiation:

1. Lookup durable acceptance by stable key and compare amount/currency/run/order reference.
2. Under normal locks, attach known acceptance to INITIATING as PENDING.
3. Replay existing signed notifications through `receivePaymentEvent`.
4. Persist the recovery outcome in `payment_recovery_attempts`.

Unknown initiation errors retain INITIATING and return 202. Missing provider evidence returns
`acceptance_unknown`; known order/no event returns `awaiting_provider_event`. Neither is
converted to failure or success. Recovery generates no outcome, performs no refund and
does not use age alone as evidence. It is idempotent under concurrency and cannot target
another run's payment. Terminal payment states remain unchanged.

### 16.3 Competing-payment correction

`booking_payment_guards` records selected and fulfilled attempts with composite foreign keys
ensuring booking correlation. Lock order is seat -> booking -> guard -> payment. Separate
partial indexes enforce one INITIATING/PENDING attempt and one SUCCEEDED payment per booking.
The guard permits replacement only after the selected attempt fails and before fulfillment.
All price/currency/idempotency/provider-reference constraints remain. A new unique partial
confirmed-booking-per-seat index audits existing rows and adds database protection.

After failed A and selected B, capture A becomes REFUND_REQUIRED with a durable unique capture
record; B stays unchanged and its booking is not expired merely because A was superseded.
B can confirm a still-valid hold. Duplicate events cannot create duplicate liability.
Expired/cancelled captures also require review. `payment_captures` distinguishes APPLIED,
REFUND_REQUIRED and existing REFUNDED evidence. No automatic refund action was added.

The old broad index was removed only after replacement constraints/guards were installed.
Conflicting historical data aborts the migration; errors are not swallowed or silently repaired.

### 16.4 Instrumentation and contract cleanup

AFTER triggers record real event/seat/booking/payment creation and status changes in
`domain_event_outbox` within the domain transaction. Rollback leaves no committed fact.
Records contain entity/run identity, operation, old/new status and DB time, not emails or
secrets. This is foundational instrumentation: request attempts/causal request IDs, SSE
publication sequence, consumer replay and stored verification reports remain unimplemented.
BIGSERIAL outbox IDs must not be used directly as future SSE replay cursors.

Existing endpoints and fields are preserved, with these explicit contract corrections:

- Unknown provider acceptance returns 202 INITIATING rather than false FAILED/502.
- Repeated same-outcome simulation returns `duplicate_event` from durable replay.
- Same event ID with different signed bytes returns 409.
- Malformed JSON/missing bodies and overflowing payment/booking IDs return JSON 400.
- Errors add `code` and `request_id`; requests receive `x-request-id`.
- Failure after capture retains legacy `payment_failed` but adds `ignored` and `payment_status`.

Added `GET /events/:eventId/seats?afterId=&limit=` with stable ID pagination (limit <=500).
Event price/name/venue validation now matches DB bounds. Existing hold logic/tests are intact.
Full route service extraction, optional hold/event idempotency, and retirement of legacy
internal payment-free confirmation helpers remain separate tasks. No HTTP confirmation
bypass exists. The old integration guide is marked historical and directs readers to current docs.

### 16.5 Implemented control API

These controls require simulation profile and `x-simulation-control-token`. Local server tokens
are used now; the planned frontend cookie/session flow is not implemented.

| Endpoint | Implemented response/behavior |
| --- | --- |
| `GET /simulation/capabilities` | Foundation capabilities; engine/frontend explicitly false |
| `POST /simulation/scenarios` | `{name,config}` -> 201 immutable scenario; invalid config 422 |
| `GET /simulation/scenarios/:id` | Saved scenario |
| `POST /simulation/runs` | `{scenario_id}` -> 201 `{run,run_token}`; only hash persists |
| `GET /simulation/runs/:id` | Snapshot/state/timestamps, without capability hash |
| `POST /simulation/runs/:id/prepare` | CREATED -> PREPARING, no virtual users |
| `POST /simulation/runs/:id/stop` | 202 STOPPING if unresolved; 200 STOPPED when drained |
| `POST /simulation/runs/:id/recovery` | INTERRUPTED -> STOPPING for explicit recovery |
| `POST /simulation/runs/:id/payments/:paymentId/recover` | Recover one owned payment; wrong run 404 |

Implemented saved config is narrower than the future section 6 schema:

```json
{"schemaVersion":1,"fixture":{"capacity":1,"pricePaise":10000},"payment":{"outcome":"SUCCESS"}}
```

Unknown fields are rejected. Capacity is 1–1,000, price is positive PostgreSQL INTEGER and
outcome is SUCCESS/FAILURE. The outcome is metadata, not automatically executed. README
contains setup and complete manual examples. There are no engine start, schedule, SSE,
results, cleanup or scenario-update APIs in this delivery.

### 16.6 Migrations and verification

| Migration | Changes |
| --- | --- |
| `1792100000000_simulation-foundation.js` | Scenarios/runs, fixture scope, ownership/lifecycle guards, committed-transition outbox |
| `1792200000000_durable-mock-provider.js` | Provider order/event persistence and mock-order backfill, webhook identity hash/correlation, recovery log |
| `1792300000000_competing-payment-captures.js` | Selected-attempt/capture ledger/backfill, replacement pending/success indexes, confirmed-seat uniqueness |
| `1792400000000_interrupted-run-recovery.js` | Explicit INTERRUPTED -> STOPPING transition |

Historical migrations were not edited. Foundation/provider downgrades refuse live run/event
evidence deletion. Payment downgrade creates the old unique index first and fails if legitimate
new data cannot satisfy it. The recovery-transition downgrade intentionally leaves its additive
capability until foundation removal; it is not a full restoration of preceding lifecycle rules.

Migrations were applied to the test database and a newly created `ticket_booking_simulation`
database on the existing PostgreSQL server. Development was not migrated or used for simulation
data. Development users must run `npm run migrate:dev` before using the updated application.

Verification covers the original booking/hold/payment suite plus immutable scenarios/runs,
constraints, run ownership/capabilities and URL bypasses, concurrent stop admission, separate
process provider persistence, competing/late captures, conservative/concurrent recovery,
event identity conflicts, rollback-safe evidence, interrupted runs and instance locking.

A real HTTP smoke check against the dedicated simulation database passed scoped fixture
creation/seat discovery, missing-capability rejection, DB rejection of unscoped inserts,
absence of matching run data in the test database, and terminal stop. Its fixtures were removed
by exact IDs. This did not run an engine or produce a correctness-verification report.

Final verification command: `npm test` (real PostgreSQL integration tests).

```text
Test Suites: 7 passed, 7 total
Tests:       88 passed, 88 total
Snapshots:   0 total
Time:        6.934 s
```

`git diff --check` passed. Existing hold route/test files have no changes in this delivery.
The initial regression run had two expected failures (old duplicate outcome and old 500
expectation); both were replaced with assertions for the implemented durable/consistent behavior.
The final results above include all added constraints, concurrency and recovery coverage.

### 16.7 Remaining work and next task

Remaining: engine/scheduler, frontend/auth sessions, SSE publication/replay, read-only invariant
verifier and durable reports, automatic recovery, configurable faults, retention/cleanup,
request-level tracing, hold/fixture idempotency, service extraction and retirement of internal
payment-free confirmation helpers. Privileged local tokens are not public multi-user auth.

Next: implement the read-only invariant verifier and report revisions, then HTTP-only
orchestration. Advanced fault controls require delivery scheduling and the matching
recovery/verification coverage before they are exposed.

## 17. Implemented HTTP simulation engine (10 December 2026)

This delivery implements HTTP orchestration before the full invariant verifier at the user's
request. It reuses existing scenarios, runs, capabilities, lifecycle, dedicated database and
outbox. There is no second run-management system, frontend, SSE or external payment provider.
Section 6 remains a future design; the executable contract below is deliberately narrower.

### 17.1 Modules and boundaries

| Module | Responsibility |
| --- | --- |
| `backend/src/simulation/scenarioSchema.js` | Strict versioned validation, bounded workload, default resolution |
| `backend/src/simulation/engine.js` | Claim existing run, fixed worker pool, real booking/payment journeys, stop and finalization |
| `backend/src/simulation/scheduling.js` | Seeded seat/arrival selection and interruptible delays |
| `backend/src/simulation/httpClient.js` | Actual loopback fetch, timeouts, capability headers, dispatch/completion recording |
| `backend/src/simulation/recorder.js` | Transactional user/request progress and engine observations in the existing outbox |
| `backend/src/simulation/runObservation.js` | Read-only persisted pending/confirmed booking, payment and provider-event counts |
| Existing `runService.js`, `lifecycle.js`, `routes.js` | Scenario/run ownership, lifecycle, startup interruption, controls and trace reads |

An executor registry tracks active promises inside the application process; it is not persistent
run state. PostgreSQL remains authoritative. Existing instance locking prevents two normal
simulation servers sharing the simulation database. Start validates actual database identity
and probes the backend over HTTP. The target is derived from the receiving socket's local port,
never a caller-supplied URL or Host header. Production/profile and capability checks remain.

Only execution metadata is written by orchestration. Fixture creation, holds, booking reads,
payment initiation, event generation, webhook delivery, cancellation when explicitly configured,
and final reads all use real backend HTTP endpoints. Database observation never manufactures
booking/payment results or deletes application records.

### 17.2 Executable scenario contract

Version 1 scenarios remain valid and immutable. At start, resolve them to version 2 defaults
and persist that resolved configuration separately as `simulation_runs.execution_config`.
Version 2 accepts the following keys; unknown fields and advanced payment settings return 422.

| Field | Default | Bounds / supported values |
| --- | --- | --- |
| `schemaVersion` | Required | 1 (legacy) or 2 |
| `fixture.capacity` | Required | Integer 1–1,000 |
| `fixture.pricePaise` | Required | Integer 1–2,147,483,647 |
| `payment.outcome` | Required | SUCCESS, FAILURE |
| `payment.enabled` | true | Boolean |
| `users.count` | 1 | Integer 1–1,000 |
| `users.requestsPerUser` | 1 | Integer 1–100 booking journeys |
| `seatSelection` | same | same, random, sequential, distributed |
| `arrivals.mode` | simultaneous | simultaneous, batch, staggered, randomized |
| `arrivals.batchSize` | 10 | Integer 1–1,000 |
| `arrivals.batchDelayMs` | 100 | Integer 0–600,000 |
| `arrivals.intervalMs` | 100 | Integer 0–600,000 |
| `arrivals.windowMs` | 1,000 | Integer 0–600,000 |
| `execution.maxConcurrentRequests` | 5 | Integer 1–100 |
| `execution.perUserRequestDelayMs` | 0 | Integer 0–60,000 |
| `execution.requestTimeoutMs` | 3,000 | Integer 10–30,000 |
| `execution.maxDurationMs` | 60,000 | Integer 50–600,000 |
| `execution.drainTimeoutMs` | 2,000 | Integer 0–120,000 |
| `retry.onConflict` | false | Boolean |
| `retry.maxRetries` | 0 | Integer 0–10 |
| `retry.intervalMs` | 100 | Integer 0–60,000 |
| `releasePendingHolds` | false | Explicit normal-flow cancellation of pending bookings |
| `seed` | simulation-v1 | String 1–100 characters |

`requestsPerUser` means logical booking journeys, not raw network calls. Every ancillary call
and retry has its own persistent request trace. Each user executes journeys serially. The
conservative estimated request budget and runtime ceiling are both 10,000 calls/run; therefore
not all combinations of individual maximum values are admissible.

Same-seat selection uses the first seat. Sequential selection starts each user at the first
seat and advances by journey/retry. Distributed selection starts at the user's ordinal and
strides by user count per journey/retry, modulo seat count. Random selection is keyed by seed,
user ordinal, journey and retry. Randomized arrivals use reproducible per-user offsets. These
make inputs reproducible, not the winning order of concurrent database transactions.

Arrival offsets are earliest eligibility relative to the start of user execution. Batch arrival
uses floor(user ordinal / batch size) times batch delay; staggered uses ordinal times interval;
simultaneous uses zero. A fixed pool of at most `maxConcurrentRequests` user workers prevents
unbounded promises. Each worker has at most one HTTP call outstanding and retains its slot
during delays/recording. This can underutilize the HTTP limit but never intentionally exceeds it.
Requests aborted by timeout may still execute on the server; client limits cannot cancel a
committed transaction or guarantee a cap on lingering server operations.

### 17.3 Execution and payment lifecycle

1. Claim CREATED/PREPARING under the existing run row lock, validate capability/configuration,
   persist resolved settings and UUID virtual users. Repeated start does not launch users again.
2. Probe database identity and discover/create the scoped fixture over HTTP; enumerate seats.
3. Transition to RUNNING and record RUN_STARTED transactionally. Dispatch eligible users through
   the bounded pool; each user has an independent monotonically increasing request sequence.
4. Select seat, POST hold and GET actual booking. Only allowlisted hold-conflict 409 responses
   are eligible for configured retries. Unknown acceptance is not retried.
5. If enabled, initiate payment with a stable per-run/user/journey idempotency key. Generate
   the existing SUCCESS/FAILURE event with `delivery:"manual"`, then POST its exact signed
   body to the mock webhook over HTTP. Retrieve booking and payment again.
6. Mark an observed journey CONFIRMED only when the booking response is CONFIRMED and payment
   response is SUCCEEDED. Failure remains unconfirmed. Optional `releasePendingHolds` performs
   real cancellation and rereads the booking during normal execution; it is not stop cleanup.
7. Persist per-journey outcomes, aggregate user result and counters. Mixed results are PARTIAL.
   Join workers and inspect persisted state before finalizing the existing run.

Manual event generation is an additive transport option on the existing protected mock endpoint;
default immediate processing remains compatible. It returns durable event ID, exact raw body and
signature, but these signed bytes/signature are never written to engine traces. No new provider
outcomes, probability, latency or delivery-fault behavior was added.

### 17.4 Controls, traces and committed events

All simulation controls retain `x-simulation-control-token` authentication. Start additionally
requires `x-simulation-run-token`; regular application calls retain both run headers. README
contains complete PowerShell scenario/create/start/inspect/stop examples.

| Endpoint | Contract |
| --- | --- |
| `GET /simulation/capabilities` | schemaVersion 2, engine true, frontend false |
| `POST /simulation/runs/:id/start` | 202 `{run}`; scoped execution of the saved scenario |
| `GET /simulation/runs/:id` | Existing run plus durable execution settings/counters/summary |
| `GET /simulation/runs/:id/users` | `{items,nextCursor}` persistent users and journey results |
| `GET /simulation/runs/:id/requests` | `{items,nextCursor}` redacted request attempts |
| `GET /simulation/runs/:id/events` | `{items,nextCursor}` application and engine outbox observations |
| `POST /simulation/runs/:id/stop` | Existing stop control now also signals active executor |
| `POST /payments/:paymentId/simulate` | Optional `delivery:"manual"`; existing mock/run authentication |

Trace endpoints accept `limit` 1–500 (default 100) and numeric `after` returned as `nextCursor`.
Inspect a settled run for a complete record: outbox IDs remain unsuitable as lossless live/SSE
cursors because transaction commit order can differ. No SSE or stream contract is introduced.

Each request stores user/run, journey/sequence, selected seat, method/path, dispatch/completion
timestamps, status, retry count, booking/payment references and an allowlisted response summary
or transport failure. Setup requests have no virtual user. User rows preserve start/finish,
aggregate outcome, failure reason and journey results. No emails, authorization headers, run
tokens, webhook signatures or raw provider payloads enter these traces.

Engine observations use `source=engine`, `operation=OBSERVED` in the existing outbox. Metadata
and corresponding observations commit together. Existing database triggers still record actual
domain transitions; engine observations represent what HTTP clients saw, not a replacement for
those transitions. Event types include RUN_STARTED, USER_STARTED, REQUEST_DISPATCHED,
REQUEST_COMPLETED, HOLD_CREATED, BOOKING_CREATED, PAYMENT_INITIATED, PAYMENT_SUCCEEDED,
PAYMENT_FAILED, RETRY_SCHEDULED, USER_COMPLETED/FAILED/STOPPED, RUN_STOP_REQUESTED,
RUN_STOPPED/COMPLETED/INTERRUPTED/FAILED. No lock-acquisition events are invented.

### 17.5 Stop, interruption and recovery policy

Stop, execution deadline and graceful shutdown prevent new users/calls and abort client fetches
where possible. Workers are joined before finalization; no application data is deleted. The
deadline bounds scheduling, not the additional bounded drain or database availability. During
drain the engine only reads pending bookings/payments and undelivered durable provider evidence.
Finalization locks the run and rereads those counts to coordinate with domain-write guards.

- COMPLETED: normal execution ended with no unresolved persisted work or transport ambiguity.
  User conflicts/failures can still exist; COMPLETED is not an invariant-verification verdict.
- STOPPED: explicitly stopped/deadline reached, with settled work.
- INTERRUPTED: pending/ambiguous work remains; preserve evidence for explicit reconciliation.
- FAILED: internal execution error with no remaining unresolved work.

Startup marks unfinished active runs, users and outstanding request records INTERRUPTED.
An unobserved response does not acquire an invented completion timestamp or HTTP status. There
is no automatic replay/resumption of users. Existing explicit `/recovery` reopens INTERRUPTED
into STOPPING; normal cancellation, known-event delivery/payment recovery and final `/stop`
remain available. Closed-run holds are skipped by the expiration worker so preserved evidence
does not block expiration of other active/ordinary holds. Reopening permits expiration again.
This integration does not change existing hold admission or seat-allocation semantics.

### 17.6 Migration, compatibility and verification

New migration `1792500000000_http-simulation-engine.js` adds execution metadata/counters to
existing runs, `simulation_users`, `simulation_request_attempts`, and source/type/user/request/
payload fields to the existing outbox. Unique user ordinals and request sequences, composite
run/user foreign keys, checks and query indexes preserve isolation. The lifecycle trigger is
extended to protect execution configuration and require engine completion metadata for the
RUNNING-to-COMPLETED transition. No historical migration or application table was recreated.
The downgrade deliberately refuses to destroy durable execution evidence.

Migration applied successfully to `ticket_booking_test` and `ticket_booking_simulation`.
Ordinary development was not migrated or used for simulation fixtures. Existing v1 scenarios,
manual prepare/recovery controls and immediate mock event delivery remain supported. No existing
hold route/test files were changed. Expiration service changes only integrate closed-run retention.

`backend/tests/engine.test.js` uses actual loopback HTTP against the real application and PostgreSQL.
Coverage includes one-seat contention, distinct seats, all seat/arrival strategies, measured
concurrency bounds, per-user delay, bounded conflict retries, response timeout after a committed
hold, stop/deadline, in-flight stop, success/failure payments, trace redaction/correlation,
capabilities/isolation, repeat start, configuration bounds, and a separately spawned process
terminated with a request in flight followed by explicit partial-result recovery. It also tests
that retained interrupted holds do not block active expiration. Existing tests remain included.

Final full-suite command: `npm test`.

```text
Test Suites: 8 passed, 8 total
Tests:       106 passed, 106 total
Snapshots:   0 total
Time:        11.154 s
```

A separate real HTTP smoke run against the dedicated simulation database completed four users,
32 HTTP calls and four confirmed bookings with peak client concurrency two. Its exact fixtures
were removed afterward; no ordinary development data was used. This is functional evidence,
not a benchmark or full invariant report.

### 17.7 Remaining work and recommended next phase

Next implement the read-only invariant verifier and versioned persisted reports: correlate each
trace with final bookings/seats/payments/captures, check uniqueness/ownership/conservation and
surface unresolved evidence. Current summaries contain persisted counts, not those proofs.
Then implement an ordered committed-event publication/replay contract for SSE before the React
scenario/monitoring/investigation frontend. Advanced provider faults follow matching recovery
and verification coverage. Automatic script resume, browser authentication, retention cleanup,
hold/fixture idempotency and broad service extraction remain separate tasks.

## 18. Read-only verification and durable results (11 December 2026)

This delivery adds explicit, repeatable verification to the existing run foundation. Engine
execution and run lifecycle remain unchanged. There is no automatic repair, frontend or SSE.
The earlier engine counters and HTTP responses remain observations, not correctness proofs.

### 18.1 Architecture and snapshot consistency

- `backend/src/simulation/verificationSnapshot.js` opens a REPEATABLE READ, READ ONLY PostgreSQL transaction,
  validates the isolated database/profile and requires a terminal run. It reads scoped seats,
  bookings, payments, selected-attempt guards, capture ledger, provider/webhook evidence,
  users, requests and committed history from one consistent MVCC snapshot.
- `backend/src/simulation/verificationRules.js` evaluates that snapshot without database access or mutation.
  Rules return stable IDs, names, status, explanation, relevant IDs, supporting violations and
  verification timestamp. The complete redacted snapshot is stored alongside the checks so
  historical PASS and FAIL findings remain inspectable.
- `backend/src/simulation/verificationService.js` computes result metrics from actual rows and inserts a
  new immutable report with UUID, verifier version, snapshot timestamp and creation timestamp.
  Snapshot reading and report insertion use separate transactions: the application read
  transaction cannot write. A recovery concurrent with verification cannot change the archived
  snapshot; a later attempt observes the newer state.
- `backend/src/simulation/routes.js` exposes protected creation/list/detail/filter APIs. There is no
  verification worker, background verification or parallel run-management system.

Only report rows are written. No application, provider, outbox, trace or run rows are repaired,
updated or removed. A read/evaluation/persistence error does not produce a success report;
successful attempts are recorded separately and old evidence is never overwritten. Failed
infrastructure calls currently have no durable attempt-error record.

### 18.2 Implemented verification rules

| Rule IDs | Persisted evidence / behavior |
| --- | --- |
| `seat.unique_confirmation`, `seat.booked` | At most one confirmed booking per seat; BOOKED requires exactly one confirmation and no hold deadline |
| `seat.available`, `seat.held` | AVAILABLE has no pending/confirmed booking or deadline; HELD has exactly one pending booking with matching deadline and no confirmation |
| `seat.expiration` | Overdue HELD reservation is a warning for asynchronous expiration or explicit recovery |
| `booking.association`, `booking.closed_reservation` | Pending/confirmed booking agrees with its seat; closed booking must not be the sole owner of an active reservation; legitimate seat reuse by a later booking is allowed |
| `booking.transitions`, `booking.history` | INSERT PENDING then PENDING -> CONFIRMED/CANCELLED/EXPIRED; chain/final-state agreement; missing insertion history is a warning |
| `booking.unresolved` | Pending bookings make the result inconclusive, without mutation |
| `payment.amount` | Amount/INR agree with database event price and durable provider order |
| `payment.confirmation` | Confirmed booking has one SUCCEEDED selected/fulfilled payment and an APPLIED capture; failed payments cannot fulfill it |
| `payment.captures` | Capture amount/currency/provider payment identity, processed success event, disposition and booking state agree; successful event received after the hold deadline cannot fulfill the booking |
| `payment.selected` | Superseded attempts cannot remain active/successful; fulfillment guard must identify a successful attempt |
| `payment.duplicate_effects` | No repeated booking confirmation or terminal payment capture transition in committed history |
| `payment.event_correlation` | Provider event, order, local payment, processed event type and exact-payload hash match |
| `payment.unresolved` | Initiating/pending payments, refund obligations and undelivered generated events are warnings |
| `simulation.correlation` | User/journey/request references belong to this run and agree with seat/booking/payment associations, response references and endpoint IDs; domain history/provider ownership is scoped |
| `simulation.outcomes` | Aggregate user summary and individual claimed outcomes agree with persisted state and correlated HTTP evidence; configured journeys are accounted for |
| `simulation.interrupted_success` | No confirmed journey contains uncompleted/ambiguous requests; interrupted users cannot claim confirmation |
| `simulation.historical_outcomes` | Earlier held/failed/refund observations that changed later are warnings when supported by transition history |
| `simulation.trace_timing`, `simulation.partial` | Response status/timestamps are coherent; incomplete users/requests or absent engine execution produce warnings |

FAIL means an observed contradiction. WARNING means unresolved work or insufficient evidence;
it must not be presented as verified correctness. PASS means no violation found by that rule in
this snapshot, not proof of all possible properties. Normal expected conflicts or payment failures
do not by themselves constitute correctness failures.

Important interpretation boundaries:

- Bookings have no FAILED state and no independently stored amount/currency. Pricing compares
  payment/provider values to the current persisted event price and INR business rule.
- Terminal bookings can retain historical hold timestamps; those alone are not active reservations.
  An expired/cancelled booking may share a seat legitimately reallocated to a newer booking.
- The outbox contains committed state transitions but not per-transition causative webhook IDs.
  Duplicate-effect detection and webhook/capture correlation cannot prove every delivery's
  causal history. Provider signatures/raw bodies are not exposed or copied into reports. The
  verifier compares durable payload hashes; it does not reinterpret historical signatures using
  a potentially rotated current secret.
- Capture ledger creation can occur just after a valid decision near the deadline; the definite
  late-receipt check uses the webhook receipt timestamp, not an invented decision timestamp.
- Interrupted holds are retained by design. Overdue or unresolved work is surfaced without
  violating the foundation's explicit recovery policy.

### 18.3 Durable results and investigation API

New migration `1792600000000_verification-reports.js` adds `simulation_verifications` with a
run foreign key, verifier version, timestamps, summary/check/evidence JSONB and run/time index.
UPDATE/DELETE are rejected by a database trigger. Run deletion cannot cascade away reports.
Downgrade refuses evidence destruction; future retention requires an explicit archival migration.
No historical migrations, booking/payment constraints or runtime behavior were changed.

All endpoints require the existing simulation control token; production and ordinary development
profiles cannot expose these controls. Verification is available for COMPLETED, INTERRUPTED,
STOPPED and FAILED. Active/CREATED runs return 409.

| Endpoint | Response |
| --- | --- |
| `POST /simulation/runs/:id/verifications` | 201 `{report}` containing immutable attempt identity, summary and checks; every invocation creates a new report |
| `GET /simulation/runs/:id/verifications?limit=100&offset=0` | `{items}` attempt summaries, newest first; limit 1–500 |
| `GET /simulation/runs/:id/verifications/:verificationId` | `{report}` including full redacted historical evidence |
| `GET /simulation/runs/:id/verifications/:verificationId/checks?status=FAIL&check_id=payment.amount` | `{items}` filtered checks; either filter is optional |

Wrong-run reports and missing records return 404. Existing current-state `/users`, `/requests`,
and `/events` remain available; report evidence provides archived associated bookings/payments,
traces and backend history. Reports omit user emails, capability hashes/tokens, idempotency keys,
provider signatures and raw signed payloads. References to foreign records identify the bad
reference without returning the other run's application data. README contains runnable examples.

### 18.4 Metric definitions

Results derive counts from persisted rows, never copied engine counters. Summaries contain:
total/completed/failed/interrupted users; dispatched/successful/failed/unresolved HTTP requests;
dispatched retry attempts; confirmed/failed/expired/cancelled/pending bookings; successful/failed/
pending-or-unresolved payments and refund obligations; response duration statistics; check totals.

`failed_bookings` counts non-confirmed bookings having a FAILED payment, and can overlap expired
or cancelled counts. It is explicitly labeled as a derived metric. Stopped/not-started users count
as interrupted. INITIATING/PENDING/REFUND_REQUIRED count as unresolved payments. Unknown transport
failures remain recorded without assuming server rollback. Missing responses are separately counted
as unresolved HTTP requests; these can overlap transport-failure counts. Retry count is the number
of dispatched retry attempts, not the sum of their ordinal values.

Response min/max/mean/p50/p95/p99 use observed client wall-clock dispatch/completion differences,
excluding missing, negative and transport-ambiguous samples. These are client response durations,
not database lock timings or monotonic-clock performance measurements.

The report separates `execution` (run status/COMPLETED), `business` (persisted confirmations and
journey counts), and `correctness` (PASS/FAIL/WARNING). Overall outcome is INCORRECT if any check
fails, INCONCLUSIVE if warnings remain, VERIFIED for a completed passing execution, or
VERIFIED_PARTIAL_EXECUTION for a non-completed passing execution. Report verdicts never change
run lifecycle status. A completed run with intentional failures may still be correct.

### 18.5 Verification performed

The migration was applied to both `ticket_booking_test` and `ticket_booking_simulation` on the
existing PostgreSQL instance. Ordinary development data was not migrated or used. Functional
verification tests run against the dedicated test database and actual loopback application HTTP.

`backend/tests/verification.test.js` adds 21 integration tests for valid runs, schema-enforced rejection
of double confirmation, invalid seat/booking combinations, payment amount mismatch, missing or
failed payment confirmation, false user summaries, interrupted success, cross-run references,
repeat immutable evidence, unchanged application/trace snapshots, investigation/auth APIs,
expected failed payments, missing/duplicate history, late cancelled/expired captures, superseded
captures, repeated delivery and legitimate seat reuse. Test-only corruption temporarily disables
terminal mutation guards transactionally; it does not remove uniqueness constraints. Test-owned
report cleanup explicitly disables only the report deletion trigger inside its cleanup transaction.
No runtime path has those capabilities.

Final full-suite command: `npm test`.

```text
Test Suites: 9 passed, 9 total
Tests:       127 passed, 127 total
Snapshots:   0 total
Time:        12.354 s
```

Earlier focused runs exposed a test fixture violating the seat deadline constraint and a parameter
cast ambiguity; the fixtures were corrected without changing working booking/payment behavior.
All original engine, booking, hold, payment and foundation tests remain in the full suite.

### 18.6 Remaining work

Next define ordered committed-event publication/replay for SSE, including visibility of new
verification attempts, before building the React monitoring/investigation UI. Numeric outbox IDs
still are not safe lossless SSE cursors. Advanced provider fault controls, durable automatic
resume, browser authentication, report retention/archival, and durable verifier infrastructure-error
attempt logs remain separate tasks. Reports are explicit historical checks, not continuous
monitoring, automatic repair or a tamper-proof audit against privileged database administrators.

## 19. Replayable SSE delivery (11 December 2026)

SSE is implemented without adding a frontend, Redis, Kafka, WebSockets or another event payload
store. Existing committed outbox rows are the source of truth. Report insertion now also records
its notification metadata in that outbox, atomically in the report's transaction. Application
verification reads remain read-only; booking/payment/hold state machines are unchanged.

### 19.1 Publication ordering and durable cursor

New migration `1792700000000_sse-publication.js` adds nullable `stream_position` to the existing
`domain_event_outbox`, a unique `(run_id,stream_position)` index, an unpublished-row index,
and `simulation_event_publication` containing only each run's last position. Published positions
and their run ownership are immutable. The migration also adds an AFTER INSERT report trigger
recording VERIFICATION_COMPLETED and FAIL/WARNING VERIFICATION_FINDING references in the outbox.
No historical migration is rewritten. Downgrade refuses to invalidate durable replay identities.

`backend/src/simulation/eventPublication.js` serializes short publication transactions per run with a
transaction-scoped advisory lock and counter lock. It reads at most 200 committed unpublished
rows, ordered by insertion ID within that visible batch, assigns contiguous positions and commits.
Statement/lock timeouts bound publication database work. It never assumes that all smaller
insertion IDs have committed: subsequent scans include every still-unpublished visible row.
Rollback consumes no position; competing publishers cannot allocate duplicate positions.

The SSE ID is `<run UUID>:<position>`. This establishes stable per-run **publication order**,
not exact global commit order, historical occurrence order or insertion order. Late low-ID
commits receive later positions. Reconnect uses strictly greater positions and catches those
events even when earlier high-ID rows have already been delivered. Existing outbox ID pagination
remains an inspection API only; it is not upgraded into a falsely lossless live cursor.

Positions are bigint strings on the wire. Treat the composite ID as opaque. A cursor must match
the requested run and an existing published position; malformed/cross-run cursors return 400,
unavailable/future cursors return 409. No cursor starts at the beginning of retained history.
Publication metadata is persistent, so replay survives a stream-service/process restart.

### 19.2 HTTP contract and snapshot

`GET /simulation/runs/:id/stream` requires the existing `x-simulation-control-token` and simulation
environment checks. It returns `Content-Type: text/event-stream`, disables caching/transforms
and requests proxy buffering be disabled with `X-Accel-Buffering: no`. A missing run returns
404; connection capacity returns 429; shutdown admission returns 503.

The first frame is `event: RUN_SNAPSHOT`, without an ID, plus `retry: 2000`. It is a current
database observation, not a fabricated domain event. `backend/src/simulation/runProgress.js` uses one SQL
statement/MVCC snapshot to return run ID/status/start/finish/observation time, configured users,
and actual persisted user/request/booking counts. These do not trust engine progress counters.

| Group | Fields |
| --- | --- |
| `users` | total, completed, failed, interrupted, running, scheduled |
| `requests` | dispatched, completed, successful, failed, unresolved |
| `bookings` | total, confirmed, pending, cancelled, expired |

Configured user count may exceed actual users before admission. Interrupted users include stopped
users, while scheduled/running are separate. Failed requests include non-2xx and observed transport
failure; missing completion remains unresolved and may overlap failure counts. Counts are observations,
not correctness-verification verdicts. The same payload is available as `{progress}` from new
`GET /simulation/runs/:id/progress`.

The snapshot does not advance replay or claim an atomic snapshot/cursor handoff. It can describe
state newer than replayed historical events. A client should replace displayed state with the
snapshot, deduplicate event IDs for its timeline, and refresh persisted progress where needed;
blindly incrementing snapshot counters while replaying history would double-count.

Durable frames contain `id`, named `event` and JSON `data`. Data retains original outbox ID,
publication position, source, entity/reference fields, statuses, timestamp and bounded internal
payload; it also includes composite `event_id` and `type`. Engine events retain their names:
RUN_STARTED, USER_STARTED, REQUEST_DISPATCHED/COMPLETED, HOLD_CREATED, BOOKING_CREATED,
PAYMENT_INITIATED/SUCCEEDED/FAILED, RETRY_SCHEDULED, USER_COMPLETED/FAILED/STOPPED and run
terminal events, when those records exist. Unnamed committed database changes use
DOMAIN_TRANSITION. No lock-acquisition or other synthetic domain events are introduced.

Verification completion carries report ID, outcome/correctness and check totals. Findings carry
report/check IDs and FAIL/WARNING status; evidence is retrieved through report APIs. The report
and notification commit together, including rollback behavior. Pre-migration report notifications
are not backfilled; those historical reports remain accessible through existing REST APIs.

### 19.3 Delivery and resource management

`backend/src/simulation/eventStream.js` owns one non-overlapping timer per app, enabled only while subscribed
clients exist. Every completed poll schedules the next after 500 ms; no busy loop or per-client
database transaction is retained. Each watched run gets one bounded publication pass; replay
queries fetch at most 200 rows and share results for equal cursors within the tick. Defaults limit
the app to 100 clients and each run to 20. No unbounded per-client event queue is retained.

Socket backpressure pauses only the affected subscriber until drain; a blocked subscriber is
disconnected after the 5-second threshold. Frames/buffers are bounded at 64 KiB; an oversized
persisted row cannot be delivered through this endpoint and requires REST investigation.
Heartbeats are SSE comments after approximately 15 seconds without data. Comments and snapshots
have no IDs. Database failures close affected streams without exposing internal error details.
These timing thresholds are best effort under database/process load, not hard latency promises.

Disconnect removes subscription/drain listeners; the last disconnect cancels the timer. Terminal
runs remain streamable/open for later verification events. `backend/src/index.js` drains the engine, shuts
down the stream service and awaits its current publication work before closing HTTP/database
resources. New streams are rejected after stream shutdown starts.

Delivery is **replayable at-least-once, not exactly-once**. A client saves its last fully handled
ID and deduplicates IDs across reconnects. A write accepted by the server is not an application
acknowledgment; network loss can cause duplicate replay or a partial frame. There is no replay
retention/pruning policy yet; manually removed cursors receive 409 rather than silent skipping.

Authentication remains a privileged local control token, not multi-user account authorization.
Cross-run cursors and run-scoped queries prevent accidental mixing; they do not replace auth.
Native EventSource cannot send the custom header, so a future frontend must use fetch streaming
or a separately designed session-auth flow. Tokens must never be placed in stream URLs.

### 19.4 Existing frontend data API coverage

Run details, paginated users/requests, inspection events, result summaries and verification reports
already existed and remain compatible. This task adds only `/stream`, `/progress` and capability
`sse:true`. Durable results remain under `/verifications`; no duplicate result-management API was
introduced. README documents response shapes, curl/PowerShell examples, cursors and error codes.

### 19.5 Validation and remaining work

The new migration was applied to test and simulation databases on the existing PostgreSQL instance.
`backend/tests/stream.test.js` uses real PostgreSQL and actual HTTP SSE clients. Tests cover persisted initial
snapshots/progress, live engine events, completed/stopped runs, reconnect/missed-event replay,
duplicate-ID deduplication, publication ordering, delayed low-ID commit, rollback, concurrent
publishers, immutable positions, multiple clients/limits, isolation/auth, heartbeats, disconnect,
stream-service shutdown/restart, atomic verification notifications and 450-row bounded backlog replay.
The verification immutability test now excludes newly added report-notification metadata while
still comparing all application and engine evidence before/after verification.

Final full-suite command: `npm test`.

```text
Test Suites: 10 passed, 10 total
Tests:       140 passed, 140 total
Snapshots:   0 total
Time:        16.67 s
```

All 13 new stream tests and the 127 existing tests passed. `git diff --check` passed. Initial
replay testing exposed normal socket backpressure being treated as a fatal disconnect; the
implementation now pauses until drain with bounded buffering. The backlog test's SQL fixture
also needed an explicit UUID/text cast. Neither correction changed booking/payment behavior.

Remaining: frontend and its authenticated streaming transport, optional stream retention/archive
policy, operational load testing, proxy-specific deployment validation and richer metrics. No
frontend was built. No automatic repair, broker, external provider or changed booking behavior was
introduced. Pre-existing historical evidence/causality limits in section 18 still apply.

## 20. React engineering dashboard delivery (11 December 2026)

This section supersedes earlier statements that the frontend remains unimplemented. The modular
monolith, isolated simulation database, HTTP engine, committed events, read-only verification and
existing CLI contracts remain the source of truth. No frontend booking outcomes are invented.
The API inventory was written before implementation in `docs/FRONTEND_API_CONTRACTS.md`;
`frontend/src/api/contracts.ts` contains the typed consumer contracts.

### 20.1 Architecture and pages

`frontend/` is an independent React/TypeScript/Vite package with its own lockfile, strict TypeScript,
ESLint, Vitest/Testing Library and Playwright configuration. It uses HashRouter, a shared sidebar/header,
reusable cards/tables/badges/dialogs, Lucide icons, responsive CSS and light/dark themes. No charting
dependency was needed for the current numeric metrics and latency statistics.

- Dashboard: persisted totals, recent scenarios/runs and recent report findings, with explicit empty,
  loading and error states. Active-run totals refresh periodically.
- Scenario Builder: metadata, isolated fixture size/price, user count/journeys, all four supported seat
  strategies and arrival patterns, concurrency/delays/timeouts/retries, fixed SUCCESS/FAILURE payments,
  seed, cleanup policy and pre-execution summary. Save/load/clone/start use real APIs. Saved scenarios
  remain immutable; legacy configurations normalize using backend defaults rather than UI defaults.
- Live Execution: persisted progress, payment/booking counts, authoritative seat states, paginated
  users and request trace dialogs, filtered SSE publication timeline and confirmed stop control.
- Run History: paginated records, observed booking counts, execution/latest verification status,
  details/results links and re-run from the original scenario.
- Results & Analysis: separate execution, business and correctness sections; immutable report-attempt
  selection, repeated verification, check filters, entity IDs, evidence and archived report details.
- Environment Settings: same-origin public API prefix, actual health/capabilities, connection and
  simulation restrictions. No credential or internal provider configuration is displayed.

### 20.2 Browser authentication and integration boundaries

A separate local operator password establishes an opaque, eight-hour HttpOnly SameSite=Strict cookie.
`backend/src/simulation/operatorSession.js` implements login/read/logout, trusted-Origin validation, CSRF checks
for mutations, bounded sessions and login rate limiting. Passwords must be at least 16 characters;
the documented placeholder is rejected. Browser code never receives the control token, provider
secret, database credentials or run capability. Only the CSRF value is held in frontend memory.

Sessions and their run capabilities are held in backend memory. Cookie-authenticated run creation
returns `{run}` and retains the capability server-side; start uses that capability through the
existing engine validation. CLI callers retain `{run,run_token}` and existing token headers. A
different or lost session cannot start that prepared run: create a fresh run from its saved scenario.
Logout/expiry invalidates stream access on the next poll. This is local operator access, not a public
multi-user authentication or deployment system. Sessions expire on backend restart.

Express serves the built dashboard only in simulation/test mode and provides a same-origin `/api`
alias. Vite development uses a plain `/api` proxy, with no authentication header injection. Browser
configuration accepts only same-origin API prefixes. `SIMULATION_BACKEND_URL` is a server-side Vite
proxy setting; `VITE_API_BASE_URL` is public. Backend secrets must never use a `VITE_` prefix.

### 20.3 Minimal backend additions and migration

- `GET/POST/DELETE /simulation/session`: session status, sign-in and sign-out.
- `GET /simulation/overview`: actual run totals, recent scenarios/runs and bounded latest-report
  findings. Missing aggregates are now database queries, not browser substitutes.
- `GET /simulation/scenarios` and `/simulation/runs`: limit/offset collections with totals.
- `GET /simulation/runs/:id/entities/:kind` (`seats`, `bookings`, `payments`): bounded cursor collections containing
  redacted, run-owned records. The browser does not receive emails or idempotency keys.
- Existing users add actual request/retry counts and latest observed activity; requests accept a
  run-scoped `user_id` filter; progress adds persisted payment totals. Capabilities now report frontend.
- `POST /simulation/scenarios` accepts additive description/category metadata.

New migration `1792800000000_dashboard-metadata.js` adds description/category defaults to scenarios
and a creation-order index. Existing records/configuration snapshots and historical migrations are
preserved. Applied to the test and dedicated simulation databases; no normal development database
was migrated during this task. No booking/payment state behavior or engine lifecycle was rewritten.

### 20.4 Live data and failure handling

`api/client.ts` centralizes typed requests, cookie/CSRF handling, cancellation and visible HTTP errors.
Expired sessions return the UI to sign-in. `api/stream.ts` uses authenticated fetch streaming with
bounded parsing, run-ID checks, bigint publication cursors, duplicate suppression and exponential
reconnection delay capped at 15 seconds. It sends Last-Event-ID on reconnect; a missing cursor (409)
clears the displayed timeline and replays. A 45-second idle watchdog reconnects stalled streams.

The timeline retains the latest 500 events and explicitly displays publication order. It never
increments business metrics from event arrival. Live progress/seats/users refresh from persisted
records every two seconds; older snapshots cannot regress newer progress. Unfinished request traces
are labeled active or unobserved rather than asserted to be running. Live values remain provisional;
durable reports establish correctness. Event delivery remains replayable at-least-once.

### 20.5 Executed validation

| Check | Exact result |
| --- | --- |
| Full backend `npm test` | 148 passed, 11 suites; 0 snapshots; 14.848 seconds |
| Frontend `npm --prefix frontend test` | 25 passed, 4 files; 992 ms |
| Chromium `npm run test:browser` in frontend | 2 passed; 11.3 seconds |
| Frontend build | TypeScript and Vite passed |
| Frontend lint | Passed |
| Development proxy smoke check | Page, authenticated session and database overview passed through port 5173 |

Eight new PostgreSQL-backed dashboard tests cover cookie auth/redaction, Origin/CSRF rejection,
rate limiting, actual aggregates, server-held capabilities and engine execution, cross-session
start rejection, logout and immutable scenario metadata. Existing 140 backend tests still pass.
Frontend tests cover builder validation/defaults, mocked API errors/cancellation, SSE parsing,
duplicates/reconnect/reset, persisted live state, empty/error rendering and verification results.

Real Chromium tests run against the built UI, real Express server and PostgreSQL test database.
They exercise sign-in, save/load/clone/start, actual successful payments and seats, SSE connection,
trace inspection, repeated historical verification, stop and interrupted verification findings,
history/re-run, settings, theme and mobile layout. Screenshots were inspected. These are two
end-to-end flows, not a claim that every visual state or browser engine has been exhaustively tested.
The test-only server and ID-scoped cleanup are isolated to ticket_booking_test; frontend browser
and backend suites must not run concurrently against that shared database.

### 20.6 Remaining gaps and limits

Unsupported payment probabilities, provider delays/timeouts, scripted duplicate/delayed/late events,
webhook faults and invalid signatures are labeled unavailable. Existing-event reuse, seat-subset
constraints and run comparison remain unavailable. No recovery/refund mutation UI was added.
The UI does not turn these controls into simulated success values or bypass isolation.

The dashboard is intended for a trusted local operator. HTTPS deployment, persistent multi-user
sessions, proxy-specific operational validation, high-volume UI/load testing and stream retention
remain future work. Request traces are paginated; the live event window is bounded, and dashboard
findings are a recent subset, not an exhaustive audit. Historical evidence limits from section 18
still apply. Future payment behavior should first be implemented and verified in provider/engine
contracts before enabling corresponding builder controls.

## 21. Advanced payment experiments (11 December 2026)

Payment experiments now execute through the existing modular monolith, HTTP engine, provider store,
verified webhook service and PostgreSQL recording. They supersede the unsupported-payment list in
section 20. No external provider, broker, parallel run manager or frontend-only outcome was added.

### 21.1 Configuration and execution

Schema v2 adds optional `payment.experiments`; v1 and existing v2 configuration remain compatible.
The full field/default/bounds table is in `docs/FRONTEND_API_CONTRACTS.md`. Unknown fields are rejected.
`backend/src/simulation/paymentExperiments.js` validates controls and executes user payment journeys;
`backend/src/simulation/providerFaults.js` applies bounded provider/receiver faults from persisted run configuration.

- Success probability uses the existing seeded SHA-256 input generator, keyed by user ordinal and
  journey. Failure probability is its complement; the UI can edit either. Null preserves fixed outcome.
- Provider delay precedes durable order acceptance. Timeout waits the configured period then returns
  an ambiguous order-creation result without acceptance. Accepted-response-lost commits the provider
  order but leaves the local payment INITIATING. Optional explicit recovery consults durable provider
  evidence through the existing HTTP recovery API; it never infers acceptance from elapsed time.
- Outcome and webhook delays are additive waits before delivering a durably generated event. An
  event scheduled for later delivery is distinguishable from an observed payment transition.
- Duplicate deliveries reuse exact durable bytes and event ID. Paired outcomes are generated failure
  then capture; the transport can deliver them in either order. Late stale failure cannot undo capture.
- Temporary delivery failures produce real 503 responses before processing. Retries apply only to
  HTTP 5xx or transport failures, with bounded attempts/intervals. Invalid HMAC produces actual 400
  rejection and is not retried. The first acknowledgement can be delayed after verified processing,
  demonstrating a committed event followed by a client timeout and idempotent retry.
- Simulation hold lifetime is applied by the normal hold INSERT, from validated run configuration.
  Normal application holds remain five minutes. Cancellation uses the existing HTTP API. Expiry waits
  for the actual database deadline; capture then invokes normal expiry/refund handling. Multiple
  same-seat journeys exercise a new hold request after expiry; no direct reservation rewrite occurs.
- Competing attempts fail the first payment through a signed event, create a second idempotency key,
  then capture the superseded and selected attempts. Actual reads establish the first refund obligation;
  only the selected payment can confirm the booking. This uses the existing payment guard logic.

There is no schema migration: existing immutable scenario/run JSON, durable orders/events, HTTP
attempts, recovery records and committed outbox provide storage. No historical migration changed.

### 21.2 Boundaries, recording and recovery

Provider hooks require a run in the test/simulation database profile and refuse production. Webhook
fault headers require the existing run capability, active run and provider order ownership. Normal
HMAC verification still controls business processing; the invalid-signature experiment changes the
sent signature, never the verifier. Browser requests continue using operator sessions and never
receive provider secrets or raw signed event bytes.

Delays are limited to 10 seconds per configured control, retries/duplicates to five, hold lifetime to
100–300000 ms, and total scheduling duration to the existing 600000-ms cap. Request-budget validation
includes additional deliveries and retries. Fixed workers retain the existing bounded HTTP concurrency.
Database connections are released before provider waits/lost-response recording; no sleep holds a
transaction open. Active HTTP handlers may finish their bounded delay after client abort, while run
mutation guards continue to protect closed runs.

Every scheduled outcome, injected provider/receiver fault, delivery attempt/result, retry, observed
late/superseded capture and explicit recovery outcome is persisted through the existing outbox or
request ledger. SSE replays these existing records; it does not infer lock events or duplicate metrics.
Stop aborts client scheduling/waits and preserves provider evidence and partial results. Restart does
not resume timers automatically: existing lifecycle recovery marks incomplete runs interrupted.
Operator recovery remains explicit, and no refunds are issued automatically.

Transport uncertainty remains visible even after a later authoritative read observes confirmation.
Such a journey is UNKNOWN and its run remains INTERRUPTED, while business metrics correctly count
the confirmed booking. No timeout is silently reclassified as payment failure or execution success.

### 21.3 Dashboard and verification

Scenario Builder adds an advanced section for supported controls, disabled when payments are off,
inline numeric validation, complementary probability inputs and a bounded request-budget preview.
Live Execution's persisted timeline adds an Experiments filter for schedules, faults, retries,
captures and recovery. Results adds archived experiment counts separately from correctness and
business outcomes. Existing empty/error states, auth, SSE deduplication and report history remain.

Verifier version 2 retains all seat/booking/payment/trace rules, adds scheduled-event/order/payment
correlation against durable provider evidence, and reports accepted ledger evidence accompanying
rejected-signature experiments as an investigation warning (legitimate later recovery is possible).
Reports count actual retry/failure observations, duplicate acknowledgements and recovery events.
Existing reports are immutable and retain their original verifier version/evidence.

### 21.4 Verification scope and remaining limitations

New PostgreSQL/HTTP tests cover deterministic same-seed inputs and different-seed outcomes,
provider/outcome/delivery delays, both paired event orders, duplicates, invalid signatures, transient
failure/retry exhaustion, committed acknowledgement timeout, provider acceptance uncertainty,
evidence-based recovery, natural hold expiry and subsequent journeys, cancellation, competing
captures, isolation/capability rejection, bounds, stop during delayed delivery and 20 concurrent
lost-response recoveries. All runs are checked against persisted verification evidence.

Frontend tests cover configuration/probabilities/bounds, experiment event filtering and report
metrics. A third real Chromium/PostgreSQL flow configures delayed duplicate delivery and temporary
failure, observes retry events and verifies the resulting booking/report. Existing browser flows
remain in the suite. See README for exact final command results.

Limits: seeds reproduce input choices, not concurrent race winners or exact timing. Outcome waits
delay delivery of an already durable event; they are not an autonomous provider job queue. There is
no durable automatic timer/retry resumption across crashes, probabilistic network-fault selection,
arbitrary event scripting, automatic refunds, process termination or database corruption injection.
Hold-expiry retry uses configured sequential journeys rather than a new general-purpose retry policy.
Existing-event reuse, seat-subset constraints, run comparison and public deployment auth remain
outside this assignment. Some legitimate unresolved/refund experiments intentionally yield WARNING
or INCONCLUSIVE reports; that does not imply a broken invariant.

Final executed results: backend **167/167 tests in 12 suites (21.897s)**; frontend **29/29 tests
in 5 files (2.68s)**; Chromium/PostgreSQL **3/3 flows (15.4s)**. TypeScript/Vite build, frontend lint
and `git diff --check` passed. No simulation/development schema migration or private configuration
change was required by this delivery. Browser flows and integration tests use the isolated test DB.

## 22. Comparison, analytics and exports (12 December 2026)

Run comparison now supersedes its earlier unsupported status. `backend/src/simulation/reportService.js` reads
terminal runs and selected immutable verification evidence, producing a typed comparison DTO. No
simulation engine, booking or payment state behavior changed. Existing verified evidence remains
immutable, and selected verification IDs cannot be associated with another run. Without verification,
read-only persisted-state snapshots supply metrics while correctness is explicitly unavailable.

### 22.1 Metrics and interpretation

Comparisons accept 2–5 terminal runs and separate configuration differences from observed outcomes.
They include users/seats/journeys, arrivals, selection, concurrency/retries/payment settings and seed;
HTTP success/failure, mean/median/P95/P99/max durations, execution duration, peak observed concurrency,
retries/timeouts; booking counts, fixture allocation and journey success rates, hold conflicts;
payment counts, delayed schedules, duplicate acknowledgements, late captures, refund obligations and
webhook failures; and correctness check totals/status. Missing observations are null with reasons.

P99 is withheld below 100 valid duration samples. Latencies exclude incomplete or transport-ambiguous
requests. Peak concurrency is captured in newly created verification snapshots; older reports are not
backfilled from later mutable run counters. Seat allocation and observed-journey success have distinct,
explicit denominators. Delayed outcomes count persisted scheduling evidence, not assumed latency.
Late captures require recorded deadlines/cancellation and capture timestamps. Failure categories may
overlap and distinguish HTTP requests from payments. Partial runs and differing verifier versions or
configurations are flagged. Charts do not attribute causation or imply controlled benchmarks.

### 22.2 Durable reports and safe rendering

Migration `1792900000000_export-reports.js` adds `simulation_reports`, with UUID, creation timestamp,
source run UUID array and a JSON document constrained to 1 MB. A GIN run-ID index supports association
lookup; an immutable trigger rejects updates/deletes. Exports are standalone archival snapshots,
deliberately without cascading foreign keys into application data. Source UUIDs are validated by the
service before insertion. Existing rows, migrations and application tables are preserved.

Individual and comparison documents pin selected verification IDs and retain their evidence after
later verification. Unverified preview and generation are separate reads; the saved export freezes
the generation-time observation. Comparison does not implicitly create a verification verdict.

JSON, escaped HTML and PDF downloads render the saved document. `backend/src/simulation/reportRender.js` emits
HTML with sandbox CSP/no scripts and invokes `backend/scripts/render-report.py` for PDF. The renderer uses
ReportLab, not browser printing, external services or another infrastructure component. Python is an
additional local runtime dependency documented in `backend/requirements-reports.txt`. It accepts bounded JSON
stdin, never a URL/template/path from the request. PDF work is limited to two processes, 15 seconds and
10 MB output. There is no background queue, scheduler or report artifact directory exposed by API.

The DTO excludes raw signatures, credentials, emails, idempotency keys and internal database paths.
Known configured secret values are scrubbed even from user-entered fields. HTML escapes all dynamic
values. Every route retains existing simulation auth, CSRF and environment restrictions. All authorized
local operators can access reports; no new per-user ownership or public sharing model is claimed.

### 22.3 Dashboard

Run History adds selection across pages (maximum five), scenario-name search, execution-status filter
and deterministic sorting. Existing correctness badges and re-run actions remain. The comparison view
shows configuration/outcome tables, timestamped provenance, missing-data explanations and seven
SVG visualizations: booking success, request latency, concurrency versus bookings, payment distribution,
failure categories, retries and correctness totals. Charts use only the returned persisted metrics and
show units/sample counts; tables provide exact values.

Results & Analysis adds preview and JSON/HTML/PDF export actions pinned to its selected historical
verification attempt. Saved reports have stable URLs and a detailed evidence/limitations view, and
the latest 50 associated exports can be reopened. Existing historical verification selection remains.
No frontend chart dependency or frontend-only metric generator was introduced.

### 22.4 Validation and limitations

PostgreSQL/HTTP tests exercise compatible/different configurations, unverified and missing metrics,
historical immutability, JSON/HTML/PDF generation, redaction/XSS escaping, auth/production restrictions,
cross-run verification ownership, selection limits and filtering. Frontend tests cover selection,
comparison/configuration rows, chart data and sample labels, preview/export actions and errors. A fourth
Chromium flow selects real runs, opens comparison/preview and downloads all three formats.

Generated single-run and comparison PDFs are rendered and visually inspected, not merely checked for
a PDF header. Layout uses repeating table headers, page numbers and reserved space before headings.
Exact final test counts and timings are recorded in README.

Final validation on 12 December 2026: backend **175 tests / 13 suites passed** (41.943 s);
frontend **34 tests / 6 files passed** (26.19 s); Chromium/PostgreSQL **4 flows passed**
(24.0 s). Frontend TypeScript/Vite build and ESLint passed. The generated five-page individual
and eight-page comparison PDFs were rendered and visually inspected across all pages.

Limits: five runs/document; latest 100 important timeline events (20 in PDF); 10 evidence items/check;
PDF fields capped at 1500 characters and unsupported font glyphs represented by Unicode escapes.
JSON/HTML preserve Unicode. No regression significance testing, causal analysis, full-trace export,
automatic report retention/deletion or resumable export jobs are implemented. Older snapshot omissions
stay unavailable. Saved PDF content is stable but PDF file metadata can vary between renderings.

The initial simulation migration attempt was blocked by missing private PostgreSQL settings.
Section 23 records its resolution; this is no longer an outstanding migration failure.

## 23. Final comprehensive audit — 12 December 2026

See [FINAL_PROJECT_AUDIT.md](FINAL_PROJECT_AUDIT.md) for inventories, security findings, startup,
validation evidence and manual actions. The modular monolith, HTTP engine, committed event source,
dedicated database and immutable historical reports remain the architectural foundation.

Corrections: removed unused payment-bypassing confirmation helpers; validated hold input against
schema bounds; bounded event listing with a cursor; suppressed SSE replay duplicates across refreshes;
handled non-JSON proxy responses and expired report-download sessions; wrapped mobile report actions;
bounded verifier evidence and gated P99 at 100 samples in verifier version 3. Historical verification
attempts are unchanged. No new audit migration or historical migration edit was needed.

Private simulation configuration now uses verified existing PostgreSQL settings and independent
generated secrets. Development, test and simulation each have all 14 migrations. Three disposable
clean schemas each passed 14 up migrations and ten empty-database rollback/reapply checks, with four
explicit evidence-preserving downgrade refusals. Existing data was not reset. Runtime database
identity guards were checked separately from disposable schema tests.

Final validation: **180 backend tests / 13 suites** (27.219 s), **37 frontend tests / 6 files**
(2.41 s), **four Chromium/PostgreSQL flows** (19.5 s). Build, lint, native startup, syntax and
migration checks passed. All five individual-report and eight comparison-report PDF pages were
rendered and inspected. Report archives preserve observations; metrics do not imply causation.

Compatible dependency updates removed observed high/critical advisories; **19 moderate backend
advisories remain**, frontend zero. A separately tested dependency upgrade and least-privileged
PostgreSQL role are recommended. This remains a shared trusted-operator local installation.

Remaining limits: process-local scheduling without automatic user-program resumption; explicit
ambiguous-payment recovery and refund review; timed-out HTTP work can continue in SQL; no universal
application lock timeout; evidence byte bounds checked after fetch; no extreme-scale benchmark,
retention UI, recovery UI or cross-browser certification. Seeded choices do not determine race winners.
