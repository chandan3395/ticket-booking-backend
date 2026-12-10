const pool = require("../db");
const mockProvider = require("./mockPaymentProvider");

function publicPayment(payment) {
  return {
    id: payment.id,
    provider: payment.provider,
    booking_id: payment.booking_id,
    amount_paise: payment.amount_paise,
    currency: payment.currency,
    status: payment.status,
    provider_order_id: payment.provider_order_id,
    provider_payment_id: payment.provider_payment_id,
    failure_reason: payment.failure_reason,
    created_at: payment.created_at,
    updated_at: payment.updated_at,
  };
}

async function getPaymentByIdempotencyKey(key) {
  const result = await pool.query(
    `SELECT id, provider, booking_id, amount_paise, currency, status,
            provider_order_id, provider_payment_id, failure_reason,
            idempotency_key, created_at, updated_at
     FROM payments WHERE idempotency_key = $1`,
    [key]
  );
  return result.rows[0] || null;
}

async function createPaymentIntent({ bookingId, idempotencyKey }) {
  if (
    typeof idempotencyKey !== "string" ||
    idempotencyKey.length < 8 ||
    idempotencyKey.length > 255 ||
    !/^[A-Za-z0-9._:-]+$/.test(idempotencyKey)
  ) {
    return { outcome: "invalid_idempotency_key" };
  }

  // Fast idempotent replay path.
  const existing = await getPaymentByIdempotencyKey(idempotencyKey);
  if (existing) {
    if (Number(existing.booking_id) !== Number(bookingId)) {
      return { outcome: "idempotency_key_conflict" };
    }
    return {
      outcome: "existing",
      payment: publicPayment(existing),
      checkout: existing.provider_order_id
        ? {
            provider: existing.provider,
            order_id: existing.provider_order_id,
            amount: existing.amount_paise,
            currency: existing.currency,
          }
        : undefined,
    };
  }

  const client = await pool.connect();
  let payment;

  try {
    await client.query("BEGIN");

    const lookup = await client.query(
      `SELECT b.id, b.seat_id
       FROM bookings b
       WHERE b.id = $1`,
      [bookingId]
    );

    if (lookup.rowCount === 0) {
      await client.query("ROLLBACK");
      return { outcome: "booking_not_found" };
    }

    const seatId = lookup.rows[0].seat_id;

    const seatResult = await client.query(
      `SELECT id, status, hold_expires_at
       FROM seats WHERE id = $1 FOR UPDATE`,
      [seatId]
    );
    const bookingResult = await client.query(
      `SELECT b.id, b.seat_id, b.status, b.hold_expires_at,
              e.price_paise
       FROM bookings b
       JOIN seats s ON s.id = b.seat_id
       JOIN events e ON e.id = s.event_id
       WHERE b.id = $1
       FOR UPDATE OF b`,
      [bookingId]
    );

    if (!seatResult.rowCount || !bookingResult.rowCount) {
      await client.query("ROLLBACK");
      return { outcome: "booking_not_found" };
    }

    const seat = seatResult.rows[0];
    const booking = bookingResult.rows[0];

    if (booking.status !== "PENDING") {
      await client.query("ROLLBACK");
      return { outcome: "booking_not_pending", status: booking.status };
    }

    const clock = await client.query("SELECT clock_timestamp() AS now");
    const now = new Date(clock.rows[0].now);

    if (
      seat.status !== "HELD" ||
      !seat.hold_expires_at ||
      !booking.hold_expires_at ||
      new Date(seat.hold_expires_at) <= now ||
      new Date(booking.hold_expires_at) <= now
    ) {
      await client.query("ROLLBACK");
      return { outcome: "hold_expired" };
    }

    const inserted = await client.query(
      `INSERT INTO payments
         (booking_id, amount_paise, currency, status, idempotency_key, provider)
       VALUES ($1, $2, 'INR', 'INITIATING', $3, 'mock')
       RETURNING id, provider, booking_id, amount_paise, currency, status,
                 provider_order_id, provider_payment_id, failure_reason,
                 idempotency_key, created_at, updated_at`,
      [bookingId, booking.price_paise, idempotencyKey]
    );

    payment = inserted.rows[0];
    await client.query("COMMIT");
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch (rollbackError) {
      console.error("Payment-intent rollback failed:", rollbackError.message);
    }

    // Another request may have won the idempotency or active-attempt race.
    if (error.code === "23505") {
      const replay = await getPaymentByIdempotencyKey(idempotencyKey);
      if (replay && Number(replay.booking_id) === Number(bookingId)) {
        return {
          outcome: "existing",
          payment: publicPayment(replay),
          checkout: replay.provider_order_id
            ? {
                provider: replay.provider,
                order_id: replay.provider_order_id,
                amount: replay.amount_paise,
                currency: replay.currency,
              }
            : undefined,
        };
      }
      return { outcome: "active_payment_exists" };
    }
    throw error;
  } finally {
    client.release();
  }

  // Provider interaction stays outside the transaction; mock creation uses no network.
  try {
    const order = await mockProvider.createOrder({
      amountPaise: payment.amount_paise,
      currency: payment.currency,
    });

    const updated = await pool.query(
      `UPDATE payments
       SET provider_order_id = $2, status = 'PENDING', updated_at = clock_timestamp()
       WHERE id = $1 AND status = 'INITIATING'
       RETURNING id, provider, booking_id, amount_paise, currency, status,
                 provider_order_id, provider_payment_id, failure_reason,
                 idempotency_key, created_at, updated_at`,
      [payment.id, order.id]
    );

    return {
      outcome: "created",
      payment: publicPayment(updated.rows[0]),
      checkout: { provider: "mock", order_id: order.id, amount: order.amount, currency: order.currency },
    };
  } catch (error) {
    await pool.query(
      `UPDATE payments
       SET status = 'FAILED',
           failure_reason = $2,
           updated_at = clock_timestamp()
       WHERE id = $1 AND status = 'INITIATING'`,
      [payment.id, String(error.message || "Payment order creation failed").slice(0, 500)]
    );

    throw error;
  }
}

async function getPayment(paymentId) {
  const result = await pool.query(
    `SELECT id, provider, booking_id, amount_paise, currency, status,
            provider_order_id, provider_payment_id, failure_reason,
            created_at, updated_at
     FROM payments WHERE id = $1`,
    [paymentId]
  );
  return result.rows[0] ? publicPayment(result.rows[0]) : null;
}

async function processPaymentEvent({ eventId, eventType, entity }) {
  if (!entity?.order_id || !entity?.id) {
    return { outcome: "unsupported_event" };
  }

  if (!["payment.captured", "payment.failed"].includes(eventType)) {
    return { outcome: "ignored_event" };
  }

  // Initial non-locking lookup discovers the seat. All mutating paths then
  // acquire locks in the same order: seat -> booking -> payment.
  const lookup = await pool.query(
    `SELECT p.id, p.booking_id, b.seat_id
     FROM payments p
     JOIN bookings b ON b.id = p.booking_id
     WHERE p.provider_order_id = $1 AND p.provider = 'mock'`,
    [entity.order_id]
  );

  if (!lookup.rowCount) {
    // Do not acknowledge an unknown order permanently; the provider retries.
    return { outcome: "unknown_order" };
  }

  const { id: paymentId, booking_id: bookingId, seat_id: seatId } = lookup.rows[0];
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const seatResult = await client.query(
      `SELECT id, status, hold_expires_at FROM seats WHERE id = $1 FOR UPDATE`,
      [seatId]
    );
    const bookingResult = await client.query(
      `SELECT id, seat_id, status, hold_expires_at
       FROM bookings WHERE id = $1 FOR UPDATE`,
      [bookingId]
    );
    const paymentResult = await client.query(
      `SELECT * FROM payments WHERE id = $1 FOR UPDATE`,
      [paymentId]
    );

    if (!seatResult.rowCount || !bookingResult.rowCount || !paymentResult.rowCount) {
      await client.query("ROLLBACK");
      return { outcome: "not_found" };
    }

    const seat = seatResult.rows[0];
    const booking = bookingResult.rows[0];
    const payment = paymentResult.rows[0];

    const dedupe = await client.query(
      `INSERT INTO payment_webhook_events (provider_event_id, event_type)
       VALUES ($1, $2)
       ON CONFLICT (provider_event_id) DO NOTHING
       RETURNING provider_event_id`,
      [eventId, eventType]
    );

    if (!dedupe.rowCount) {
      await client.query("COMMIT");
      return { outcome: "duplicate_event" };
    }

    const amountMatches = Number(entity.amount) === Number(payment.amount_paise);
    const currencyMatches = entity.currency === payment.currency;
    const orderMatches = entity.order_id === payment.provider_order_id;

    if (!amountMatches || !currencyMatches || !orderMatches) {
      await client.query(
        `UPDATE payments
         SET failure_reason = $2, updated_at = clock_timestamp()
         WHERE id = $1`,
        [paymentId, "Webhook amount, currency, or order did not match local payment"]
      );
      await client.query("COMMIT");
      return { outcome: "payment_mismatch" };
    }

    if (eventType === "payment.failed") {
      if (!["SUCCEEDED", "REFUND_REQUIRED", "REFUNDED"].includes(payment.status)) {
        await client.query(
          `UPDATE payments
           SET status = 'FAILED', provider_payment_id = $2,
               failure_reason = $3, updated_at = clock_timestamp()
           WHERE id = $1`,
          [paymentId, entity.id, entity.error_description || "Payment failed"]
        );
      }
      await client.query("COMMIT");
      return { outcome: "payment_failed" };
    }

    if (["SUCCEEDED", "REFUND_REQUIRED", "REFUNDED"].includes(payment.status)) {
      await client.query("COMMIT");
      return { outcome: "already_processed" };
    }

    const timeResult = await client.query("SELECT clock_timestamp() AS now");
    const now = new Date(timeResult.rows[0].now);
    const validHold =
      booking.status === "PENDING" &&
      seat.status === "HELD" &&
      seat.hold_expires_at &&
      booking.hold_expires_at &&
      new Date(seat.hold_expires_at) > now &&
      new Date(booking.hold_expires_at) > now;

    if (validHold) {
      await client.query(
        `UPDATE bookings SET status = 'CONFIRMED' WHERE id = $1 AND status = 'PENDING'`,
        [bookingId]
      );
      await client.query(
        `UPDATE seats SET status = 'BOOKED', hold_expires_at = NULL
         WHERE id = $1 AND status = 'HELD'`,
        [seatId]
      );
      await client.query(
        `UPDATE payments
         SET status = 'SUCCEEDED', provider_payment_id = $2,
             failure_reason = NULL, updated_at = clock_timestamp()
         WHERE id = $1`,
        [paymentId, entity.id]
      );
      await client.query("COMMIT");
      return { outcome: "confirmed" };
    }

    // Payment captured after expiry/cancellation is not discarded: flag it
    // for manual/provider refund handling. No automatic refund is issued here.
    await client.query(
      `UPDATE payments
       SET status = 'REFUND_REQUIRED', provider_payment_id = $2,
           failure_reason = $3, updated_at = clock_timestamp()
       WHERE id = $1`,
      [paymentId, entity.id, "Payment captured but booking hold is no longer valid"]
    );

    if (booking.status === "PENDING") {
      await client.query(
        `UPDATE bookings SET status = 'EXPIRED' WHERE id = $1 AND status = 'PENDING'`,
        [bookingId]
      );
    }

    if (seat.status === "HELD" && seat.hold_expires_at &&
        new Date(seat.hold_expires_at) <= now) {
      await client.query(
        `UPDATE seats SET status = 'AVAILABLE', hold_expires_at = NULL
         WHERE id = $1 AND status = 'HELD'`,
        [seatId]
      );
    }

    await client.query("COMMIT");
    return { outcome: "refund_required" };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch (rollbackError) {
      console.error("Webhook rollback failed:", rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }
}

// Both HTTP webhooks and local simulation enter through this verification boundary.
async function receivePaymentEvent({ rawBody, signature }) {
  const secret = process.env.MOCK_PAYMENT_WEBHOOK_SECRET;
  if (!secret) return { outcome: "not_configured" };
  if (!mockProvider.verifySignature(rawBody, signature, secret)) {
    return { outcome: "invalid_signature" };
  }
  let event;
  try { event = JSON.parse(rawBody.toString("utf8")); }
  catch { return { outcome: "invalid_event" }; }
  const entity = event?.payment;
  const validId = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;
  if (!validId(event?.id, 255) ||
      !["payment.captured", "payment.failed"].includes(event?.type) ||
      !validId(entity?.id, 100) || !validId(entity?.order_id, 100) ||
      !Number.isSafeInteger(entity?.amount) || entity.amount <= 0 ||
      typeof entity?.currency !== "string" || entity.currency.length !== 3 ||
      (entity.error_description !== undefined && typeof entity.error_description !== "string")) {
    return { outcome: "invalid_event" };
  }
  return processPaymentEvent({ eventId: event.id, eventType: event.type, entity });
}

async function simulatePaymentOutcome({ paymentId, outcome, token }) {
  if (process.env.NODE_ENV === "production" || process.env.MOCK_PAYMENT_SIMULATION_ENABLED !== "true") {
    return { outcome: "simulation_disabled" };
  }
  if (!process.env.MOCK_PAYMENT_SIMULATION_TOKEN || !process.env.MOCK_PAYMENT_WEBHOOK_SECRET) {
    return { outcome: "not_configured" };
  }
  if (!mockProvider.verifySimulationToken(token, process.env.MOCK_PAYMENT_SIMULATION_TOKEN)) {
    return { outcome: "unauthorized" };
  }
  if (!["SUCCESS", "FAILURE"].includes(outcome)) return { outcome: "invalid_outcome" };
  const result = await pool.query("SELECT * FROM payments WHERE id = $1 AND provider = 'mock'", [paymentId]);
  const payment = result.rows[0];
  if (!payment) return { outcome: "not_found" };
  if (!payment.provider_order_id) return { outcome: "order_not_ready" };
  const notification = mockProvider.createOutcomeEvent({
    order: { id: payment.provider_order_id, amount: payment.amount_paise, currency: payment.currency },
    outcome,
    secret: process.env.MOCK_PAYMENT_WEBHOOK_SECRET,
  });
  const processed = await receivePaymentEvent(notification);
  return { ...processed, event_id: notification.event.id };
}

async function getPaymentsRequiringRefund({ limit = 100 } = {}) {
  const safeLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 500)) : 100;
  const result = await pool.query(
    `SELECT p.id, p.booking_id, p.provider_order_id, p.provider_payment_id,
            p.amount_paise, p.currency, p.status, p.failure_reason, p.updated_at
     FROM payments p
     WHERE p.status = 'REFUND_REQUIRED'
     ORDER BY p.updated_at ASC
     LIMIT $1`,
    [safeLimit]
  );
  return result.rows;
}

module.exports = {
  createPaymentIntent,
  getPayment,
  receivePaymentEvent,
  simulatePaymentOutcome,
  getPaymentsRequiringRefund,
};
