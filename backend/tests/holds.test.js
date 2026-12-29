const request = require("supertest");
const app = require("../src/server");
const pool = require("../src/db");

describe("Seat hold integration tests", () => {
  test.each([
    ['/seats/2147483648/hold', 'test@example.test'],
    ['/seats/1/hold', 'a'.repeat(250)+'@example.test'],
  ])('rejects out-of-schema input before SQL: %s', async (endpoint,email) => {
    const response=await request(app).post(endpoint).send({user_email:email});
    expect(response.status).toBe(400);
  });
  let eventId;
  let seatId;

  // Give each test its own event and seat.
  beforeEach(async () => {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const eventResult = await client.query(
        `INSERT INTO events (name, venue, starts_at, capacity)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        ["Automated Test Event", "Test Venue", "2027-01-15T10:00:00Z", 1],
      );

      eventId = eventResult.rows[0].id;

      const seatResult = await client.query(
        `INSERT INTO seats (event_id, seat_number)
         VALUES ($1, $2)
         RETURNING id`,
        [eventId, "TEST-S1"],
      );

      seatId = seatResult.rows[0].id;

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });

  // Remove dependent bookings before deleting the event.
  afterEach(async () => {
    if (seatId) {
      await pool.query("DELETE FROM bookings WHERE seat_id = $1", [seatId]);
    }

    if (eventId) {
      await pool.query("DELETE FROM events WHERE id = $1", [eventId]);
    }

    eventId = undefined;
    seatId = undefined;
  });

  test("creates a hold for an available seat", async () => {
    const response = await request(app)
      .post(`/seats/${seatId}/hold`)
      .send({ user_email: "first@example.com" });

    expect(response.statusCode).toBe(201);
    expect(response.body.booking.status).toBe("PENDING");
    expect(response.body.booking.seat_id).toBe(seatId);

    const result = await pool.query(
      `SELECT s.status AS seat_status,
              s.hold_expires_at AS seat_expiry,
              b.status AS booking_status,
              b.hold_expires_at AS booking_expiry
       FROM seats s
       JOIN bookings b ON b.seat_id = s.id
       WHERE s.id = $1`,
      [seatId],
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].seat_status).toBe("HELD");
    expect(result.rows[0].booking_status).toBe("PENDING");

    expect(new Date(result.rows[0].seat_expiry).getTime()).toBe(
      new Date(result.rows[0].booking_expiry).getTime(),
    );

    expect(new Date(result.rows[0].seat_expiry).getTime()).toBeGreaterThan(
      Date.now(),
    );
  });

  test("rejects a second hold while the first hold is active", async () => {
    const first = await request(app)
      .post(`/seats/${seatId}/hold`)
      .send({ user_email: "first@example.com" });

    const second = await request(app)
      .post(`/seats/${seatId}/hold`)
      .send({ user_email: "second@example.com" });

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(409);
    expect(second.body.error).toBe("Seat is already held");

    const result = await pool.query(
      `SELECT id, user_email, status
       FROM bookings
       WHERE seat_id = $1
       ORDER BY id`,
      [seatId],
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].user_email).toBe("first@example.com");
    expect(result.rows[0].status).toBe("PENDING");
  });

  test("returns 404 for a nonexistent seat", async () => {
    const response = await request(app)
      .post("/seats/2147483647/hold")
      .send({ user_email: "user@example.com" });

    expect(response.statusCode).toBe(404);
    expect(response.body.error).toBe("Seat not found");
  });

  test.each([
    ["missing email", {}],
    ["invalid email", { user_email: "not-an-email" }],
    ["non-string email", { user_email: 123 }],
    ["empty email", { user_email: "" }],
  ])("returns 400 for %s", async (_description, body) => {
    const response = await request(app)
      .post(`/seats/${seatId}/hold`)
      .send(body);

    expect(response.statusCode).toBe(400);
  });

  test.each(["abc", "0", "-1", "1.5"])(
    "returns 400 for invalid seat ID %s",
    async (invalidSeatId) => {
      const response = await request(app)
        .post(`/seats/${invalidSeatId}/hold`)
        .send({ user_email: "user@example.com" });

      expect(response.statusCode).toBe(400);
    },
  );

  test("reclaims an expired hold and expires the previous booking", async () => {
    const first = await request(app)
      .post(`/seats/${seatId}/hold`)
      .send({ user_email: "first@example.com" });

    expect(first.statusCode).toBe(201);

    // Simulate expiry without waiting five minutes.
    // Update both records to keep their timestamps consistent.
    await pool.query(
      `UPDATE seats
       SET hold_expires_at = clock_timestamp() - INTERVAL '1 minute'
       WHERE id = $1`,
      [seatId],
    );

    await pool.query(
      `UPDATE bookings
       SET hold_expires_at = clock_timestamp() - INTERVAL '1 minute'
       WHERE seat_id = $1 AND status = 'PENDING'`,
      [seatId],
    );

    const second = await request(app)
      .post(`/seats/${seatId}/hold`)
      .send({ user_email: "second@example.com" });

    expect(second.statusCode).toBe(201);
    expect(second.body.booking.status).toBe("PENDING");

    const result = await pool.query(
      `SELECT user_email, status
       FROM bookings
       WHERE seat_id = $1
       ORDER BY id`,
      [seatId],
    );

    expect(result.rows).toHaveLength(2);
    expect(result.rows[0].status).toBe("EXPIRED");
    expect(result.rows[0].user_email).toBe("first@example.com");
    expect(result.rows[1].status).toBe("PENDING");
    expect(result.rows[1].user_email).toBe("second@example.com");
  });

  test("allows exactly one successful hold under concurrent requests", async () => {
    const requestCount = 20;

    const responses = await Promise.all(
      Array.from({ length: requestCount }, (_, index) =>
        request(app)
          .post(`/seats/${seatId}/hold`)
          .send({ user_email: `concurrent${index}@example.com` }),
      ),
    );

    const successes = responses.filter(
      (response) => response.statusCode === 201,
    );

    const conflicts = responses.filter(
      (response) => response.statusCode === 409,
    );

    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(requestCount - 1);

    const result = await pool.query(
      `SELECT
         s.status AS seat_status,
         COUNT(b.id) FILTER (
           WHERE b.status = 'PENDING'
         ) AS active_bookings
       FROM seats s
       LEFT JOIN bookings b ON b.seat_id = s.id
       WHERE s.id = $1
       GROUP BY s.id, s.status`,
      [seatId],
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].seat_status).toBe("HELD");
    expect(Number(result.rows[0].active_bookings)).toBe(1);
  });

  test("repairs an expired pending booking when the seat is AVAILABLE", async () => {
    // Create the stale booking directly in the database.
    await pool.query(
      `INSERT INTO bookings
       (seat_id, user_email, status, hold_expires_at)
     VALUES (
       $1,
       $2,
       'PENDING',
       clock_timestamp() - INTERVAL '1 minute'
     )`,
      [seatId, "stale@example.com"],
    );

    const response = await request(app)
      .post(`/seats/${seatId}/hold`)
      .send({ user_email: "new-user@example.com" });

    expect(response.statusCode).toBe(201);

    const result = await pool.query(
      `SELECT s.status AS seat_status,
            b.user_email,
            b.status AS booking_status
     FROM seats s
     JOIN bookings b ON b.seat_id = s.id
     WHERE s.id = $1
     ORDER BY b.id`,
      [seatId],
    );

    expect(result.rows).toHaveLength(2);

    expect(result.rows[0].booking_status).toBe("EXPIRED");
    expect(result.rows[1].booking_status).toBe("PENDING");

    expect(result.rows[1].user_email).toBe("new-user@example.com");
    expect(result.rows[1].seat_status).toBe("HELD");
  });
});
