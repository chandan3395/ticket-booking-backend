const express = require("express");
const pool = require("../db");

const router = express.Router();

router.post("/", async (req, res) => {
  const { name, venue, starts_at, capacity } = req.body;
  const configuredDefault = Number(process.env.DEFAULT_TICKET_PRICE_PAISE || 10000);
  const price_paise = req.body.price_paise === undefined
    ? configuredDefault
    : req.body.price_paise;

  if (
    typeof name !== "string" ||
    !name.trim() ||
    typeof venue !== "string" ||
    !venue.trim() ||
    typeof starts_at !== "string" ||
    !Number.isInteger(capacity) ||
    capacity < 1 ||
    capacity > 10000 ||
    !Number.isSafeInteger(price_paise) ||
    price_paise < 1
  ) {
    return res.status(400).json({
      error: "Invalid event details, capacity, or price_paise",
    });
  }

  const startDate = new Date(starts_at);
  if (Number.isNaN(startDate.getTime())) {
    return res.status(400).json({ error: "starts_at must be a valid date" });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const eventResult = await client.query(
      `INSERT INTO events (name, venue, starts_at, capacity, price_paise)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, venue, starts_at, capacity, price_paise`,
      [name.trim(), venue.trim(), startDate, capacity, price_paise]
    );

    const event = eventResult.rows[0];
    await client.query(
      `INSERT INTO seats (event_id, seat_number)
       SELECT $1, 'S' || generate_series(1, $2)`,
      [event.id, capacity]
    );

    await client.query("COMMIT");
    return res.status(201).json({
      message: "Event created successfully",
      event,
      seats_created: capacity,
    });
  } catch (error) {
    if (client) {
      try { await client.query("ROLLBACK"); } catch (rollbackError) {
        console.error("Event rollback failed:", rollbackError.message);
      }
    }
    console.error("Event creation failed:", error.message);
    return res.status(500).json({ error: "Could not create event" });
  } finally {
    if (client) client.release();
  }
});

module.exports = router;
