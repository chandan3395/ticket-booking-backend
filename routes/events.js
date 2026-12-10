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
    !name.trim() || name.length > 200 ||
    typeof venue !== "string" ||
    !venue.trim() || venue.length > 200 ||
    typeof starts_at !== "string" ||
    !Number.isInteger(capacity) ||
    capacity < 1 ||
    capacity > 10000 ||
    !Number.isSafeInteger(price_paise) ||
    price_paise < 1 || price_paise > 2147483647
  ) {
    return res.status(400).json({
      error: "Invalid event details, capacity, or price_paise",
    });
  }

  const startDate = new Date(starts_at);
  if (Number.isNaN(startDate.getTime())) {
    return res.status(400).json({ error: "starts_at must be a valid date" });
  }

  if (req.simulationRun && (capacity !== req.simulationRun.config_snapshot.fixture.capacity ||
      price_paise !== req.simulationRun.config_snapshot.fixture.pricePaise)) {
    return res.status(409).json({error:"Fixture must match the run configuration snapshot"});
  }
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const eventResult = await client.query(
      `INSERT INTO events (name, venue, starts_at, capacity, price_paise, simulation_run_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, name, venue, starts_at, capacity, price_paise`,
      [name.trim(), venue.trim(), startDate, capacity, price_paise, req.simulationRun?.id || null]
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

router.get("/:eventId/seats", async (req,res) => {
  const eventId=Number(req.params.eventId), afterId=Number(req.query.afterId || 0), limit=Number(req.query.limit || 100);
  if (![eventId,afterId,limit].every(Number.isInteger) || eventId<1 || eventId>2147483647 || afterId<0 || afterId>2147483647 || limit<1 || limit>500) {
    return res.status(400).json({error:"Invalid seat pagination"});
  }
  if (!(await pool.query("SELECT id FROM events WHERE id=$1",[eventId])).rowCount) return res.status(404).json({error:"Event not found"});
  const result=await pool.query("SELECT id,seat_number,status,hold_expires_at FROM seats WHERE event_id=$1 AND id>$2 ORDER BY id LIMIT $3",[eventId,afterId,limit+1]);
  const more=result.rows.length>limit, seats=result.rows.slice(0,limit);
  return res.json({seats,nextCursor:more ? seats[seats.length-1].id : null});
});
module.exports = router;
