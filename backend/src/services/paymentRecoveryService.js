const pool = require("../db");
const store = require("./mockProviderStore");
const { receivePaymentEvent } = require("./paymentService");

// Explicit, conservative recovery. Never creates an outcome or assumes timeout means failure.
async function recoverPayment(paymentId, { runId = null } = {}) {
  if (process.env.NODE_ENV === "production" && !pool.runtime.portfolioDemo) throw new Error("Recovery controls are disabled in production");
  const found = await pool.query(`SELECT p.*,b.seat_id,e.simulation_run_id FROM payments p
    JOIN bookings b ON b.id=p.booking_id JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id
    WHERE p.id=$1 AND p.provider='mock'`, [paymentId]);
  const payment = found.rows[0];
  if (!payment || payment.simulation_run_id !== runId) return { outcome: "not_found" };
  if (runId) {
    const run = await pool.query("SELECT status FROM simulation_runs WHERE id=$1", [runId]);
    if (!['PREPARING','RUNNING','STOPPING'].includes(run.rows[0]?.status)) return { outcome: "run_closed" };
  }
  if (!["INITIATING", "PENDING"].includes(payment.status)) return { outcome: "already_terminal" };
  const order = await store.getOrder(`payment:${payment.id}`);
  let outcome = "acceptance_unknown";
  if (order) {
    if (order.amount !== payment.amount_paise || order.currency !== payment.currency || order.run_id !== runId ||
        (payment.provider_order_id && payment.provider_order_id !== order.id)) {
      outcome = "provider_mismatch";
    } else {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT id FROM seats WHERE id=$1 FOR UPDATE", [payment.seat_id]);
        await client.query("SELECT id FROM bookings WHERE id=$1 FOR UPDATE", [payment.booking_id]);
        await client.query("SELECT booking_id FROM booking_payment_guards WHERE booking_id=$1 FOR UPDATE", [payment.booking_id]);
        await client.query(`UPDATE payments SET provider_order_id=$2,status='PENDING',failure_reason=NULL,
          updated_at=clock_timestamp() WHERE id=$1 AND status='INITIATING'`, [paymentId,order.id]);
        await client.query("COMMIT");
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
      const events = await store.getEvents(order.id);
      outcome = "awaiting_provider_event";
      for (const event of events) {
        const processed = await receivePaymentEvent(event);
        outcome = processed.outcome;
      }
    }
  }
  await pool.query("INSERT INTO payment_recovery_attempts(payment_id,outcome) VALUES($1,$2)", [paymentId,outcome]);
  return { outcome };
}

module.exports = { recoverPayment };
