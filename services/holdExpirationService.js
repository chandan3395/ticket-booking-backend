const pool = require("../db");

// A single-seat expiration operation. Lock order is seat, then booking,
// matching the hold, confirm, and cancel paths.
async function expireHold(seatId) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const seatResult = await client.query(
      `SELECT id, status, hold_expires_at
       FROM seats WHERE id = $1 FOR UPDATE`,
      [seatId]
    );

    if (seatResult.rowCount === 0) {
      await client.query("COMMIT");
      return { outcome: "not_found" };
    }

    const seat = seatResult.rows[0];

    if (seat.status !== "HELD" || !seat.hold_expires_at) {
      await client.query("COMMIT");
      return { outcome: "not_expired" };
    }

    const timeResult = await client.query(
      "SELECT clock_timestamp() AS now"
    );
    const now = timeResult.rows[0].now;

    if (new Date(seat.hold_expires_at) > new Date(now)) {
      await client.query("COMMIT");
      return { outcome: "not_expired" };
    }

    // Lock the current pending booking only after locking its seat.
    const bookingResult = await client.query(
      `SELECT id, status
       FROM bookings
       WHERE seat_id = $1 AND status = 'PENDING'
       FOR UPDATE`,
      [seatId]
    );

    if (bookingResult.rowCount > 0) {
      await client.query(
        `UPDATE bookings SET status = 'EXPIRED'
         WHERE id = $1 AND status = 'PENDING'`,
        [bookingResult.rows[0].id]
      );
    }

    // The seat was re-read under lock. Only release it if it is still HELD.
    await client.query(
      `UPDATE seats
       SET status = 'AVAILABLE', hold_expires_at = NULL
       WHERE id = $1 AND status = 'HELD'`,
      [seatId]
    );

    await client.query("COMMIT");
    return { outcome: "expired" };
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error("Rollback failed:", rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function expireExpiredHolds({ limit = 100 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error("limit must be an integer between 1 and 1000");
  }

  // This is a candidate scan only. Each candidate is rechecked under a
  // row lock by expireHold(), so stale candidates cannot release re-held seats.
  const candidates = await pool.query(
    `SELECT id
     FROM seats
     WHERE status = 'HELD'
       AND hold_expires_at <= clock_timestamp()
     ORDER BY hold_expires_at ASC
     LIMIT $1`,
    [limit]
  );

  const results = [];
  for (const row of candidates.rows) {
    results.push(await expireHold(row.id));
  }

  return {
    scanned: candidates.rowCount,
    expired: results.filter((result) => result.outcome === "expired").length,
    results,
  };
}

module.exports = { expireHold, expireExpiredHolds };
