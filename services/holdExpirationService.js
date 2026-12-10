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

    // Closed simulation runs retain partial evidence until explicitly reopened.
    // Recheck under a shared run lock so a stale candidate cannot race termination.
    const run = await client.query(`SELECT r.status FROM simulation_runs r
      JOIN events e ON e.simulation_run_id=r.id JOIN seats s ON s.event_id=e.id
      WHERE s.id=$1 FOR SHARE OF r`, [seatId]);
    if (run.rowCount && !["PREPARING", "RUNNING", "STOPPING"].includes(run.rows[0].status)) {
      await client.query("COMMIT");
      return { outcome: "not_expired" };
    }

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
    `SELECT s.id
     FROM seats s JOIN events e ON e.id=s.event_id
     LEFT JOIN simulation_runs r ON r.id=e.simulation_run_id
     WHERE s.status = 'HELD'
       AND s.hold_expires_at <= clock_timestamp()
       AND (r.id IS NULL OR r.status IN ('PREPARING','RUNNING','STOPPING'))
     ORDER BY s.hold_expires_at ASC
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
