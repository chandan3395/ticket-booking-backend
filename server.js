const express = require("express");
const pool = require("./db");
const eventRoutes = require("./routes/events");
const holdRoutes = require("./routes/holds");
const bookingRoutes = require("./routes/bookings");
const paymentRoutes = require("./routes/payments");

const app = express();

// The mock provider signs the exact raw JSON bytes. Preserve them before parsing JSON.
app.use(express.json({
  limit: "100kb",
  verify: (req, res, buffer) => {
    req.rawBody = Buffer.from(buffer);
  },
}));

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    message: "Ticket booking API is running",
  });
});

app.get("/events", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, name, venue, starts_at, capacity, price_paise
       FROM events ORDER BY id`
    );
    return res.status(200).json({
      status: "ok",
      count: result.rows.length,
      events: result.rows,
    });
  } catch (error) {
    console.error("Failed to fetch events:", error.message);
    return res.status(500).json({ error: "Could not fetch events" });
  }
});

app.get("/health/db", async (req, res) => {
  try {
    const result = await pool.query("SELECT current_database() AS database");
    return res.status(200).json({
      status: "ok",
      database: result.rows[0].database,
    });
  } catch (error) {
    console.error("Database health check failed:", error.message);
    return res.status(500).json({
      status: "error",
      message: "Database connection failed",
    });
  }
});

app.use("/events", eventRoutes);
app.use("/seats", holdRoutes);
app.use("/bookings", bookingRoutes);
app.use("/payments", paymentRoutes);

module.exports = app;
