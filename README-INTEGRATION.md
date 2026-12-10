> Historical patch notes only. Use README.md and docs/SIMULATION_PLATFORM_BLUEPRINT.md
> for current setup. Never rename or edit an applied migration. Confirmation on HTTP
> routes is exclusively driven by verified payment events.

# Hold expiration and booking lifecycle patch

This bundle is designed for the current CommonJS Express + `pg` project.

## 1. Copy files
Copy the folders in this bundle into the root of your project, merging folders.
Replace `services/bookingService.js` and `services/holdExpirationService.js` with these versions.
Add the new route, worker, migration, and tests.

## 2. Mount the booking routes
In `server.js`, alongside the other route imports, add:

```js
const bookingRoutes = require("./routes/bookings");
```

Then mount it:

```js
app.use("/bookings", bookingRoutes);
```

Do not remove existing routes.

## 3. Start/stop the expiration worker
In `index.js`, add this import near the top:

```js
const { startHoldExpirationWorker } = require("./workers/holdExpirationWorker");
```

After the HTTP server has started, start the worker:

```js
const stopHoldExpirationWorker = startHoldExpirationWorker({
  intervalMs: 15000,
  batchSize: 100,
});
```

In your existing SIGINT/SIGTERM shutdown handler, call and await
`stopHoldExpirationWorker()` before ending the database pool. Preserve your existing
server-close and pool shutdown logic. Example order:

```js
await stopHoldExpirationWorker();
// then close the HTTP server if it is not already closed
await pool.end();
```

Avoid starting the worker from `server.js`; tests import `server.js` and should not
start background jobs.

## 4. Apply the migration
The migration name must be later than all current migration timestamps. If
`1791820000000_add-hold-expiration-indexes.js` sorts before a migration you already
have, rename its numeric prefix to a larger timestamp.

Run your project's existing migration command, for example:

```powershell
npx node-pg-migrate up
```

Then apply migrations to the test database too. Use the project's existing migration
script/command and ensure it targets `ticket_booking_test`, not the development DB.
Never point test cleanup at the development database.

## 5. Run tests
```powershell
npm test
```

## API behavior
- `GET /bookings/:bookingId`: retrieve booking, seat, and event details.
- `POST /bookings/:bookingId/cancel`: cancel a still-pending hold and release the seat.
- Confirmation remains an internal service operation. Do not expose a public confirmation
  endpoint before payment verification is implemented.

## Design notes
- All lifecycle paths lock the seat before the booking to reduce deadlock risk.
- Expiration candidates are scanned in a batch, then each candidate is rechecked under
  a row lock. A candidate may have been re-held after the scan; the recheck protects it.
- Confirmed bookings cannot be cancelled by this endpoint because refund/payment policy
  is not implemented yet.
- The batch worker runs inside the application process. If you later run multiple app
  replicas, each may run the worker; row locks make duplicate work safe, though a
  dedicated worker process can be cleaner operationally.
