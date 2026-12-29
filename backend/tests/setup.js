require("dotenv").config({ path: require("node:path").resolve(__dirname, "../../.env.test"), override: true, quiet: true });

const databaseName = process.env.PGDATABASE;
if (databaseName !== "ticket_booking_test") {
  throw new Error(
    `Unsafe test database: expected ticket_booking_test, got ${databaseName}`
  );
}

afterAll(async () => {
  await require("../src/db").end();
});
