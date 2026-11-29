const express = require("express");
const crypto = require("node:crypto");
const {
  createPaymentIntent,
  getPayment,
  processRazorpayWebhook,
} = require("../services/paymentService");
const { verifyWebhookSignature } = require("../services/razorpayClient");

const router = express.Router();

function parsePositiveId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

router.post("/webhooks/razorpay", async (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) {
    return res.status(503).json({ error: "Payment webhook is not configured" });
  }

  const signature = req.get("x-razorpay-signature");
  if (!verifyWebhookSignature(req.rawBody, signature, secret)) {
    return res.status(400).json({ error: "Invalid webhook signature" });
  }

  const eventType = req.body?.event;
  const eventId =
    req.get("x-razorpay-event-id") ||
    crypto.createHash("sha256").update(req.rawBody).digest("hex");

  try {
    const result = await processRazorpayWebhook({
      eventId,
      eventType,
      payload: req.body,
    });

    if (result.outcome === "unknown_order") {
      // Ask Razorpay to retry; a local order write may still be finishing.
      return res.status(503).json({ error: "Payment order not yet available" });
    }

    if (result.outcome === "payment_mismatch") {
      console.error("Razorpay webhook mismatch; payment requires review", eventId);
    }

    return res.status(200).json({ received: true, outcome: result.outcome });
  } catch (error) {
    console.error("Razorpay webhook processing failed:", error.message);
    return res.status(500).json({ error: "Webhook processing failed" });
  }
});

router.post("/bookings/:bookingId/payments", async (req, res) => {
  const bookingId = parsePositiveId(req.params.bookingId);
  if (!bookingId) {
    return res.status(400).json({ error: "Invalid booking ID" });
  }

  const idempotencyKey = req.get("Idempotency-Key");
  if (!idempotencyKey) {
    return res.status(400).json({ error: "Idempotency-Key header is required" });
  }

  try {
    const result = await createPaymentIntent({ bookingId, idempotencyKey });

    if (result.outcome === "invalid_idempotency_key") {
      return res.status(400).json({ error: "Invalid Idempotency-Key" });
    }
    if (result.outcome === "booking_not_found") {
      return res.status(404).json({ error: "Booking not found" });
    }
    if (result.outcome === "booking_not_pending") {
      return res.status(409).json({
        error: `Booking is not payable from status ${result.status}`,
      });
    }
    if (result.outcome === "hold_expired") {
      return res.status(409).json({ error: "The booking hold has expired" });
    }
    if (result.outcome === "idempotency_key_conflict") {
      return res.status(409).json({
        error: "This Idempotency-Key was already used for another booking",
      });
    }
    if (result.outcome === "active_payment_exists") {
      return res.status(409).json({
        error: "A payment attempt is already active for this booking",
      });
    }
    if (result.outcome === "existing") {
      const payment = result.payment;
      if (payment.status === "INITIATING") {
        return res.status(202).json({ payment, message: "Payment order is being created" });
      }
      return res.status(200).json({
        payment,
        ...(result.checkout ? { checkout: result.checkout } : {}),
      });
    }
    if (result.outcome === "created") {
      return res.status(201).json({
        message: "Payment order created",
        payment: result.payment,
        checkout: result.checkout,
      });
    }

    return res.status(500).json({ error: "Unexpected payment result" });
  } catch (error) {
    console.error("Payment intent creation failed:", error.message);
    return res.status(502).json({
      error: "Could not create payment order. Check payment configuration and provider status.",
    });
  }
});

router.get("/:paymentId", async (req, res) => {
  const paymentId = parsePositiveId(req.params.paymentId);
  if (!paymentId) {
    return res.status(400).json({ error: "Invalid payment ID" });
  }

  try {
    const payment = await getPayment(paymentId);
    if (!payment) {
      return res.status(404).json({ error: "Payment not found" });
    }
    return res.status(200).json({ payment });
  } catch (error) {
    console.error("Payment lookup failed:", error.message);
    return res.status(500).json({ error: "Could not retrieve payment" });
  }
});

module.exports = router;
