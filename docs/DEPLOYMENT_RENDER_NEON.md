# Render + Neon portfolio deployment

This deploys the existing React dashboard and Express API together as one Render
web service. Express serves `frontend/dist`, the browser uses the same-origin
`/api` routes, and the existing simulation engine, SSE stream, mock provider and
hold-expiration worker stay in the same Node process. The hosted database must be
a separate Neon database named `ticket_booking_simulation`.

## 1. Create the Neon database

Create a Neon project and a database named `ticket_booking_simulation`. Copy the
**direct** PostgreSQL connection string for that database. Do not use the pooled
URL: the existing simulation lifecycle holds a PostgreSQL session advisory lock.
Keep Neon's `sslmode=require` (or stronger) URL option. The URL is a credential;
do not put it in Git or paste it into this document.

## 2. Create the Render service

Push the repository to GitHub, then in Render choose **New → Blueprint** and
select the repository's root `render.yaml`. Render creates one Node web service.
The frontend is built into `frontend/dist` and served by the backend; no separate
static site or second backend service is needed.

When Render asks for unsynchronized environment variables, enter:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | The Neon **direct** connection string for `ticket_booking_simulation` |
| `SIMULATION_OPERATOR_PASSWORD` | A private password of at least 16 characters; share it with demo viewers if you want them to sign in |

Render generates separate values for `SIMULATION_CONTROL_TOKEN`,
`MOCK_PAYMENT_WEBHOOK_SECRET`, and `MOCK_PAYMENT_SIMULATION_TOKEN`. They remain
server-side. Never use the database URL or any generated token in a `VITE_*`
variable.

The Blueprint sets `NODE_ENV=production`, `APP_PROFILE=simulation`, and
`PORTFOLIO_DEMO_MODE=true`. That explicit three-part combination is the only
production exception for the existing simulation and mock-payment guards. The
operator login is still required for dashboard controls. The password is not
shown in the page or included in the repository.

During a replacement deploy, Render first requires the new instance to pass its
HTTP health check, then switches traffic and sends `SIGTERM` to the old instance.
The new instance listens and reports `/health` as healthy in standby, while
simulation, booking, and session API requests return `503` with `Retry-After: 2`.
Static dashboard assets continue to be served. It retries the
existing PostgreSQL advisory lock every second. After the old process stops its
engine and worker, closes HTTP connections, and releases the lock, the new
instance acquires it, marks any unfinished prior runs interrupted, and only then
enables simulation routes and starts the worker. The lock wait is bounded to five
minutes; timeout or database-target mismatch fails startup without activating a
second engine. [Render deployment lifecycle](https://render.com/articles/how-render-handles-deploy-failures)

Render supplies `PORT`; the existing server uses it and binds to `0.0.0.0` for
this opt-in. The backend accepts Render's `RENDER_EXTERNAL_URL` as the trusted
dashboard origin. If you later add a custom domain, set
`SIMULATION_UI_ORIGIN` in Render to that exact `https://` origin.

## 3. Migrations and startup

The Render start command is:

```sh
npm run migrate:simulation && npm run start:simulation
```

The first command runs the existing `node-pg-migrate` migrations against
`DATABASE_URL`; it validates the target database name before applying them. It
also runs on later service starts and safely reports when no migrations remain.
No migration file or schema was rewritten for this deployment. `start:simulation`
starts the existing single-instance simulation profile and hold-expiration worker.

For a manual migration from a machine with the Neon URL in its environment, use:

```sh
npm run migrate:simulation
```

Set `DATABASE_URL`, `PGDATABASE=ticket_booking_simulation`,
`APP_PROFILE=simulation`, `NODE_ENV=production`, and
`PORTFOLIO_DEMO_MODE=true` in that shell first. Do not run development or test
migrations against the hosted database.

## Environment variables

Required by the Blueprint:

- `NODE_ENV=production`
- `APP_PROFILE=simulation`
- `PORTFOLIO_DEMO_MODE=true`
- `PGDATABASE=ticket_booking_simulation`
- `DATABASE_URL` (Neon direct URL, with TLS)
- `SIMULATION_OPERATOR_PASSWORD` (at least 16 characters)
- `SIMULATION_CONTROL_TOKEN` (Render-generated)
- `MOCK_PAYMENT_WEBHOOK_SECRET` (Render-generated)
- `MOCK_PAYMENT_SIMULATION_ENABLED=true`
- `MOCK_PAYMENT_SIMULATION_TOKEN` (Render-generated)
- `DEFAULT_TICKET_PRICE_PAISE=10000`
- `SIMULATION_LOCK_RETRY_INTERVAL_MS=1000`
- `SIMULATION_LOCK_ACQUIRE_TIMEOUT_MS=300000`

Optional existing settings keep their defaults: `HOLD_EXPIRATION_INTERVAL_MS=15000`
and `HOLD_EXPIRATION_BATCH_SIZE=100`.
Render assigns `PORT`; do not hardcode it. The lock retry variables can be omitted
to use their built-in one-second interval and five-minute timeout.

## Local checks before pushing

From the repository root:

```powershell
npm ci --include=dev
npm --prefix backend ci --include=dev
npm --prefix frontend ci --include=dev
npm run frontend:build
npm test
npm --prefix frontend test
npm --prefix frontend run lint
```

The integration tests use the dedicated local `ticket_booking_test` database.
The hosted database connection and migration can only be verified after the
Neon URL is supplied. After Render deploys, open `<service-url>/health/db`, sign
in to the dashboard, then create a small run to check booking, mock payment and
SSE behavior end to end.

## Demo hosting notes

The Blueprint selects Render's free web plan to avoid adding a recurring compute
charge by default. Free services can sleep after 15 idle minutes and take about
one minute to wake on the next request. Choose a paid plan in Render if you want
the resume link to stay warm. The Neon database persists independently of Render
service restarts. There is one application instance; do not scale this simulation
profile to multiple instances because its process-local sessions and engine are
paired with a single database advisory lock.
