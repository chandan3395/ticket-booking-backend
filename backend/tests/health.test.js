const request = require("supertest");
const app = require("../src/server");
const pool = require("../src/db");

describe("Health endpoint", () => {
  test('event listing is bounded and validates pagination',async()=>{
    const result=await request(app).get('/events?limit=1');
    expect(result.status).toBe(200);expect(result.body.events.length).toBeLessThanOrEqual(1);
    expect(result.body).toHaveProperty('nextCursor');
    expect((await request(app).get('/events?limit=501')).status).toBe(400);
    expect((await request(app).get('/events?afterId=-1')).status).toBe(400);
  });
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

