const express = require("express");
const pool = require("../db");

const router = express.Router();

router.post("/:seatId/hold", async (req, res) => {
  const seatId = Number(req.params.seatId);
  const { user_email } = req.body;

  if (
    !Number.isSafeInteger(seatId) ||
    seatId < 1 || seatId > 2147483647 ||
    typeof user_email !== "string" || user_email.length > 255 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user_email)
  ) {
    return res.status(400).json({
      error: "A valid seat ID and email are required",
    });
  }

  let client;

  try {
    client = await pool.connect();

    await client.query("BEGIN");

    const seatResult = await client.query(
      `SELECT id, status, hold_expires_at
       FROM seats
       WHERE id = $1
       FOR UPDATE`,
      [seatId],
    );

    if (seatResult.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Seat not found" });
    }

    const seat = seatResult.rows[0];

    const nowResult = await client.query("SELECT clock_timestamp() AS now");
    const now = nowResult.rows[0].now;

    if (seat.status === "BOOKED") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Seat is already booked" });
    }

    if (
      seat.status === "HELD" &&
      new Date(seat.hold_expires_at) > new Date(now)
    ) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Seat is already held" });
    }

    // Lock the pending booking after locking the seat.
    // Maintain the consistent lock order: seat -> booking.
    const pendingBookingResult = await client.query(
      `SELECT id, hold_expires_at
   FROM bookings
   WHERE seat_id = $1
     AND status = 'PENDING'
   FOR UPDATE`,
      [seatId],
    );

    if (pendingBookingResult.rowCount > 0) {
      const pendingBooking = pendingBookingResult.rows[0];

      // A pending booking with a future expiry must not be overwritten.
      if (
        !pendingBooking.hold_expires_at ||
        new Date(pendingBooking.hold_expires_at) > new Date(now)
      ) {
        await client.query("ROLLBACK");

        return res.status(409).json({
          error: "Seat has an inconsistent booking state",
        });
      }

      // Expire the stale booking before creating a new one.
      await client.query(
        `UPDATE bookings
     SET status = 'EXPIRED'
     WHERE id = $1 AND status = 'PENDING'`,
        [pendingBooking.id],
      );
    }
    const bookingResult = await client.query(
      `INSERT INTO bookings (seat_id, user_email, status, hold_expires_at)
       VALUES ($1, $2, 'PENDING', clock_timestamp() + $3 * INTERVAL '1 millisecond')
       RETURNING id, seat_id, user_email, status, hold_expires_at`,
      [seatId, user_email.trim(), (process.env.NODE_ENV!=='production'||pool.runtime.portfolioDemo)&&req.simulationRun
        ? require('../simulation/scenarioSchema').executionConfig(req.simulationRun.config_snapshot).payment.experiments?.holdTtlMs??300000 :300000],
    );

    const booking = bookingResult.rows[0];

    await client.query(
      `UPDATE seats
       SET status = 'HELD', hold_expires_at = $2
       WHERE id = $1`,
      [seatId, booking.hold_expires_at],
    );

    await client.query("COMMIT");

    return res.status(201).json({
      message: "Seat held successfully",
      booking,
    });
  } catch (error) {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Rollback failed:", rollbackError.message);
      }
    }

    if (error.code === "23505") {
      return res.status(409).json({
        error: "Seat already has an active booking",
      });
    }

    console.error("Seat hold failed:", error.message);

    return res.status(500).json({
      error: "Could not hold seat",
    });
  } finally {
    if (client) {
      client.release();
    }
  }
});

module.exports = router;
