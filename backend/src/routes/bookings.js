const express = require("express");
const {
  getBooking,
  cancelBookingTransaction,
} = require("../services/bookingService");

const router = express.Router();

function parseBookingId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

router.get("/:bookingId", async (req, res) => {
  const bookingId = parseBookingId(req.params.bookingId);

  if (!bookingId) {
    return res.status(400).json({ error: "Invalid booking ID" });
  }

  try {
    const booking = await getBooking(bookingId);

    if (!booking) {
      return res.status(404).json({ error: "Booking not found" });
    }

    return res.status(200).json({ booking });
  } catch (error) {
    console.error("Booking lookup failed:", error.message);
    return res.status(500).json({ error: "Could not retrieve booking" });
  }
});

router.post("/:bookingId/cancel", async (req, res) => {
  const bookingId = parseBookingId(req.params.bookingId);

  if (!bookingId) {
    return res.status(400).json({ error: "Invalid booking ID" });
  }

  try {
    const result = await cancelBookingTransaction(bookingId);

    if (result.outcome === "not_found") {
      return res.status(404).json({ error: "Booking not found" });
    }

    if (result.outcome === "not_cancellable") {
      return res.status(409).json({
        error: `Booking cannot be cancelled from status ${result.status}`,
      });
    }

    if (result.outcome === "seat_unavailable") {
      return res.status(409).json({
        error: "Booking and seat state are inconsistent; manual review required",
      });
    }

    if (result.outcome === "expired") {
      return res.status(409).json({
        error: "The hold has expired",
        booking_status: "EXPIRED",
      });
    }

    return res.status(200).json({
      message: "Booking cancelled and seat released",
      booking_status: "CANCELLED",
    });
  } catch (error) {
    console.error("Booking cancellation failed:", error.message);
    return res.status(500).json({ error: "Could not cancel booking" });
  }
});

module.exports = router;
