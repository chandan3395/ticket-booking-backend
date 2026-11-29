const crypto = require("node:crypto");

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    const error = new Error(`Missing required configuration: ${name}`);
    error.code = "PAYMENT_CONFIGURATION_ERROR";
    throw error;
  }
  return value;
}

async function createRazorpayOrder({ amountPaise, receipt, notes }) {
  const keyId = requiredEnv("RAZORPAY_KEY_ID");
  const keySecret = requiredEnv("RAZORPAY_KEY_SECRET");

  const response = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      Authorization:
        "Basic " +
        Buffer.from(`${keyId}:${keySecret}`).toString("base64"),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      amount: amountPaise,
      currency: "INR",
      receipt: String(receipt).slice(0, 40),
      notes,
    }),
    signal: AbortSignal.timeout(10000),
  });

  const body = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error(
      body.error?.description || "Razorpay order creation failed"
    );
    error.code = "RAZORPAY_API_ERROR";
    error.status = response.status;
    throw error;
  }

  if (!body.id || body.amount !== amountPaise || body.currency !== "INR") {
    const error = new Error("Razorpay returned an invalid order response");
    error.code = "RAZORPAY_INVALID_RESPONSE";
    throw error;
  }

  return {
    id: body.id,
    amount: body.amount,
    currency: body.currency,
    keyId,
  };
}

function verifyWebhookSignature(rawBody, signature, webhookSecret) {
  if (!Buffer.isBuffer(rawBody) || typeof signature !== "string" || !webhookSecret) {
    return false;
  }

  const expected = crypto
    .createHmac("sha256", webhookSecret)
    .update(rawBody)
    .digest();

  let supplied;
  try {
    supplied = Buffer.from(signature, "hex");
  } catch {
    return false;
  }

  return supplied.length === expected.length &&
    crypto.timingSafeEqual(supplied, expected);
}

module.exports = { createRazorpayOrder, verifyWebhookSignature };
