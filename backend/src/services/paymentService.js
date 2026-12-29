const crypto = require("node:crypto");
const pool = require("../db");
const mockProvider = require("./mockPaymentProvider");
const providerStore = require("./mockProviderStore");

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
              e.price_paise, e.simulation_run_id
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

    await client.query("SELECT booking_id FROM booking_payment_guards WHERE booking_id=$1 FOR UPDATE", [bookingId]);
    const inserted = await client.query(
      `INSERT INTO payments
         (booking_id, amount_paise, currency, status, idempotency_key, provider)
       VALUES ($1, $2, 'INR', 'INITIATING', $3, 'mock')
       RETURNING id, provider, booking_id, amount_paise, currency, status,
                 provider_order_id, provider_payment_id, failure_reason,
                 idempotency_key, created_at, updated_at`,
      [bookingId, booking.price_paise, idempotencyKey]
    );

    payment = { ...inserted.rows[0], run_id: booking.simulation_run_id };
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
      return { outcome: replay ? "idempotency_key_conflict" : "active_payment_exists" };
    }
    throw error;
  } finally {
    client.release();
  }

  // Provider interaction stays outside the transaction; mock creation uses no network.
  try {
    const order = await providerStore.createOrder({
      requestKey: `payment:${payment.id}`,
      runId: payment.run_id,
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
       SET failure_reason = $2,
           updated_at = clock_timestamp()
       WHERE id = $1 AND status = 'INITIATING'`,
      [payment.id, String(error.message || "Payment order creation failed").slice(0, 500)]
    );

    // Acceptance may have committed independently. Retain INITIATING until explicit recovery.
    return { outcome: "existing", payment: await getPayment(payment.id) };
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

async function processPaymentEvent({ eventId, eventType, entity, payloadHash }) {
  if (!entity?.order_id || !entity?.id) {
    return { outcome: "unsupported_event" };
  }

  if (!["payment.captured", "payment.failed"].includes(eventType)) {
    return { outcome: "ignored_event" };
  }

  // Initial non-locking lookup discovers the seat. All mutating paths then
  // acquire locks in the same order: seat -> booking -> guard -> payment.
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
    const guardResult = await client.query(
      "SELECT * FROM booking_payment_guards WHERE booking_id=$1 FOR UPDATE", [bookingId]);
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
    const guard = guardResult.rows[0];

    const dedupe = await client.query(
      `INSERT INTO payment_webhook_events (provider_event_id, event_type, payload_hash, payment_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (provider_event_id) DO NOTHING
       RETURNING provider_event_id`,
      [eventId, eventType, payloadHash, paymentId]
    );

    if (!dedupe.rowCount) {
      await client.query("COMMIT");
      const original = await client.query("SELECT payload_hash FROM payment_webhook_events WHERE provider_event_id=$1", [eventId]);
      return { outcome: original.rows[0]?.payload_hash && original.rows[0].payload_hash !== payloadHash
        ? "event_identity_conflict" : "duplicate_event" };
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
      const ignored = ["SUCCEEDED", "REFUND_REQUIRED", "REFUNDED"].includes(payment.status);
      if (!ignored) {
        await client.query(
          `UPDATE payments
           SET status = 'FAILED', provider_payment_id = $2,
               failure_reason = $3, updated_at = clock_timestamp()
           WHERE id = $1`,
          [paymentId, entity.id, entity.error_description || "Payment failed"]
        );
      }
      await client.query("COMMIT");
      return { outcome: "payment_failed", ignored, payment_status: ignored ? payment.status : "FAILED" };
    }

    if (["SUCCEEDED", "REFUND_REQUIRED", "REFUNDED"].includes(payment.status)) {
      await client.query("COMMIT");
      return { outcome: "already_processed" };
    }

    const timeResult = await client.query("SELECT clock_timestamp() AS now");
    const now = new Date(timeResult.rows[0].now);
    const selected = Number(guard?.selected_payment_id) === Number(paymentId) && !guard?.fulfilled_payment_id;
    const validHold =
      selected && booking.status === "PENDING" &&
      seat.status === "HELD" &&
      seat.hold_expires_at &&
      booking.hold_expires_at &&
      new Date(seat.hold_expires_at) > now &&
      new Date(booking.hold_expires_at) > now;

    await client.query(`INSERT INTO payment_captures(provider_payment_id,payment_id,amount_paise,currency,disposition,reason,event_id)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [entity.id,paymentId,payment.amount_paise,payment.currency,
      validHold ? "APPLIED" : "REFUND_REQUIRED", validHold ? null : "Capture cannot fulfill selected booking",eventId]);

    if (validHold) {
      await client.query("UPDATE booking_payment_guards SET fulfilled_payment_id=$2 WHERE booking_id=$1", [bookingId,paymentId]);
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
      [paymentId, entity.id, selected
        ? "Payment captured but booking hold is no longer valid"
        : "Capture belongs to a superseded or already fulfilled payment attempt"]
    );

    if (booking.status === "PENDING" && (!booking.hold_expires_at || new Date(booking.hold_expires_at) <= now)) {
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
  return processPaymentEvent({ eventId: event.id, eventType: event.type, entity,
    payloadHash: crypto.createHash("sha256").update(rawBody).digest("hex") });
}

async function simulatePaymentOutcome({ paymentId, outcome, token, delivery = "immediate" }) {
  if ((process.env.NODE_ENV === "production" && !pool.runtime.portfolioDemo) || process.env.MOCK_PAYMENT_SIMULATION_ENABLED !== "true") {
    return { outcome: "simulation_disabled" };
  }
  if (!process.env.MOCK_PAYMENT_SIMULATION_TOKEN || !process.env.MOCK_PAYMENT_WEBHOOK_SECRET) {
    return { outcome: "not_configured" };
  }
  if (!mockProvider.verifySimulationToken(token, process.env.MOCK_PAYMENT_SIMULATION_TOKEN)) {
    return { outcome: "unauthorized" };
  }
  if (!["SUCCESS", "FAILURE"].includes(outcome) || !["immediate","manual"].includes(delivery)) return { outcome: "invalid_outcome" };
  const result = await pool.query("SELECT * FROM payments WHERE id = $1 AND provider = 'mock'", [paymentId]);
  const payment = result.rows[0];
  if (!payment) return { outcome: "not_found" };
  if (!payment.provider_order_id) return { outcome: "order_not_ready" };
  const notification = await providerStore.createOutcomeEvent({
    orderId: payment.provider_order_id,
    outcome,
    secret: process.env.MOCK_PAYMENT_WEBHOOK_SECRET,
  });
  if (delivery === "manual") return { outcome: "event_generated", event_id: notification.event.id,
    raw_body: notification.rawBody.toString("utf8"), signature: notification.signature };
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
