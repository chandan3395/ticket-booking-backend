jest.mock("../services/razorpayClient", () => {
  const actual = jest.requireActual("../services/razorpayClient");
  return {
    ...actual,
    createRazorpayOrder: jest.fn(async ({ amountPaise, receipt }) => ({
      id: `order_test_${receipt.split("-").pop()}`,
      amount: amountPaise,
      currency: "INR",
      keyId: "rzp_test_key",
    })),
  };
});

const crypto = require("node:crypto");
const request = require("supertest");
const app = require("../server");
const pool = require("../db");
const { createRazorpayOrder } = require("../services/razorpayClient");

process.env.RAZORPAY_KEY_ID = "rzp_test_key";
process.env.RAZORPAY_WEBHOOK_SECRET = "test-webhook-secret";

describe("Razorpay payment lifecycle", () => {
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
    const raw = JSON.stringify(body);
    const signature = crypto
      .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
      .update(Buffer.from(raw))
      .digest("hex");
    return request(app)
      .post("/payments/webhooks/razorpay")
      .set("Content-Type", "application/json")
      .set("x-razorpay-signature", signature)
      .set("x-razorpay-event-id", eventIdHeader)
      .send(raw);
  }

  function capturedEvent(order, payment = "pay_test_1") {
    return {
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: payment,
            order_id: order,
            amount: 10000,
            currency: "INR",
            status: "captured",
          },
        },
      },
    };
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
    createRazorpayOrder.mockClear();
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
    expect(createRazorpayOrder).toHaveBeenCalledTimes(1);
  });

  test("replays an idempotent request without creating a second provider order", async () => {
    const first = await createPayment("payment-key-0002");
    const second = await request(app)
      .post(`/payments/bookings/${bookingId}/payments`)
      .set("Idempotency-Key", "payment-key-0002");

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.payment.id).toBe(first.body.payment.id);
    expect(createRazorpayOrder).toHaveBeenCalledTimes(1);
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
    const failedEvent = {
      event: "payment.failed",
      payload: {
        payment: {
          entity: {
            id: "pay_test_failed",
            order_id: first.body.payment.provider_order_id,
            amount: 10000,
            currency: "INR",
            status: "failed",
            error_description: "Test payment failure",
          },
        },
      },
    };

    const webhook = await signedBody(failedEvent, "test-event-failed-1");
    expect(webhook.status).toBe(200);
    expect(webhook.body.outcome).toBe("payment_failed");

    const saved = await pool.query("SELECT status FROM payments WHERE id = $1", [first.body.payment.id]);
    expect(saved.rows[0].status).toBe("FAILED");

    const retry = await request(app)
      .post(`/payments/bookings/${bookingId}/payments`)
      .set("Idempotency-Key", "payment-key-failed-2");

    expect(retry.status).toBe(201);
    expect(retry.body.payment.id).not.toBe(first.body.payment.id);
    expect(createRazorpayOrder).toHaveBeenCalledTimes(2);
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
      .post("/payments/webhooks/razorpay")
      .set("Content-Type", "application/json")
      .set("x-razorpay-signature", "invalid")
      .send(JSON.stringify({ event: "payment.captured" }));

    expect(response.status).toBe(400);
  });

  test("payment status endpoint returns the payment record", async () => {
    const created = await createPayment("payment-key-0008");
    const response = await request(app).get(`/payments/${created.body.payment.id}`);
    expect(response.status).toBe(200);
    expect(response.body.payment.id).toBe(created.body.payment.id);
  });
});
