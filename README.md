## Setup

**Run migrations before tests.** The test database must have the event-pricing and payment tables/columns before `npm test`:

```powershell
npm install
npm run migrate:dev
npm run migrate:test
npm test
```

`migrate:test` is guarded to target only `ticket_booking_test`. If `npm test` reports that `events.price_paise` does not exist, the latest migration has not been applied to the database configured by `.env.test`.

# Ticket Booking Backend — lifecycle + Razorpay test-mode payments

This project is a learning/portfolio backend built with Node.js, Express, PostgreSQL, and Jest. It demonstrates seat holds, row-level locking, transaction-safe booking transitions, payment idempotency, verified payment webhooks, and duplicate-webhook protection.

## Important safety note

The deliverable intentionally excludes `.env`, `.env.test`, and `node_modules`. Do not copy credentials into source control or share them. Copy your local environment files into this project folder privately. Use Razorpay **test-mode** credentials only.

## Setup (Windows PowerShell)

1. Extract this ZIP into a new folder, for example `ticket-booking-backend-updated`.
2. Copy your existing local `.env` and `.env.test` into this folder. Keep both files private.
3. Ensure `.env` points to `ticket_booking` and `.env.test` points to `ticket_booking_test`.
4. Ensure the test env contains:
   - `RAZORPAY_KEY_ID=rzp_test_...`
   - `RAZORPAY_WEBHOOK_SECRET=...`
   `RAZORPAY_KEY_SECRET` is required in `.env` for creating provider orders. Webhook tests use a test-only secret configured in the test file.
5. Install packages:
   ```powershell
   npm install
   ```
6. Apply migrations to the development database:
   ```powershell
   npm run migrate:dev
   ```
7. Apply migrations to the dedicated test database:
   ```powershell
   npm run migrate:test
   ```
   The test migration script refuses to run unless `PGDATABASE=ticket_booking_test`.
8. Run the automated test suite:
   ```powershell
   npm test
   ```
9. Start the app and expiration worker:
   ```powershell
   npm run dev
   ```

Do not run tests until the new migrations have been applied to `ticket_booking_test`. Never point tests at the development database.

## Environment variables

`.env.example` and `.env.test.example` are templates, not credentials. Use the actual local `.env` / `.env.test` files.

- `RAZORPAY_KEY_ID`: Razorpay test-mode key ID.
- `RAZORPAY_KEY_SECRET`: secret for server-to-server order creation. Never send this to a browser.
- `RAZORPAY_WEBHOOK_SECRET`: the secret configured for the Razorpay webhook endpoint.
- `DEFAULT_TICKET_PRICE_PAISE`: fallback price for new events when `price_paise` is omitted (10000 = ₹100).
- `HOLD_EXPIRATION_INTERVAL_MS`: worker polling interval; defaults to 15000.
- `HOLD_EXPIRATION_BATCH_SIZE`: max candidate seats per scan; defaults to 100.

## API endpoints

### Events and holds
- `POST /events` — create an event and its seats. Provide `name`, `venue`, `starts_at`, `capacity`; `price_paise` is optional and defaults to `DEFAULT_TICKET_PRICE_PAISE`.
- `GET /events` — list events and prices.
- `POST /seats/:seatId/hold` — create a five-minute hold with `{ "user_email": "person@example.com" }`.
- `GET /bookings/:bookingId` — retrieve booking and event/seat details.
- `POST /bookings/:bookingId/cancel` — cancel a pending hold. Confirmed bookings cannot be cancelled until a refund/cancellation policy is implemented.

### Payments
- `POST /payments/bookings/:bookingId/payments`
  - Required header: `Idempotency-Key: a-unique-key-for-this-action` (8–255 chars, letters/numbers/`.`/`_`/`:`/`-`).
  - Creates a Razorpay order for the event's server-stored price, provided the booking hold is still valid.
  - Returns `payment` plus `checkout` fields (`key_id`, `order_id`, `amount`, `currency`) needed by a frontend.
  - Retrying the same logical request must reuse the same idempotency key. A new key is appropriate only for a genuinely new attempt after a failed attempt.
- `GET /payments/:paymentId` — read the local payment state.
- `POST /payments/webhooks/razorpay` — configure this URL in the Razorpay dashboard for `payment.captured` and `payment.failed`.

The backend does **not** trust a browser's success redirect as proof of payment. Only a signature-verified webhook can confirm a booking. The webhook compares provider order, amount, and currency to the stored payment record.

## Lifecycle and states

- Seat: `AVAILABLE -> HELD -> BOOKED`; an expired/cancelled hold returns to `AVAILABLE`.
- Booking: `PENDING -> CONFIRMED`, or `PENDING -> EXPIRED/CANCELLED`.
- Payment: `INITIATING -> PENDING -> SUCCEEDED/FAILED`; a captured payment for an expired/cancelled booking becomes `REFUND_REQUIRED`.
- A `REFUND_REQUIRED` payment is not automatically refunded. It appears in the manual review queue:
  ```powershell
  npm run payments:refund-queue
  ```
  This command only lists payments; it does not initiate refunds.

The expiration worker runs in `index.js`, not `server.js`, so tests that import the Express app do not start background intervals. It scans batches and rechecks each candidate under a row lock.

## Test coverage

The tests use the real PostgreSQL test database. Razorpay order creation is mocked; no real provider API request is made by the tests. Webhook signature generation and database transitions are tested locally.

The test suite should cover:
- Hold creation and competing requests.
- Confirmation, expiration, cancellation, and invalid state transitions.
- Payment order creation and idempotent retries.
- Signed webhook processing, duplicate event IDs, and late payment requiring refund review.

Actual test results must be obtained on your machine after migrations. This ZIP has not been run against your local PostgreSQL instance from this environment.

## Design limitations (intentional)

- No user authentication/authorization is implemented yet. These endpoints are for a controlled learning environment; add authentication and ownership checks before any public deployment.
- No frontend/checkout page is included. The payment endpoint returns the fields a frontend needs to launch Razorpay Checkout.
- No automatic refund API is called. Late captures are surfaced for review rather than risking an incorrect refund.
- Provider order creation is a network operation outside the database transaction. A process/network failure at that boundary can leave an orphan provider order or an `INITIATING` local attempt; a production system should add a reconciliation process for stale attempts and provider-side order/payment lookups.
- A payment can be captured after a hold expires. Such a payment is flagged `REFUND_REQUIRED`; the seat is not silently re-booked.
- This is a single-service implementation. Docker, CI, load testing, and production-grade observability come later.

## Useful concurrency guarantee

The seat row is locked before booking state changes. The transaction commits booking + seat transitions together. The database's partial unique indexes also prevent more than one pending booking per seat and more than one active payment attempt per booking. These safeguards complement each other; application-level checks alone are not sufficient.
