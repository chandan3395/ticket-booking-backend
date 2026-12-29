const express = require("express");
const {
  createPaymentIntent,
  getPayment,
  receivePaymentEvent,
  simulatePaymentOutcome,
} = require("../services/paymentService");

const router = express.Router();

function parsePositiveId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

function eventResponse(res, result) {
  const errors = {
    not_configured: [503, "Mock payment configuration is missing"],
    invalid_signature: [400, "Invalid webhook signature"],
    event_identity_conflict: [409, "Event ID reused with different payload"],
    invalid_event: [400, "Invalid mock payment event"],
    unknown_order: [503, "Payment order not yet available"],
    simulation_disabled: [404, "Simulation endpoint is disabled"],
    unauthorized: [401, "Invalid simulation token"],
    invalid_outcome: [400, "Outcome must be SUCCESS or FAILURE"],
    not_found: [404, "Mock payment not found"],
    order_not_ready: [409, "Payment order is not ready"],
  };
  const error = errors[result.outcome];
  if (error) return res.status(error[0]).json({ error: error[1] });
  return res.status(200).json({ received: true, ...result });
}

router.post("/webhooks/mock", async (req, res) => {
  try {
    const fault=await require('../simulation/providerFaults').webhook(req,res);
    if(fault===false)return;
    const result=await receivePaymentEvent({
      rawBody: req.rawBody,
      signature: req.get("x-mock-signature"),
    });
    if(fault?.delayMs) {
      await require('../simulation/recorder').emit(fault.runId,'WEBHOOK_ACK_DELAY_INJECTED',{data:{delay_ms:fault.delayMs,event_id:req.body.id}});
      await require('../simulation/scheduling').delay(fault.delayMs);
    }
    return eventResponse(res,result);
  } catch (error) {
    console.error("Mock webhook processing failed:", error.message);
    return res.status(500).json({ error: "Webhook processing failed" });
  }
});

// Testing/simulation only. The service enforces the production and token guards.
router.post("/:paymentId/simulate", async (req, res) => {
  const paymentId = parsePositiveId(req.params.paymentId);
  if (!paymentId) return res.status(400).json({ error: "Invalid payment ID" });
  try {
    return eventResponse(res, await simulatePaymentOutcome({
      paymentId,
      outcome: req.body?.outcome,
      delivery: req.body?.delivery,
      token: req.get("x-mock-simulation-token"),
    }));
  } catch (error) {
    console.error("Mock simulation failed:", error.message);
    return res.status(500).json({ error: "Mock simulation failed" });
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
