# Repository structure

The project is a modular monolith with a separately built React dashboard. The
structural refactor on 29 December 2026 moved the backend into its own package
while retaining its existing modules, API contracts and database migrations.

## Layout

```text
.
├── backend/
│   ├── src/
│   │   ├── config/          # Runtime profiles and project paths
│   │   ├── routes/          # Booking and payment HTTP routes
│   │   ├── services/        # Booking, expiration and mock payment operations
│   │   ├── simulation/      # Engine, lifecycle, streams, verification and reports
│   │   ├── workers/         # Hold expiration worker
│   │   ├── db.js            # PostgreSQL pool
│   │   ├── server.js        # Express application factory
│   │   └── index.js         # Process startup and shutdown
│   ├── migrations/          # Existing PostgreSQL migrations, in original order
│   ├── scripts/             # Migration, setup, recovery and report tools
│   ├── tests/               # Jest integration and service tests
│   ├── jest.config.js
│   ├── requirements-reports.txt
│   ├── package.json
│   └── package-lock.json
├── frontend/
│   ├── src/
│   │   ├── api/             # HTTP client, contracts and stream client
│   │   ├── components/
│   │   ├── hooks/
│   │   ├── pages/
│   │   └── test/            # Unit-test setup and fixtures
│   ├── e2e/                 # Playwright browser flows
│   ├── package.json
│   ├── package-lock.json
│   └── ...                  # Vite, TypeScript, ESLint and Playwright configuration
├── docs/
│   ├── architecture/
│   ├── FRONTEND_API_CONTRACTS.md
│   ├── SIMULATION_PLATFORM_BLUEPRINT.md
│   └── FINAL_PROJECT_AUDIT.md
├── .env.example
├── .env.test.example
├── .env.simulation.example
├── .gitignore
├── package.json             # Root command orchestration
├── package-lock.json
└── README.md
```

## Responsibilities

The backend owns persistence, HTTP routes, booking and payment services, the
expiration worker, and simulation execution. The simulation directory retains
the existing lifecycle, reporting and verification modules. Migrations remain
outside the application source so tooling can discover them independently.
No migration contents or schema were changed in this refactor.

The frontend owns presentation and its typed API client. Browser code uses HTTP
and SSE contracts. Playwright's test cleanup uses the backend test helper and
database pool against the test profile only. The application itself does not
import backend source. The simulation server serves the built frontend from
`frontend/dist` when available.

The root owns shared documentation, local environment templates and command
forwarding. Private environment files stay at the root. Backend path resolution
is anchored to the source location, so commands do not depend on the current
directory for environment files or migrations. Frontend Vite configuration is
loaded from the frontend package.

## Dependencies and commands

The two applications retain independent npm lockfiles. This avoids changing
their dependency trees or introducing workspace hoisting during a structural
refactor. The root package has no runtime dependencies and forwards commands
to the appropriate package.

From the repository root, install with

```powershell
npm ci
npm --prefix backend ci
npm --prefix frontend ci
python -m pip install -r backend/requirements-reports.txt
```

Copy the environment templates only when their corresponding private files do
not already exist. Configure the development, test and simulation profiles
privately as described in the root README. The test and simulation databases
are `ticket_booking_test` and `ticket_booking_simulation` respectively.

```powershell
npm run migrate:dev
npm run migrate:test
npm run migrate:simulation
npm run dev                       # Ordinary backend
npm run start:simulation          # Simulation backend, in a separate terminal
npm --prefix frontend run dev     # Frontend development server
npm test
npm --prefix frontend test
npm --prefix frontend run build
npm --prefix frontend run lint
npm --prefix frontend run test:browser
```

Run either backend mode as needed. For the static dashboard, build the frontend
and start the simulation backend. Browser tests require Chromium and a
configured test database. The backend can also be run independently with
`npm --prefix backend run dev` or `npm --prefix backend start`.

Migration commands select the corresponding root environment file. Confirm the
configured database before running them. The legacy `migrate` and
`migrate:down` commands now use the same development-profile migration runner
as `migrate:dev`; down migrations can refuse to discard evidence.

## Move map

| Previous location | Current location |
| --- | --- |
| `index.js`, `server.js`, `db.js` | `backend/src/` |
| `config/`, `routes/`, `services/`, `simulation/`, `workers/` | `backend/src/` |
| `migrations/`, `tests/`, `scripts/` | `backend/` |
| `jest.config.js`, `requirements-reports.txt` | `backend/` |
| `test-concurrency.ps1` | `backend/scripts/test-concurrency.ps1` |
| Root backend package and lockfile | `backend/package.json` and `backend/package-lock.json` |
| `frontend/`, `docs/`, local environment files | Remain at the root |

Existing root npm command names remain available. Direct invocations of
backend files must use their new paths, for example
`node backend/scripts/setup-simulation.js`. The root npm test command runs
Jest with the backend as its working directory, so paths passed to Jest are
relative to `backend/`.
