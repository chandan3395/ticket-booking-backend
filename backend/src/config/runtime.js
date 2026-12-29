const path = require("node:path");
const { projectRoot } = require("./paths");

function resolveConfig(env = process.env) {
  const profile = env.APP_PROFILE || (env.NODE_ENV === "test" ? "test" : "development");
  if (!["development", "test", "simulation"].includes(profile)) throw new Error("Invalid APP_PROFILE");
  if (profile === "test" && env.NODE_ENV !== "test") throw new Error("Test profile requires NODE_ENV=test");
  const portfolioDemo = env.NODE_ENV === "production" && profile === "simulation" && env.PORTFOLIO_DEMO_MODE === "true";
  if (profile === "simulation" && env.NODE_ENV === "production" && !portfolioDemo) throw new Error("Simulation is forbidden in production");
  if (env.NODE_ENV === "production" && env.MOCK_PAYMENT_SIMULATION_ENABLED === "true" && !portfolioDemo) {
    throw new Error("Simulation controls are forbidden in production");
  }
  const urlDatabase = env.DATABASE_URL ? decodeURIComponent(new URL(env.DATABASE_URL).pathname.slice(1)) : null;
  const database = profile === "test" ? env.PGDATABASE : urlDatabase || env.PGDATABASE;
  if (profile !== "test" && urlDatabase && env.PGDATABASE && urlDatabase !== env.PGDATABASE) {
    throw new Error("DATABASE_URL and PGDATABASE must agree");
  }
  if (profile === "simulation" && database !== "ticket_booking_simulation") throw new Error("Simulation requires ticket_booking_simulation");
  if (profile === "test" && database !== "ticket_booking_test") throw new Error("Tests require ticket_booking_test");
  if (profile === "development" && ["ticket_booking_test", "ticket_booking_simulation"].includes(database)) {
    throw new Error("Development cannot use a reserved test/simulation database");
  }
  return { profile, database, simulation: profile === "simulation", portfolioDemo };
}

function loadConfig() {
  if (process.env.NODE_ENV !== "test") {
    require("dotenv").config({ path: path.join(projectRoot, process.env.APP_PROFILE === "simulation" ? ".env.simulation" : ".env"), quiet: true });
  }
  return resolveConfig();
}

module.exports = { resolveConfig, loadConfig };
