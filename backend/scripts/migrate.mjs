import dotenv from "dotenv";
import { runner } from "node-pg-migrate";
import path from "node:path";
import paths from "../src/config/paths.js";

const simulationMode = process.argv.includes("--simulation");
const testMode = process.argv.includes("--test");
const direction = process.argv.find((arg) => arg === "up" || arg === "down") || "up";
dotenv.config({
  path: path.join(paths.projectRoot, simulationMode ? ".env.simulation" : testMode ? ".env.test" : ".env"),
  override: true,
  quiet: true,
});

const connection = !testMode && process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
const urlDatabase = connection ? decodeURIComponent(connection.pathname.slice(1)) : null;
const database = testMode ? process.env.PGDATABASE : process.env.PGDATABASE || urlDatabase;
if (connection && !testMode && process.env.PGDATABASE && urlDatabase !== process.env.PGDATABASE) {
  throw new Error(`Refusing migration: DATABASE_URL targets '${urlDatabase}' but PGDATABASE is '${process.env.PGDATABASE}'`);
}
if (!database || (testMode && (!process.env.PGHOST || !process.env.PGUSER)) || (!connection && (!process.env.PGHOST || !process.env.PGUSER))) {
  throw new Error("Set DATABASE_URL or PGHOST, PGDATABASE, and PGUSER in the selected env file");
}
if (testMode && database !== "ticket_booking_test") {
  throw new Error("Refusing test migration: PGDATABASE must be ticket_booking_test");
}
if (testMode && simulationMode) throw new Error("Choose only one database profile");
const portfolioDemo = process.env.NODE_ENV === "production" && process.env.APP_PROFILE === "simulation" && process.env.PORTFOLIO_DEMO_MODE === "true";
if (simulationMode && ((process.env.NODE_ENV === "production" && !portfolioDemo) || database !== "ticket_booking_simulation")) {
  throw new Error("Simulation migration requires ticket_booking_simulation and the explicit portfolio demo opt-in in production");
}
if (!simulationMode && !testMode && ["ticket_booking_simulation", "ticket_booking_test"].includes(database)) {
  throw new Error("Refusing development migration while PGDATABASE is ticket_booking_test");
}

const composedUrl = connection && !testMode ? process.env.DATABASE_URL :
  `postgres://${encodeURIComponent(process.env.PGUSER)}:${encodeURIComponent(process.env.PGPASSWORD || "")}` +
  `@${process.env.PGHOST}:${Number(process.env.PGPORT || 5432)}/${database}`;

// In test mode, deliberately ignore DATABASE_URL so a shell-level dev URL
// cannot override the dedicated test database selected above. For development,
// ensure DATABASE_URL names the same database as PGDATABASE before using it.
let databaseUrl = composedUrl;

await runner({
  databaseUrl,
  dir: path.join(paths.backendRoot, "migrations"),
  direction,
  migrationsTable: "pgmigrations",
  checkOrder: true,
  verbose: true,
});
