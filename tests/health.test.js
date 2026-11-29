const request = require("supertest");
const app = require("../server");
const pool = require("../db");

describe("Health endpoint", () => {
  test("GET /health returns 200", async () => {
    const response = await request(app).get("/health");

    expect(response.statusCode).toBe(200);
  });
});

describe("Test database configuration", () => {
  test("connects to ticket_booking_test", async () => {
    const result = await pool.query(
      "SELECT current_database() AS database_name"
    );

    expect(result.rows[0].database_name).toBe("ticket_booking_test");
  });
});

