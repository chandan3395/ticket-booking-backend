
const pool = require("../db");
const { confirmBookingTransaction } = require("../services/bookingService");

describe("Booking confirmation", () => {
  let eventId;
  let seatId;
  let bookingId;

  async function createPendingBooking() {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const eventResult = await client.query(
        `INSERT INTO events (name, venue, starts_at, capacity)
         VALUES ('Confirmation Test', 'Test Venue',
                 NOW() + INTERVAL '1 day', 1)
         RETURNING id`
      );

      eventId = eventResult.rows[0].id;

      const seatResult = await client.query(
        `INSERT INTO seats (event_id, seat_number, status, hold_expires_at)
         VALUES ($1, 'S1', 'HELD', clock_timestamp() + INTERVAL '5 minutes')
         RETURNING id`,
        [eventId]
      );

      seatId = seatResult.rows[0].id;

      const bookingResult = await client.query(
        `INSERT INTO bookings
           (seat_id, user_email, status, hold_expires_at)
         VALUES ($1, 'confirmation-test@example.com', 'PENDING',
                 clock_timestamp() + INTERVAL '5 minutes')
         RETURNING id`,
        [seatId]
      );

      bookingId = bookingResult.rows[0].id;

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async function cleanup() {
    if (seatId) {
      await pool.query("DELETE FROM bookings WHERE seat_id = $1", [seatId]);
    }

    if (eventId) {
      await pool.query("DELETE FROM events WHERE id = $1", [eventId]);
    }

    eventId = undefined;
    seatId = undefined;
    bookingId = undefined;
  }

  beforeEach(createPendingBooking);
  afterEach(cleanup);

  test("confirms a valid booking and books its seat", async () => {
    const result = await confirmBookingTransaction(bookingId);

    expect(result.outcome).toBe("confirmed");

    const booking = await pool.query(
      "SELECT status FROM bookings WHERE id = $1",
      [bookingId]
    );

    const seat = await pool.query(
      "SELECT status, hold_expires_at FROM seats WHERE id = $1",
      [seatId]
    );

    expect(booking.rows[0].status).toBe("CONFIRMED");
    expect(seat.rows[0].status).toBe("BOOKED");
    expect(seat.rows[0].hold_expires_at).toBeNull();
  });

  test("rejects an expired hold", async () => {
    await pool.query(
      `UPDATE seats
       SET hold_expires_at = clock_timestamp() - INTERVAL '1 minute'
       WHERE id = $1`,
      [seatId]
    );

    await pool.query(
      `UPDATE bookings
       SET hold_expires_at = clock_timestamp() - INTERVAL '1 minute'
       WHERE id = $1`,
      [bookingId]
    );

    const result = await confirmBookingTransaction(bookingId);

    expect(result.outcome).toBe("hold_expired");

    const seat = await pool.query(
      "SELECT status FROM seats WHERE id = $1",
      [seatId]
    );

    expect(seat.rows[0].status).toBe("AVAILABLE");

    const booking = await pool.query(
      "SELECT status FROM bookings WHERE id = $1",
      [bookingId]
    );
    expect(booking.rows[0].status).toBe("EXPIRED");
  });

  test("does not confirm the same booking twice", async () => {
    const first = await confirmBookingTransaction(bookingId);
    const second = await confirmBookingTransaction(bookingId);

    expect(first.outcome).toBe("confirmed");
    expect(second.outcome).toBe("not_pending");
  });

  test("returns not_found for a nonexistent booking", async () => {
    const result = await confirmBookingTransaction(999999999);

    expect(result.outcome).toBe("not_found");
  });

  test("allows only one concurrent confirmation to succeed", async () => {
    const results = await Promise.all([
      confirmBookingTransaction(bookingId),
      confirmBookingTransaction(bookingId),
    ]);

    expect(results.filter((r) => r.outcome === "confirmed")).toHaveLength(1);
    expect(results.filter((r) => r.outcome === "not_pending")).toHaveLength(1);
  });
});
