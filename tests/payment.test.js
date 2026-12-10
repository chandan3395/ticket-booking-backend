const crypto = require("node:crypto");
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { createOutcomeEvent } = require("../services/mockPaymentProvider");

process.env.MOCK_PAYMENT_SIMULATION_ENABLED = "true";
process.env.MOCK_PAYMENT_SIMULATION_TOKEN = "test-simulation-token";
process.env.MOCK_PAYMENT_WEBHOOK_SECRET = "test-webhook-secret";

describe("Mock payment lifecycle", () => {
  let eventId;
  let seatId;
  let bookingId;
  let paymentId;
  let orderId;
  let webhookEventIds = [];

  async function createPendingBooking() {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const event = await client.query(
        `INSERT INTO events (name, venue, starts_at, capacity, price_paise)
         VALUES ('Payment Test', 'Test Venue', NOW() + INTERVAL '1 day', 1, 10000)
         RETURNING id`
      );
      eventId = event.rows[0].id;

      const seat = await client.query(
        `INSERT INTO seats (event_id, seat_number, status, hold_expires_at)
         VALUES ($1, 'S1', 'HELD', clock_timestamp() + INTERVAL '5 minutes')
         RETURNING id`,
        [eventId]
      );
      seatId = seat.rows[0].id;

      const booking = await client.query(
        `INSERT INTO bookings (seat_id, user_email, status, hold_expires_at)
         VALUES ($1, 'payment-test@example.com', 'PENDING',
                 clock_timestamp() + INTERVAL '5 minutes')
         RETURNING id`,
        [seatId]
      );
      bookingId = booking.rows[0].id;
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async function createPayment(key = `test-key-${Date.now()}`) {
    const response = await request(app)
      .post(`/payments/bookings/${bookingId}/payments`)
      .set("Idempotency-Key", key);

    if (response.body.payment) {
      paymentId = response.body.payment.id;
      orderId = response.body.payment.provider_order_id;
    }
    return response;
  }

  function signedBody(body, eventIdHeader) {
    webhookEventIds.push(eventIdHeader);
    const raw = JSON.stringify({ ...body, id: eventIdHeader });
    const signature = crypto
      .createHmac("sha256", process.env.MOCK_PAYMENT_WEBHOOK_SECRET)
      .update(Buffer.from(raw))
      .digest("hex");
    return request(app)
      .post("/payments/webhooks/mock")
      .set("Content-Type", "application/json")
      .set("x-mock-signature", signature)
      .send(raw);
  }

  function capturedEvent(order, payment = "pay_test_1") {
    const notification = createOutcomeEvent({
      order: { id: order, amount: 10000, currency: "INR" },
      outcome: "SUCCESS",
      secret: process.env.MOCK_PAYMENT_WEBHOOK_SECRET,
    });
    return { ...notification.event, payment: { ...notification.event.payment, id: payment } };
  }

  async function simulate(outcome, token = process.env.MOCK_PAYMENT_SIMULATION_TOKEN) {
    const response = await request(app).post(`/payments/${paymentId}/simulate`)
      .set("x-mock-simulation-token", token).send({ outcome });
    if (response.body.event_id) webhookEventIds.push(response.body.event_id);
    return response;
  }

  async function expectStates(paymentStatus, bookingStatus, seatStatus) {
    const result = await pool.query(
      `SELECT p.status AS payment, b.status AS booking, s.status AS seat
       FROM payments p JOIN bookings b ON b.id = p.booking_id
       JOIN seats s ON s.id = b.seat_id WHERE p.id = $1`, [paymentId]);
    expect(result.rows[0]).toEqual({ payment: paymentStatus, booking: bookingStatus, seat: seatStatus });
  }

  async function cleanup() {
    for (const eventId of webhookEventIds) {
      await pool.query("DELETE FROM payment_webhook_events WHERE provider_event_id = $1", [eventId]);
    }
    if (bookingId) await pool.query("DELETE FROM payments WHERE booking_id = $1", [bookingId]);
    if (seatId) await pool.query("DELETE FROM bookings WHERE seat_id = $1", [seatId]);
    if (eventId) await pool.query("DELETE FROM events WHERE id = $1", [eventId]);
    eventId = seatId = bookingId = paymentId = orderId = undefined;
  }

  beforeEach(async () => {
    webhookEventIds = [];
    await createPendingBooking();
  });
  afterEach(cleanup);

  test("creates a payment order for an active booking hold", async () => {
    const response = await createPayment("payment-key-0001");
    expect(response.status).toBe(201);
    expect(response.body.payment.status).toBe("PENDING");
    expect(response.body.payment.amount_paise).toBe(10000);
    expect(response.body.checkout.order_id).toBe(response.body.payment.provider_order_id);
    expect(response.body.payment.provider_order_id).toMatch(/^mock_order_/);
    await expectStates("PENDING", "PENDING", "HELD");
  });

  test("replays an idempotent request without creating a second provider order", async () => {
    const first = await createPayment("payment-key-0002");
    const second = await request(app)
      .post(`/payments/bookings/${bookingId}/payments`)
      .set("Idempotency-Key", "payment-key-0002");

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.payment.id).toBe(first.body.payment.id);
    expect(second.body.checkout).toEqual(first.body.checkout);
    const rows = await pool.query("SELECT id FROM payments WHERE booking_id = $1", [bookingId]);
    expect(rows.rowCount).toBe(1);
  });

  test("requires an idempotency key", async () => {
    const response = await request(app).post(`/payments/bookings/${bookingId}/payments`);
    expect(response.status).toBe(400);
  });

  test("does not create a second active payment with a different key", async () => {
    const first = await createPayment("payment-key-0003");
    const second = await request(app)
      .post(`/payments/bookings/${bookingId}/payments`)
      .set("Idempotency-Key", "payment-key-0004");

    expect(first.status).toBe(201);
    expect(second.status).toBe(409);
  });

  test("verified captured webhook confirms booking and books seat", async () => {
    const created = await createPayment("payment-key-0005");
    const order = created.body.payment.provider_order_id;

    const response = await signedBody(
      capturedEvent(order, "pay_test_capture"),
      "test-event-capture-1"
    );
    expect(response.status).toBe(200);
    expect(response.body.outcome).toBe("confirmed");

    const booking = await pool.query("SELECT status FROM bookings WHERE id = $1", [bookingId]);
    const seat = await pool.query("SELECT status FROM seats WHERE id = $1", [seatId]);
    const payment = await pool.query("SELECT status, provider_payment_id FROM payments WHERE id = $1", [paymentId]);

    expect(booking.rows[0].status).toBe("CONFIRMED");
    expect(seat.rows[0].status).toBe("BOOKED");
    expect(payment.rows[0].status).toBe("SUCCEEDED");
    expect(payment.rows[0].provider_payment_id).toBe("pay_test_capture");
  });

  test("duplicate webhook event is idempotent", async () => {
    const created = await createPayment("payment-key-0006");
    const body = capturedEvent(created.body.payment.provider_order_id, "pay_test_duplicate");

    const first = await signedBody(body, "test-event-duplicate-1");
    const second = await signedBody(body, "test-event-duplicate-1");

    expect(first.status).toBe(200);
    expect(first.body.outcome).toBe("confirmed");
    expect(second.status).toBe(200);
    expect(second.body.outcome).toBe("duplicate_event");

    const events = await pool.query(
      "SELECT COUNT(*)::int AS count FROM payment_webhook_events WHERE provider_event_id = $1",
      ["test-event-duplicate-1"]
    );
    expect(events.rows[0].count).toBe(1);
  });

  test("a failed payment can be retried with a new idempotency key", async () => {
    const first = await createPayment("payment-key-failed-1");
    const failedEvent = createOutcomeEvent({
      order: { id: first.body.payment.provider_order_id, amount: 10000, currency: "INR" },
      outcome: "FAILURE", secret: process.env.MOCK_PAYMENT_WEBHOOK_SECRET,
    }).event;

    const webhook = await signedBody(failedEvent, "test-event-failed-1");
    expect(webhook.status).toBe(200);
    expect(webhook.body.outcome).toBe("payment_failed");

    const saved = await pool.query("SELECT status FROM payments WHERE id = $1", [first.body.payment.id]);
    expect(saved.rows[0].status).toBe("FAILED");
    await expectStates("FAILED", "PENDING", "HELD");

    const retry = await request(app)
      .post(`/payments/bookings/${bookingId}/payments`)
      .set("Idempotency-Key", "payment-key-failed-2");

    expect(retry.status).toBe(201);
    expect(retry.body.payment.id).not.toBe(first.body.payment.id);
    expect(retry.body.payment.provider_order_id).not.toBe(first.body.payment.provider_order_id);
  });

  test("captured payment after hold expiry is flagged for refund", async () => {
    const created = await createPayment("payment-key-0007");
    await pool.query(
      `UPDATE bookings SET status = 'EXPIRED',
         hold_expires_at = clock_timestamp() - INTERVAL '1 minute'
       WHERE id = $1`,
      [bookingId]
    );
    await pool.query(
      `UPDATE seats SET status = 'AVAILABLE', hold_expires_at = NULL WHERE id = $1`,
      [seatId]
    );

    const response = await signedBody(
      capturedEvent(created.body.payment.provider_order_id, "pay_test_late"),
      "test-event-late-1"
    );
    expect(response.status).toBe(200);
    expect(response.body.outcome).toBe("refund_required");

    const payment = await pool.query("SELECT status FROM payments WHERE id = $1", [paymentId]);
    expect(payment.rows[0].status).toBe("REFUND_REQUIRED");
  });

  test("rejects an invalid webhook signature", async () => {
    const response = await request(app)
      .post("/payments/webhooks/mock")
      .set("Content-Type", "application/json")
      .set("x-mock-signature", "invalid")
      .send(JSON.stringify({ event: "payment.captured" }));

    expect(response.status).toBe(400);
  });

  test("payment status endpoint returns the payment record", async () => {
    const created = await createPayment("payment-key-0008");
    const response = await request(app).get(`/payments/${created.body.payment.id}`);
    expect(response.status).toBe(200);
    expect(response.body.payment.id).toBe(created.body.payment.id);
  });

  test.each(["SUCCESS", "FAILURE"])("simulation delivers a verified %s event", async (outcome) => {
    await createPayment();
    const response = await simulate(outcome);
    expect(response.status).toBe(200);
    expect(response.body.event_id).toMatch(/^mock_event_/);
    await expectStates(...(outcome === "SUCCESS"
      ? ["SUCCEEDED", "CONFIRMED", "BOOKED"] : ["FAILED", "PENDING", "HELD"]));
  });

  test.each([{ amount: 9999 }, { currency: "USD" }])("rejects mismatched payment %j", async (change) => {
    await createPayment();
    const body = capturedEvent(orderId);
    Object.assign(body.payment, change);
    const response = await signedBody(body, `mismatch-${Object.keys(change)[0]}`);
    expect(response.body.outcome).toBe("payment_mismatch");
    await expectStates("PENDING", "PENDING", "HELD");
  });

  test("signature covers event identity and all payment fields", async () => {
    await createPayment();
    const notification = createOutcomeEvent({ order: { id: orderId, amount: 10000, currency: "INR" },
      outcome: "SUCCESS", secret: process.env.MOCK_PAYMENT_WEBHOOK_SECRET });
    const response = await request(app).post("/payments/webhooks/mock")
      .set("x-mock-signature", notification.signature)
      .send({ ...notification.event, id: "tampered-event-id" });
    expect(response.status).toBe(400);
    await expectStates("PENDING", "PENDING", "HELD");
  });

  test("simulation rejects arbitrary callers and invalid outcomes", async () => {
    await createPayment();
    expect((await simulate("SUCCESS", "wrong-token")).status).toBe(401);
    expect((await simulate("PAID")).status).toBe(400);
    await expectStates("PENDING", "PENDING", "HELD");
  });

  test("simulation is opt-in and always disabled in production", async () => {
    await createPayment();
    const env = process.env.NODE_ENV;
    try {
      process.env.MOCK_PAYMENT_SIMULATION_ENABLED = "false";
      expect((await simulate("SUCCESS")).status).toBe(404);
      process.env.MOCK_PAYMENT_SIMULATION_ENABLED = "true";
      process.env.NODE_ENV = "production";
      expect((await simulate("SUCCESS")).status).toBe(404);
    } finally {
      process.env.NODE_ENV = env;
      process.env.MOCK_PAYMENT_SIMULATION_ENABLED = "true";
    }
    await expectStates("PENDING", "PENDING", "HELD");
  });

  test("capture after cancellation requires refund and leaves seat available", async () => {
    await createPayment();
    expect((await request(app).post(`/bookings/${bookingId}/cancel`)).status).toBe(200);
    expect((await simulate("SUCCESS")).body.outcome).toBe("refund_required");
    await expectStates("REFUND_REQUIRED", "CANCELLED", "AVAILABLE");
  });

  test("capture expires a stale hold even before the expiration worker runs", async () => {
    await createPayment();
    await pool.query("UPDATE bookings SET hold_expires_at = clock_timestamp() - interval '1 minute' WHERE id = $1", [bookingId]);
    await pool.query("UPDATE seats SET hold_expires_at = clock_timestamp() - interval '1 minute' WHERE id = $1", [seatId]);
    expect((await simulate("SUCCESS")).body.outcome).toBe("refund_required");
    await expectStates("REFUND_REQUIRED", "EXPIRED", "AVAILABLE");
  });

  test("different notifications cannot downgrade or reconfirm a success", async () => {
    await createPayment();
    expect((await simulate("SUCCESS")).body.outcome).toBe("confirmed");
    expect((await simulate("SUCCESS")).body.outcome).toBe("already_processed");
    await simulate("FAILURE");
    await expectStates("SUCCEEDED", "CONFIRMED", "BOOKED");
  });

  test("concurrent identical deliveries commit only one event", async () => {
    await createPayment();
    const body = capturedEvent(orderId);
    const responses = await Promise.all([signedBody(body, "concurrent-event"), signedBody(body, "concurrent-event")]);
    expect(responses.map(r => r.body.outcome).sort()).toEqual(["confirmed", "duplicate_event"]);
    await expectStates("SUCCEEDED", "CONFIRMED", "BOOKED");
  });

  test("unknown orders are retryable and invalid events cannot change state", async () => {
    await createPayment();
    expect((await signedBody(capturedEvent("mock_order_unknown"), "unknown-event")).status).toBe(503);
    expect((await signedBody({ type: "payment.captured" }, "malformed-event")).status).toBe(400);
    await expectStates("PENDING", "PENDING", "HELD");
  });

  test("new records are labeled mock and legacy orders cannot be simulated", async () => {
    await createPayment();
    const saved = await pool.query("SELECT provider FROM payments WHERE id = $1", [paymentId]);
    expect(saved.rows[0].provider).toBe("mock");
    await pool.query("UPDATE payments SET provider = 'legacy' WHERE id = $1", [paymentId]);
    expect((await simulate("SUCCESS")).status).toBe(404);
    expect((await signedBody(capturedEvent(orderId), "legacy-event")).status).toBe(503);
    await expectStates("PENDING", "PENDING", "HELD");
  });

  test("concurrent initiation with one key creates one local order", async () => {
    const responses = await Promise.all([createPayment("concurrent-payment-key"), createPayment("concurrent-payment-key")]);
    expect(responses.every(r => [200, 201, 202].includes(r.status))).toBe(true);
    expect(responses[0].body.payment.id).toBe(responses[1].body.payment.id);
    const saved = await pool.query("SELECT * FROM payments WHERE booking_id = $1", [bookingId]);
    expect(saved.rowCount).toBe(1);
    expect(saved.rows[0].status).toBe("PENDING");
    expect(saved.rows[0].provider_order_id).toMatch(/^mock_order_/);
  });

  test("client-supplied price and correlation fields cannot redirect simulation", async () => {
    const created = await request(app).post(`/payments/bookings/${bookingId}/payments`)
      .set("Idempotency-Key", "server-price-key").send({ amount_paise: 1, currency: "USD" });
    paymentId = created.body.payment.id;
    expect(created.body.payment.amount_paise).toBe(10000);
    const response = await request(app).post(`/payments/${paymentId}/simulate`)
      .set("x-mock-simulation-token", process.env.MOCK_PAYMENT_SIMULATION_TOKEN)
      .send({ outcome: "SUCCESS", amount: 1, currency: "USD", booking_id: 999999 });
    webhookEventIds.push(response.body.event_id);
    expect(response.body.outcome).toBe("confirmed");
    await expectStates("SUCCEEDED", "CONFIRMED", "BOOKED");
  });

  test("late capture does not release another booking's new hold", async () => {
    await createPayment();
    await request(app).post(`/bookings/${bookingId}/cancel`);
    await pool.query("UPDATE seats SET status = 'HELD', hold_expires_at = clock_timestamp() + interval '5 minutes' WHERE id = $1", [seatId]);
    const other = await pool.query(`INSERT INTO bookings (seat_id, user_email, status, hold_expires_at)
      VALUES ($1, 'other@example.com', 'PENDING', clock_timestamp() + interval '5 minutes') RETURNING id`, [seatId]);
    expect((await simulate("SUCCESS")).body.outcome).toBe("refund_required");
    await expectStates("REFUND_REQUIRED", "CANCELLED", "HELD");
    const saved = await pool.query("SELECT status FROM bookings WHERE id = $1", [other.rows[0].id]);
    expect(saved.rows[0].status).toBe("PENDING");
  });

  test("competing-attempt defect rolls back the entire capture transaction", async () => {
    await createPayment("competing-first-key");
    await simulate("FAILURE");
    const originalId = paymentId;
    const originalOrder = orderId;
    await createPayment("competing-second-key");
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    let response;
    try {
      response = await signedBody(capturedEvent(originalOrder, "competing-capture"), "competing-event");
    } finally { errorLog.mockRestore(); }
    expect(response.status).toBe(500);
    await expectStates("PENDING", "PENDING", "HELD");
    const old = await pool.query("SELECT status FROM payments WHERE id = $1", [originalId]);
    expect(old.rows[0].status).toBe("FAILED");
    const event = await pool.query("SELECT * FROM payment_webhook_events WHERE provider_event_id = 'competing-event'");
    expect(event.rowCount).toBe(0);
  });
});
