const request = require("supertest");
const app = require("../src/server");
const pool = require("../src/db");
const { expireHold, expireExpiredHolds } = require("../src/services/holdExpirationService");

describe("Hold expiration service", () => {
  let eventId;
  let seatId;
  let bookingId;

  async function createFixture({ seatStatus = "HELD", expired = true, bookingStatus = "PENDING" } = {}) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const event = await client.query(
        `INSERT INTO events (name, venue, starts_at, capacity)
         VALUES ('Expiration Test', 'Test Venue', NOW() + INTERVAL '1 day', 1)
         RETURNING id`
      );
      eventId = event.rows[0].id;

      // Use a fixed SQL expression selected from known test values. This avoids
      // PostgreSQL inferring conflicting types for a reused bind parameter.
      const seatExpiryExpression =
        seatStatus !== "HELD"
          ? "NULL"
          : expired
            ? "clock_timestamp() - INTERVAL '1 minute'"
            : "clock_timestamp() + INTERVAL '5 minutes'";

      const seat = await client.query(
        `INSERT INTO seats (event_id, seat_number, status, hold_expires_at)
         VALUES ($1, 'S1', $2, ${seatExpiryExpression})
         RETURNING id`,
        [eventId, seatStatus]
      );
      seatId = seat.rows[0].id;

      const holdExpiry = expired
        ? "clock_timestamp() - INTERVAL '1 minute'"
        : "clock_timestamp() + INTERVAL '5 minutes'";

      if (bookingStatus) {
        const booking = await client.query(
          `INSERT INTO bookings (seat_id, user_email, status, hold_expires_at)
           VALUES ($1, 'expiration-test@example.com', $2, ${bookingStatus === "CONFIRMED" ? "clock_timestamp() + INTERVAL '5 minutes'" : holdExpiry})
           RETURNING id`,
          [seatId, bookingStatus]
        );
        bookingId = booking.rows[0].id;
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async function cleanup() {
    if (seatId) await pool.query("DELETE FROM bookings WHERE seat_id = $1", [seatId]);
    if (eventId) await pool.query("DELETE FROM events WHERE id = $1", [eventId]);
    eventId = seatId = bookingId = undefined;
  }

  beforeEach(() => createFixture());
  afterEach(cleanup);

  test("expires a stale pending booking and releases its seat", async () => {
    const result = await expireHold(seatId);
    expect(result.outcome).toBe("expired");

    const booking = await pool.query("SELECT status FROM bookings WHERE id = $1", [bookingId]);
    const seat = await pool.query("SELECT status, hold_expires_at FROM seats WHERE id = $1", [seatId]);

    expect(booking.rows[0].status).toBe("EXPIRED");
    expect(seat.rows[0].status).toBe("AVAILABLE");
    expect(seat.rows[0].hold_expires_at).toBeNull();
  });

  test("does not expire a hold whose expiry is still in the future", async () => {
    await pool.query(
      `UPDATE seats SET hold_expires_at = clock_timestamp() + INTERVAL '5 minutes' WHERE id = $1`,
      [seatId]
    );
    await pool.query(
      `UPDATE bookings SET hold_expires_at = clock_timestamp() + INTERVAL '5 minutes' WHERE id = $1`,
      [bookingId]
    );

    const result = await expireHold(seatId);
    expect(result.outcome).toBe("not_expired");

    const seat = await pool.query("SELECT status FROM seats WHERE id = $1", [seatId]);
    const booking = await pool.query("SELECT status FROM bookings WHERE id = $1", [bookingId]);
    expect(seat.rows[0].status).toBe("HELD");
    expect(booking.rows[0].status).toBe("PENDING");
  });

  test("never releases a booked seat", async () => {
    await pool.query(
      `UPDATE bookings SET status = 'CONFIRMED' WHERE id = $1`,
      [bookingId]
    );
    await pool.query(
      `UPDATE seats SET status = 'BOOKED', hold_expires_at = NULL WHERE id = $1`,
      [seatId]
    );

    const result = await expireHold(seatId);
    expect(result.outcome).toBe("not_expired");

    const seat = await pool.query("SELECT status FROM seats WHERE id = $1", [seatId]);
    expect(seat.rows[0].status).toBe("BOOKED");
  });

  test("batch expiration releases expired holds", async () => {
    const result = await expireExpiredHolds({ limit: 100 });
    expect(result.expired).toBeGreaterThanOrEqual(1);

    const seat = await pool.query("SELECT status FROM seats WHERE id = $1", [seatId]);
    expect(seat.rows[0].status).toBe("AVAILABLE");
  });

  test("concurrent expiration attempts remain safe", async () => {
    const results = await Promise.all([expireHold(seatId), expireHold(seatId)]);
    expect(results.filter((r) => r.outcome === "expired")).toHaveLength(1);
    expect(results.filter((r) => r.outcome === "not_expired")).toHaveLength(1);

    const seat = await pool.query("SELECT status FROM seats WHERE id = $1", [seatId]);
    expect(seat.rows[0].status).toBe("AVAILABLE");
  });

  test("concurrent expiration and re-hold do not release the new hold", async () => {
    const [expirationResult, holdResponse] = await Promise.all([
      expireHold(seatId),
      request(app)
        .post(`/seats/${seatId}/hold`)
        .send({ user_email: "rehold-race@example.com" }),
    ]);

    expect(["expired", "not_expired"]).toContain(expirationResult.outcome);
    expect(holdResponse.status).toBe(201);

    const state = await pool.query(
      `SELECT s.status AS seat_status, s.hold_expires_at,
              COUNT(b.id) FILTER (WHERE b.status = 'PENDING')::int AS pending_count
       FROM seats s
       LEFT JOIN bookings b ON b.seat_id = s.id
       WHERE s.id = $1
       GROUP BY s.id`,
      [seatId]
    );

    expect(state.rows[0].seat_status).toBe("HELD");
    expect(new Date(state.rows[0].hold_expires_at).getTime()).toBeGreaterThan(Date.now());
    expect(state.rows[0].pending_count).toBe(1);
  });
});
