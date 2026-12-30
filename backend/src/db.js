const { Pool } = require("pg");

const runtime = require("./config/runtime").loadConfig();

const poolConfig =
  process.env.NODE_ENV === "test"
    ? {
        host: process.env.PGHOST,
        port: Number(process.env.PGPORT),
        database: process.env.PGDATABASE,
        user: process.env.PGUSER,
        password: process.env.PGPASSWORD,
        max: 10,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 2000,
      }
    : process.env.DATABASE_URL
      ? {
          connectionString: process.env.DATABASE_URL,
          max: 10,
          idleTimeoutMillis: 30000,
          connectionTimeoutMillis: 2000,
        }
      : {
          max: 10,
          idleTimeoutMillis: 30000,
          connectionTimeoutMillis: 2000,
        };

const pool = new Pool(poolConfig);

pool.on("error", (err) => {
  console.error("Unexpected idle database connection error:", err);
});

// Verify the actual server target before serving requests, including imported apps.
let verified;
pool.verifyDatabase = () => {
  if (!verified) verified = pool.query("SELECT current_database() AS name").then(({ rows }) => {
    if (runtime.database && rows[0].name !== runtime.database) {
      throw Object.assign(new Error("Connected database differs from configured target"), { code: "database_target_mismatch" });
    }
    if (runtime.profile === "development" && ["ticket_booking_test", "ticket_booking_simulation"].includes(rows[0].name)) {
      throw new Error("Development connected to a reserved database");
    }
    return rows[0].name;
  }).catch(error => { verified = undefined; throw error; });
  return verified;
};
pool.runtime = runtime;
module.exports = pool;
