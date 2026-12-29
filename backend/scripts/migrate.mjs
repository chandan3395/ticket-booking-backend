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

if (!process.env.PGHOST || !process.env.PGDATABASE || !process.env.PGUSER) {
  throw new Error("Set PGHOST, PGDATABASE, and PGUSER in the selected env file");
}
if (testMode && process.env.PGDATABASE !== "ticket_booking_test") {
  throw new Error("Refusing test migration: PGDATABASE must be ticket_booking_test");
}
if (testMode && simulationMode) throw new Error("Choose only one database profile");
if (simulationMode && (process.env.NODE_ENV === "production" || process.env.PGDATABASE !== "ticket_booking_simulation")) {
  throw new Error("Simulation migration requires non-production ticket_booking_simulation");
}
if (!simulationMode && !testMode && ["ticket_booking_simulation", "ticket_booking_test"].includes(process.env.PGDATABASE)) {
  throw new Error("Refusing development migration while PGDATABASE is ticket_booking_test");
}

const composedUrl =
  `postgres://${encodeURIComponent(process.env.PGUSER)}:${encodeURIComponent(process.env.PGPASSWORD || "")}` +
  `@${process.env.PGHOST}:${Number(process.env.PGPORT || 5432)}/${process.env.PGDATABASE}`;

// In test mode, deliberately ignore DATABASE_URL so a shell-level dev URL
// cannot override the dedicated test database selected above. For development,
// ensure DATABASE_URL names the same database as PGDATABASE before using it.
let databaseUrl = composedUrl;
if (!testMode && process.env.DATABASE_URL) {
  const urlDatabase = decodeURIComponent(
    new URL(process.env.DATABASE_URL).pathname.slice(1)
  );
  if (urlDatabase !== process.env.PGDATABASE) {
    throw new Error(
      `Refusing migration: DATABASE_URL targets '${urlDatabase}' but PGDATABASE is '${process.env.PGDATABASE}'`
    );
  }
  databaseUrl = process.env.DATABASE_URL;
}

await runner({
  databaseUrl,
  dir: path.join(paths.backendRoot, "migrations"),
  direction,
  migrationsTable: "pgmigrations",
  checkOrder: true,
  verbose: true,
});
