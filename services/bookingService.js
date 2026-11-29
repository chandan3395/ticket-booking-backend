const pool = require("../db");

// Must be called inside a transaction. All lifecycle mutations lock seat, then booking.
async function confirmBooking(client, bookingId) {
  const lookup = await client.query(
    "SELECT seat_id FROM bookings WHERE id = $1",
    [bookingId]
  );
  if (!lookup.rowCount) return { outcome: "not_found" };

  const seatId = lookup.rows[0].seat_id;
  const seatResult = await client.query(
    `SELECT id, status, hold_expires_at
     FROM seats WHERE id = $1 FOR UPDATE`,
    [seatId]
  );
  const bookingResult = await client.query(
    `SELECT id, seat_id, status, hold_expires_at
     FROM bookings WHERE id = $1 FOR UPDATE`,
    [bookingId]
  );
  if (!seatResult.rowCount || !bookingResult.rowCount) {
    return { outcome: "not_found" };
  }

  const seat = seatResult.rows[0];
  const booking = bookingResult.rows[0];
  if (booking.status !== "PENDING") return { outcome: "not_pending" };

  const clock = await client.query("SELECT clock_timestamp() AS now");
  const now = new Date(clock.rows[0].now);
  const expired =
    !seat.hold_expires_at ||
    !booking.hold_expires_at ||
    new Date(seat.hold_expires_at) <= now ||
    new Date(booking.hold_expires_at) <= now;

  if (seat.status === "HELD" && !expired) {
    await client.query(
      "UPDATE bookings SET status = 'CONFIRMED' WHERE id = $1",
      [bookingId]
    );
    await client.query(
      `UPDATE seats SET status = 'BOOKED', hold_expires_at = NULL
       WHERE id = $1 AND status = 'HELD'`,
      [seatId]
    );
    return { outcome: "confirmed" };
  }

  if (expired) {
    await client.query(
      "UPDATE bookings SET status = 'EXPIRED' WHERE id = $1 AND status = 'PENDING'",
      [bookingId]
    );
    if (seat.status === "HELD") {
      await client.query(
        `UPDATE seats SET status = 'AVAILABLE', hold_expires_at = NULL
         WHERE id = $1 AND status = 'HELD'`,
        [seatId]
      );
    }
    return { outcome: "hold_expired" };
  }

  return { outcome: "seat_unavailable" };
}

async function confirmBookingTransaction(bookingId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await confirmBooking(client, bookingId);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch (rollbackError) {
      console.error("Rollback failed:", rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function cancelBookingTransaction(bookingId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const lookup = await client.query(
      "SELECT seat_id FROM bookings WHERE id = $1",
      [bookingId]
    );
    if (!lookup.rowCount) {
      await client.query("COMMIT");
      return { outcome: "not_found" };
    }

    const seatId = lookup.rows[0].seat_id;
    const seatResult = await client.query(
      `SELECT id, status, hold_expires_at FROM seats WHERE id = $1 FOR UPDATE`,
      [seatId]
    );
    const bookingResult = await client.query(
      `SELECT id, seat_id, status, hold_expires_at FROM bookings WHERE id = $1 FOR UPDATE`,
      [bookingId]
    );
    if (!seatResult.rowCount || !bookingResult.rowCount) {
      await client.query("COMMIT");
      return { outcome: "not_found" };
    }

    const seat = seatResult.rows[0];
    const booking = bookingResult.rows[0];
    if (booking.status !== "PENDING") {
      await client.query("COMMIT");
      return { outcome: "not_cancellable", status: booking.status };
    }

    const clock = await client.query("SELECT clock_timestamp() AS now");
    const now = new Date(clock.rows[0].now);
    const expired =
      !booking.hold_expires_at ||
      new Date(booking.hold_expires_at) <= now ||
      (seat.status === "HELD" &&
        (!seat.hold_expires_at || new Date(seat.hold_expires_at) <= now));

    if (expired) {
      await client.query(
        "UPDATE bookings SET status = 'EXPIRED' WHERE id = $1 AND status = 'PENDING'",
        [bookingId]
      );
      if (seat.status === "HELD") {
        await client.query(
          `UPDATE seats SET status = 'AVAILABLE', hold_expires_at = NULL
           WHERE id = $1 AND status = 'HELD'`,
          [seatId]
        );
      }
      await client.query("COMMIT");
      return { outcome: "expired" };
    }

    if (seat.status !== "HELD") {
      await client.query("COMMIT");
      return { outcome: "seat_unavailable" };
    }

    await client.query(
      "UPDATE bookings SET status = 'CANCELLED' WHERE id = $1 AND status = 'PENDING'",
      [bookingId]
    );
    await client.query(
      `UPDATE seats SET status = 'AVAILABLE', hold_expires_at = NULL
       WHERE id = $1 AND status = 'HELD'`,
      [seatId]
    );

    await client.query("COMMIT");
    return { outcome: "cancelled" };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch (rollbackError) {
      console.error("Rollback failed:", rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function getBooking(bookingId) {
  const result = await pool.query(
    `SELECT b.id, b.seat_id, b.user_email, b.status,
            b.hold_expires_at, b.created_at,
            s.seat_number, s.status AS seat_status,
            e.id AS event_id, e.name AS event_name, e.venue,
            e.starts_at, e.price_paise
     FROM bookings b
     JOIN seats s ON s.id = b.seat_id
     JOIN events e ON e.id = s.event_id
     WHERE b.id = $1`,
    [bookingId]
  );
  return result.rows[0] || null;
}

module.exports = {
  confirmBooking,
  confirmBookingTransaction,
  cancelBookingTransaction,
  getBooking,
};
