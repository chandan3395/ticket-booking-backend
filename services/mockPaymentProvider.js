const crypto = require("node:crypto");

function createOrder({ amountPaise, currency = "INR" }) {
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || currency !== "INR") {
    throw new Error("Invalid mock order amount or currency");
  }
  return { id: `mock_order_${crypto.randomUUID()}`, amount: amountPaise, currency };
}

function verifySignature(rawBody, signature, secret) {
  if (!Buffer.isBuffer(rawBody) || typeof signature !== "string" ||
      !/^[a-f0-9]{64}$/i.test(signature) || !secret) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest();
  return crypto.timingSafeEqual(Buffer.from(signature, "hex"), expected);
}

function verifySimulationToken(token, secret) {
  if (typeof token !== "string" || !secret) return false;
  const supplied = Buffer.from(token);
  const expected = Buffer.from(secret);
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

// Pure provider behavior: no database access or booking transitions. Delivery is
// separate so a future simulator can schedule/replay these exact signed bytes.
function createOutcomeEvent({ order, outcome, secret }) {
  if (!["SUCCESS", "FAILURE"].includes(outcome)) throw new Error("Invalid mock outcome");
  if (!secret) throw new Error("Mock webhook secret is not configured");
  if (!order?.id?.startsWith("mock_order_")) throw new Error("Not a mock order");
  const event = {
    id: `mock_event_${crypto.randomUUID()}`,
    type: outcome === "SUCCESS" ? "payment.captured" : "payment.failed",
    payment: {
      id: order.id.replace("mock_order_", "mock_payment_"),
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      ...(outcome === "FAILURE" ? { error_description: "Simulated payment failure" } : {}),
    },
  };
  const rawBody = Buffer.from(JSON.stringify(event));
  const signature = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  return { event, rawBody, signature };
}

module.exports = { createOrder, createOutcomeEvent, verifySignature, verifySimulationToken };
