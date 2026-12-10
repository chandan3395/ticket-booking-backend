# Ticket Booking Backend Simulation Platform

Node.js, Express, PostgreSQL, and Jest backend demonstrating concurrent seat holds,
transactional booking transitions, idempotent payments, and verified payment events.
Payments use a local mock provider. No external gateway requests or money transfers occur.

## Setup (Windows PowerShell)

Install dependencies with `npm install`. Copy `.env.example` to `.env` and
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
  Defaults to disabled. It remains disabled when `NODE_ENV=production`, even if set to true.
- `MOCK_PAYMENT_SIMULATION_TOKEN`: separate locally generated token required by the testing
  endpoint. Do not reuse the webhook secret or commit actual values.
- `DEFAULT_TICKET_PRICE_PAISE`: default event price (10000 = INR 100).
- `HOLD_EXPIRATION_INTERVAL_MS`: worker interval, default 15000.
- `HOLD_EXPIRATION_BATCH_SIZE`: worker batch size, default 100.

Generate each local secret separately, for example with
`node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
The `replace_me` entries in the templates must be replaced before use.

## API

- `POST /events`: create seats and an event with `name`, `venue`, `starts_at`, `capacity`,
  and optional `price_paise`.
- `GET /events`: list events and prices.
- `POST /seats/:seatId/hold`: hold a seat with `{ "user_email": "person@example.com" }`.
- `GET /bookings/:bookingId`: retrieve a booking.
- `POST /bookings/:bookingId/cancel`: cancel a pending booking and release its seat.
- `POST /payments/bookings/:bookingId/payments`: create a pending mock order using the
  database price. Requires `Idempotency-Key` (8–255 letters/numbers/`.`/`_`/`:`/`-`).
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
ID, using `MOCK_PAYMENT_WEBHOOK_SECRET`. `services/mockPaymentProvider.js` exports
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

`index.js` starts the expiration worker; importing `server.js` in tests does not start it.
`npm run payments:refund-queue` lists payments requiring review. It issues no refund.

## Migration and compatibility

Apply `1792000000000_default-mock-payment-provider.js` before using the updated backend.
It changes only `payments.provider`'s default to `mock`; new application inserts also set
that value explicitly. No tables, records, references, constraints, or indexes are removed.
Historical migrations remain unchanged. Historical provider labels and payment IDs remain
intact and readable, but legacy orders cannot receive mock events or simulated outcomes.
Existing unresolved legacy attempts may block a new attempt under the unchanged unique index;
review those records explicitly rather than relabeling them as mock orders.
The previous provider-specific webhook URL and checkout key fields are removed.
Rolling this migration down restores the historical default without relabeling mock records.
Historical migration/rollback literals are the only remaining references to the old provider.

## Limitations and next work

- No user authentication or booking ownership checks exist yet. Run in a controlled local
  environment. The simulation token protects the test trigger, not the other existing APIs.
- No frontend, simulation engine, broker, delayed delivery, automatic retry, probability
  controls, provider timeout, or refund execution is implemented.
- A process crash between payment insertion and order persistence can leave an `INITIATING`
  attempt. Reconciliation of stale attempts remains future work.
- Existing consistency defect: if an attempt fails, a new active attempt starts, and a
  capture then arrives for the failed attempt, the active-attempt unique index rejects
  that transition. The event transaction rolls back and delivery returns 500. Correcting
  this requires an explicit policy for competing attempts and capture/refund accounting;
  weakening the unique index is not a solution. Advanced out-of-order handling is deferred.

Recommended next task: design and test payment reconciliation and competing-attempt handling
before adding configurable delays, duplicate delivery scheduling, or ambiguous outcomes.
