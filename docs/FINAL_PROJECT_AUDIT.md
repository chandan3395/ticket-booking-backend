# Final project audit

The 29 December 2026 structural refactoring addendum at the end of this
document supersedes the earlier filesystem paths and installation commands.

Audited 12 December 2026 (Asia/Calcutta). This is a local educational simulation platform, not a public production booking service. Results below were executed during this audit; they supersede the earlier 175/34 test counts. Passing tests establish the exercised cases, not proof of every possible concurrency schedule or security condition.

## Implementation and architecture

The modular monolith consists of Express application APIs, PostgreSQL transactions and row locks, a durable mock payment provider, simulation lifecycle and HTTP execution modules, committed-event/outbox recording, read-only verification, immutable reports, and a React/TypeScript/Vite dashboard. No external payment gateway, broker or additional service was introduced.

The engine creates persistent users and sends real loopback HTTP requests through run capabilities. Application records live in the dedicated simulation database and carry run associations. HTTP observations and persisted business outcomes remain separate. Verification reads a repeatable-read snapshot; its report is then persisted separately. Comparisons use persisted evidence and identify missing measurements. Exports pin observations instead of refreshing historical documents.

SSE uses persisted publication positions and run-scoped replay. Delivery is replayable at least once, not exactly once. The browser suppresses repeated event IDs. Stop prevents new scheduling and aborts client requests where possible; already committed operations require reconciliation. A timeout is not evidence of rollback.

Reviewed areas include all backend services/routes/workers, simulation modules, frontend source and configuration, 14 migrations, scripts, backend and frontend tests, browser flows, and the three primary architectural documents. Static literal-import analysis covered 105 JS/TS modules and found no cycles; dynamic dependencies are outside that check.

## Defects corrected and compatibility

| Area | Correction |
| --- | --- |
| Booking confirmation | Removed unused internal `confirmBooking` and `confirmBookingTransaction` exports that bypassed verified payment processing. Tests now confirm through signed provider events. No HTTP confirmation endpoint was removed. Internal callers of those exports must migrate. |
| Hold contract | Reject seat IDs beyond PostgreSQL integer range and emails longer than 255 characters with 400 before SQL. |
| Event listing | `GET /events` now defaults to 100 rows, permits `limit=1..500`, and accepts `afterId`. Existing response fields remain; `nextCursor` is additive. Clients expecting every event in one response must paginate. |
| Live events | Deduplicate replay against the retained timeline, order by publication position, and retain at most 500 events. |
| API client | Reject successful non-JSON API responses; report-download 401 now expires the operator session consistently. |
| Mobile layout | Report actions wrap; browser tests check the comparison page at 390px width. |
| Verification | Bound each evidence collection at 100,000 rows, aggregate serialized evidence at 20 MB and SQL statements at 10 seconds. Oversized evidence returns 413 without a partial report. Verifier version 3 reports P99 only with at least 100 samples. Historical reports remain unchanged. |
| Operations | Refund queue verifies database identity, respects simulation profile configuration and limits output to 500 obligations. Added private simulation setup and disposable migration audit scripts. |
| Dependencies | Compatible lockfile updates removed the observed high/critical advisories. Moderate advisories remain, described below. |

Relevant files: `routes/holds.js`, `server.js`, `services/bookingService.js`, `simulation/verificationSnapshot.js`, `simulation/verificationService.js`, `scripts/list-refund-required.js`, `scripts/setup-simulation.js`, `scripts/audit-migrations.mjs`, `package-lock.json`, frontend API client, Live page and styles, and corresponding backend/frontend/browser tests. Documentation was reconciled in README, blueprint, API contracts and the obsolete integration notes. No historical migration was edited and no audit migration was added.

## Database and migration status

All three existing named databases now have all **14 migrations**, including `1792900000000_export-reports.js`:

| Database | Verification |
| --- | --- |
| `ticket_booking` | Applied pending development migrations; startup database health passed. |
| `ticket_booking_test` | Migration status current; full PostgreSQL integration suite passed. |
| `ticket_booking_simulation` | Resolved missing private configuration and applied export migration; repeated migration found no pending changes; simulation startup passed. |

The setup script reused existing private PostgreSQL connection settings, verified the dedicated database, and generated distinct local secrets without printing them. `.env.simulation` remains ignored. No existing database was reset or deleted.

Separately, `node scripts/audit-migrations.mjs` created three randomly named disposable databases on the existing instance, applied every migration in order, tested safe empty-schema rollback/reapply, and removed only databases it had created. Each produced **14 successful up migrations, 10 successful empty-database down/reapply checks, and four expected evidence-preserving downgrade refusals**. The refusals were matched against their explicit error messages, not treated as arbitrary acceptable failures.

Each final schema contained **195 constraints and 50 indexes** with matching schema hashes. The intentional down refusals are engine traces (179250), verification reports (179260), durable stream cursors (179270), and exports (179290). Populated-data downgrades were not attempted. Scratch database names are not the reserved application names; runtime profile identity boundaries were checked separately.

Foreign keys, unique active-payment constraints, run association constraints and immutable report triggers were inspected and exercised by integration tests. Immutability protects application access; it cannot prevent a database administrator from altering triggers or schema.

## Complete HTTP inventory

Browser requests use the same contracts under `/api`. Simulation controls require the simulation environment and either the operator session or internal control token. Browser mutations additionally require trusted Origin/CSRF checks. Run execution uses its existing capability; signed webhooks use HMAC verification. This is a shared trusted-operator model, not per-user tenancy.

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/health`, `/health/db` | Process/database health |
| GET, POST | `/events` | Paginated event list / create event |
| GET | `/events/:eventId/seats` | Persisted seat states |
| POST | `/seats/:seatId/hold` | Transactional hold |
| GET | `/bookings/:bookingId` | Booking state |
| POST | `/bookings/:bookingId/cancel` | Cancel pending booking |
| POST | `/payments/bookings/:bookingId/payments` | Idempotent payment initiation |
| GET | `/payments/:paymentId` | Payment state |
| POST | `/payments/:paymentId/simulate` | Protected mock outcome trigger |
| POST | `/payments/webhooks/mock` | Signed event processing |
| GET, POST, DELETE | `/simulation/session` | Session status, login, logout |
| GET | `/simulation/capabilities`, `/simulation/overview` | Capabilities and persisted dashboard totals |
| GET, POST | `/simulation/scenarios` | List/create immutable scenarios |
| GET | `/simulation/scenarios/:id` | Saved configuration |
| GET, POST | `/simulation/runs` | List/create runs |
| GET | `/simulation/runs/:id` | Run details |
| POST | `/simulation/runs/:id/prepare` | Prepare isolated fixture |
| POST | `/simulation/runs/:id/start`, `/simulation/runs/:id/stop` | Execute / safely stop |
| POST | `/simulation/runs/:id/recovery` | Explicit recovery lifecycle |
| POST | `/simulation/runs/:id/payments/:paymentId/recover` | Explicit payment recovery |
| GET | `/simulation/runs/:id/users`, `/requests`, `/events` | Cursor-paginated execution records (suffixes relative to run) |
| GET | `/simulation/runs/:id/progress`, `/stream` | Persisted snapshot / authenticated SSE (suffix relative to run) |
| GET | `/simulation/runs/:id/entities/:kind` | Run seats, bookings or payments |
| POST, GET | `/simulation/runs/:id/verifications` | New verification / historical attempts |
| GET | `/simulation/runs/:id/verifications/:verificationId` | Immutable report |
| GET | `/simulation/runs/:id/verifications/:verificationId/checks` | Filtered findings |
| POST | `/simulation/comparisons` | Compare 2–5 terminal runs |
| POST | `/simulation/reports` | Save 1–5-run export document |
| POST, GET | `/simulation/runs/:id/reports` | Save individual report / associated archives |
| GET | `/simulation/reports/:reportId` | Retrieve archive |
| GET | `/simulation/reports/:reportId/download?format=json\|html\|pdf` | Authorized export |

Exact DTOs, parameters and metric definitions remain in [FRONTEND_API_CONTRACTS.md](FRONTEND_API_CONTRACTS.md). No standalone repair endpoint or arbitrary state mutation endpoint was added.

## Frontend inventory

| View | Connected behavior |
| --- | --- |
| Dashboard | Persisted overview, recent scenarios/runs/findings and create action |
| Scenario Builder | Validated configuration, save/load/clone/start and supported fault controls |
| Live Execution | Persisted progress and seats, users/traces, ordered SSE timeline, reconnect and confirmed stop |
| Run History | Pagination, selection, filtering/sorting, verification status and rerun |
| Results & Analysis | Execution/business/correctness separation, repeat verification, historical evidence and exports |
| Environment Settings | Backend connection and capabilities; no provider/database credentials |
| Comparison | Configuration differences, metric tables and seven data-backed SVG charts |
| Saved Report | Immutable preview and JSON/HTML/PDF downloads |

Loading, error and empty states are implemented. Browser flows exercise sign-in, real PostgreSQL runs, results, stop, comparisons and downloads. Added checks cover mobile comparison overflow and expired-session downloads. Screenshots were inspected; the dashboard capture includes a loading state, so that image alone is not evidence of loaded totals. Four flows do not constitute exhaustive testing of every button, viewport, browser or network failure.

## Security findings

- No configured secret values were found in 124 scanned nonignored worktree files or 211 historical Git blobs. No private environment file was tracked. This exact-value scan does not establish that every possible unknown credential is absent.
- Simulation startup binds locally and verifies dedicated database identity. Ordinary development startup returned 404 for simulation controls; unauthenticated simulation access returned 401. Provider events still require valid signatures. Browser tokens/provider secrets are not embedded as frontend configuration.
- Reviewed SQL uses parameters for values; dynamic table/column selections come from fixed internal choices. Reports escape HTML, redact configured secrets, use sandboxed HTML and invoke the local PDF renderer without a shell or external assets. Existing tests cover hostile input and report access boundaries.
- Fresh dependency audit: backend **19 moderate, zero high, zero critical** advisories; frontend **zero**. Remaining glob/minimatch dependency chains include Jest, nodemon and node-pg-migrate. Resolve through a separately tested dependency upgrade; do not use a blind forced audit fix. The dependency tree is not advisory-free.
- Local PostgreSQL currently uses a broadly privileged role. A dedicated least-privileged simulation role is recommended before sharing the installation. No credentials or grants were silently changed.
- Ordinary development booking APIs are educational APIs, not a hardened authenticated public service. All authorized simulation operators share run visibility. Public deployment and tenant ownership are outside this implementation.

## Executed validation

Runtime: Node **24.13.0**, npm **11.6.2**, Python **3.13.2**, Windows PowerShell and local PostgreSQL.

| Command/check | Newly executed result |
| --- | --- |
| `npm test` | **180 tests passed, 13 suites**, 27.219 s |
| `npm --prefix frontend test -- --run` | **37 tests passed, 6 files**, 2.41 s |
| `npm --prefix frontend run test:browser` | **4 Chromium/PostgreSQL flows passed**, 19.5 s |
| `npm --prefix frontend run build` | TypeScript/Vite passed; 2,234 modules, JS 335.22 kB (104.11 kB gzip) |
| `npm --prefix frontend run lint` | ESLint passed |
| Backend syntax | 74 JS/migration/script files passed syntax checks, with migrations parsed as modules |
| Development startup | Native `index.js`, database health 200, simulation controls 404 |
| Simulation startup | Native `index.js`, database health 200, unauthenticated controls 401, built UI 200 |
| Migration checks | Named databases current; three clean scratch schemas and safe rollback checks passed as described above |
| Refund queue | Simulation profile read-only invocation succeeded, no obligations in that database |
| Reports | Authenticated JSON/HTML/PDF downloads exercised; individual PDF **5 pages**, comparison PDF **8 pages** |
| PDF inspection | All 13 pages rendered and visually inspected; nonblank text and text-block page bounds checked |
| `git diff --check` | Passed after documentation updates |

An initial new oversized-evidence test failed because its fixture reused a SQL parameter as both UUID and text. Explicit casts corrected the fixture; the final complete suite above passed. Previously reported results are not included in these counts. Backend has no compilation script; syntax and native startup are its applicable build/start checks. Temporary startup processes were stopped; Windows process termination is not claimed as proof of graceful OS signal handling. Engine/SSE shutdown behavior is exercised by integration tests.

## Remaining limits and manual actions

1. Address the 19 moderate dependency advisories with a reviewed upgrade and full regression run. Consider a dedicated PostgreSQL role and protect private environment files with local OS permissions.
2. Read the generated operator password privately from `.env.simulation` when signing in. Never copy internal control/provider secrets into the dashboard or repository. No remaining local migration failure requires action.
3. Timers and scheduling are process-local. Restart marks interrupted work and supports explicit recovery; it does not resume virtual-user programs automatically. Browser run-start capabilities are session-local; create a new run after losing that session.
4. HTTP concurrency limits bound client requests, not SQL work that continues after a timeout. There is no universal application SQL lock deadline. A persistent database lock can delay drain/shutdown. Hold creation is not idempotent, so unknown hold responses must not be blindly retried.
5. Verification never repairs state. It checks recorded transitions and persisted invariants but cannot reconstruct unrecorded history. Oversized evidence is rejected, not silently sampled; the byte bound is checked after fetching rows and is not a strict peak-memory budget. Extreme-scale performance has not been benchmarked.
6. Refund-required is an obligation for review; no financial refund occurs. Invalid signed-event experiments retain evidence and do not bypass verification during recovery. Seeded choices are reproducible; concurrent winners and timings are not deterministic.
7. Exports allow five runs, 1 MB saved documents, 100 timeline events (20 in PDF), and ten evidence items/check. PDF fields cap at 1,500 characters; unsupported font glyphs use Unicode escapes. Archives are immutable through normal application access, with no retention UI. PDF byte metadata may differ across renderings.
8. Older snapshots may lack metrics; those remain unavailable. P99 gating applies to new verifier-version-3 reports without rewriting old evidence. Charts demonstrate observations, not causation or statistical significance.
9. No cross-browser certification, external penetration test, production deployment hardening, recovery dashboard or external payment integration is claimed.

## Exact Windows PowerShell startup

Prerequisites: local PostgreSQL running, Node 24, npm, Python and private valid PostgreSQL settings in `.env` and `.env.test`. For a new installation copy their `.example` files only when the targets do not already exist, fill credentials privately, and create `ticket_booking` and `ticket_booking_test` with your PostgreSQL administrator. Test fixtures must never use development data.

```powershell
Set-Location 'C:\Users\gchan\Desktop\ticket-booking-backend'
npm ci
npm --prefix frontend ci
python -m pip install -r requirements-reports.txt
node scripts/setup-simulation.js
npm run migrate:dev
npm run migrate:test
npm run migrate:simulation
npm --prefix frontend run build
notepad .env.simulation
# Read SIMULATION_OPERATOR_PASSWORD privately; close the editor afterward.
npm run start:simulation
```

Open `http://127.0.0.1:3001` and sign in using that operator password. The simulation setup script fills missing settings, preserves existing nonempty settings, requires database creation privileges only if the dedicated database is absent, and refuses an unexpected database target. It does not invent PostgreSQL credentials.

For frontend hot reload, leave the backend running and open a second PowerShell:

```powershell
Set-Location 'C:\Users\gchan\Desktop\ticket-booking-backend'
if (-not (Test-Path frontend/.env.local)) {
  Copy-Item frontend/.env.example frontend/.env.local
}
npm --prefix frontend run dev
```

Open `http://127.0.0.1:5173`. The Vite proxy uses backend port 3001 and `/api`; `.env.simulation` must allow this origin. Do not add secrets to `VITE_*` variables. Use `npm start` separately for ordinary development on its configured port. Stop foreground servers with Ctrl+C.

Reproduce checks with the commands in the validation table; install Chromium once with `npm --prefix frontend exec -- playwright install chromium`. The disposable migration audit requires local database creation privileges. Browser tests manage their isolated server/fixture setup; do not change their database guards.

## Three recommended demonstrations

These are recommended interactive configurations. Their behavior classes are integration-tested; exact race winners and timings are not promised.

1. **Seat contention:** 20 users, one seat, one journey each, simultaneous arrivals, maximum concurrency 10, same-seat selection, successful payments. Inspect real conflicts, one seat allocation and verification evidence; compare with distributed selection over 20 seats.
2. **Duplicate delivery and retry:** Four users/four distributed seats, successful payments, one duplicate delivery, one temporary webhook delivery failure, one delivery retry, 100 ms delivery interval. Inspect persisted failure/retry and duplicate evidence alongside single effective payment transitions.
3. **Late capture:** One user/seat, advanced payment experiment with 1,000 ms hold TTL and booking expiry action before successful capture. Inspect expired booking, released seat and REFUND_REQUIRED payment. Run verification and export the warning/evidence rather than presenting payment capture as a successful booking.

The next appropriate work is a bounded dependency-maintenance and operational hardening pass, not another feature subsystem.

## Structural refactoring addendum — 29 December 2026

The backend source now lives under `backend/src`. Its existing migrations,
tests and operational scripts live under `backend/`. The React application
remains in `frontend/`. Root npm scripts forward to the appropriate package.
Private environment files remain at the root. The
[repository structure guide](architecture/REPOSITORY_STRUCTURE.md) contains
the move map, responsibilities and current commands.

The applications retain separate lockfiles. The backend lockfile retained
all 459 package versions from the previous root lockfile. The root lockfile
now describes only the dependency-free orchestration package. No migration
files, schema, API contracts or business logic were changed. The legacy
`migrate` and `migrate:down` scripts now use the development-profile runner.

### Verification performed

| Check | Result |
| --- | --- |
| `npm --prefix backend ci` | Passed |
| Root `npm ci --dry-run` | Passed |
| Backend and frontend `npm ls --depth=0` | Both exited 0. The backend listing included two extraneous local packages. |
| `npm test` | 13 suites and 180 tests passed |
| `npm --prefix frontend test` | 6 files and 37 tests passed |
| `npm --prefix frontend run build` | Passed with Vite and TypeScript |
| `npm --prefix frontend run lint` | Passed |
| `npm --prefix frontend run test:browser` | 4 Chromium flows passed, including JSON, HTML and PDF downloads |
| Backend startup | Ordinary and simulation processes both returned successful database health responses |
| `npm run migrate:dev`, `npm run migrate:test`, `npm run migrate:simulation` | Each reported no migrations to run on its configured profile |
| Static relative-import check | 101 source, test, script and migration files checked, with no missing literal imports or cycles found |
| `git diff --check` | Passed |

The first backend run found two subprocess tests using old paths. Those paths
were updated and the complete suite passed on the next run. The startup
processes were terminated after the health checks. Graceful OS shutdown was
not verified by that check. The static import check covers literal imports
and requires, and excludes dynamically constructed paths. Browser tests also
exercise the separate Playwright configuration.

No fresh database creation or migration rollback was performed in this pass.
No credential scan or security review was performed. Existing audit findings
above describe the earlier audit and were not revalidated here.
