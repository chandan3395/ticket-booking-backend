const { Pool } = require("pg");

if (process.env.NODE_ENV !== "test") {
  require("dotenv").config();
}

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

module.exports = pool;
