const request = require("supertest");
const app = require("../src/server");
const pool = require("../src/db");

describe("Booking lifecycle endpoints", () => {
  let eventId;
  let seatId;
  let bookingId;

  async function createPendingBooking() {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const event = await client.query(
        `INSERT INTO events (name, venue, starts_at, capacity)
         VALUES ('Lifecycle Test', 'Test Venue', NOW() + INTERVAL '1 day', 1)
         RETURNING id`
      );
      eventId = event.rows[0].id;

      const seat = await client.query(
        `INSERT INTO seats (event_id, seat_number, status, hold_expires_at)
         VALUES ($1, 'S1', 'HELD', clock_timestamp() + INTERVAL '5 minutes')
         RETURNING id`,
        [eventId]
      );
      seatId = seat.rows[0].id;

      const booking = await client.query(
        `INSERT INTO bookings (seat_id, user_email, status, hold_expires_at)
         VALUES ($1, 'lifecycle-test@example.com', 'PENDING',
                 clock_timestamp() + INTERVAL '5 minutes')
         RETURNING id`,
        [seatId]
      );
      bookingId = booking.rows[0].id;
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

  beforeEach(createPendingBooking);
  afterEach(cleanup);

  test("retrieves a booking and its event/seat details", async () => {
    const response = await request(app).get(`/bookings/${bookingId}`);
    expect(response.status).toBe(200);
    expect(response.body.booking.id).toBe(bookingId);
    expect(response.body.booking.status).toBe("PENDING");
    expect(response.body.booking.event_name).toBe("Lifecycle Test");
  });

  test("returns 404 for a nonexistent booking", async () => {
    const response = await request(app).get("/bookings/999999999");
    expect(response.status).toBe(404);
  });

  test("cancels a pending booking and releases its seat", async () => {
    const response = await request(app).post(`/bookings/${bookingId}/cancel`);
    expect(response.status).toBe(200);

    const booking = await pool.query("SELECT status FROM bookings WHERE id = $1", [bookingId]);
    const seat = await pool.query("SELECT status, hold_expires_at FROM seats WHERE id = $1", [seatId]);
    expect(booking.rows[0].status).toBe("CANCELLED");
    expect(seat.rows[0].status).toBe("AVAILABLE");
    expect(seat.rows[0].hold_expires_at).toBeNull();
  });

  test("does not cancel a confirmed booking", async () => {
    await pool.query("UPDATE bookings SET status = 'CONFIRMED' WHERE id = $1", [bookingId]);
    await pool.query(
      "UPDATE seats SET status = 'BOOKED', hold_expires_at = NULL WHERE id = $1",
      [seatId]
    );

    const response = await request(app).post(`/bookings/${bookingId}/cancel`);
    expect(response.status).toBe(409);

    const seat = await pool.query("SELECT status FROM seats WHERE id = $1", [seatId]);
    expect(seat.rows[0].status).toBe("BOOKED");
  });

  test("does not confirm a cancelled booking again", async () => {
    await request(app).post(`/bookings/${bookingId}/cancel`);
    const { createPaymentIntent } = require("../src/services/paymentService");
    const result = await createPaymentIntent({bookingId, idempotencyKey: `cancelled:${bookingId}`});
    expect(result.outcome).toBe("booking_not_pending");
  });

  test("rejects invalid booking IDs", async () => {
    const response = await request(app).get("/bookings/abc");
    expect(response.status).toBe(400);
  });
});
