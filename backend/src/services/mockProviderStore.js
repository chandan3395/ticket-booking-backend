const pool = require("../db");
const provider = require("./mockPaymentProvider");

async function createOrder({ requestKey, amountPaise, currency = "INR", runId = null }) {
  if (typeof requestKey !== "string" || !requestKey || requestKey.length > 255) throw new Error("Invalid provider request key");
  const generated = provider.createOrder({ amountPaise, currency });
  const faults=require('../simulation/providerFaults');
  const experiment=await faults.beforeOrder(runId);
  const client = await pool.connect();
  let acceptedOrder;
  try {
    await client.query("BEGIN");
    if (runId) {
      const run = await client.query("SELECT status FROM simulation_runs WHERE id=$1 FOR SHARE", [runId]);
      if (!['PREPARING','RUNNING','STOPPING'].includes(run.rows[0]?.status)) throw new Error("Run is closed");
    }
    await client.query(`INSERT INTO mock_provider_orders(id,request_key,amount,currency,run_id)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(request_key) DO NOTHING`,
    [generated.id, requestKey, amountPaise, currency, runId]);
    const { rows: [order] } = await client.query("SELECT * FROM mock_provider_orders WHERE request_key=$1", [requestKey]);
    if (order.amount !== amountPaise || order.currency !== currency || order.run_id !== runId) {
      throw new Error("Provider request key conflicts with immutable order data");
    }
    await client.query("COMMIT");
    acceptedOrder=order;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
  // Release the transaction connection before recording the simulated lost response.
  await faults.accepted(runId,acceptedOrder,experiment);
  return acceptedOrder;
}

async function getOrder(requestKey) {
  return (await pool.query("SELECT * FROM mock_provider_orders WHERE request_key=$1", [requestKey])).rows[0] || null;
}

// One durable event per order/outcome. A later capture may follow a failure; a
// failure after capture is recorded as evidence but never reverses a capture.
async function createOutcomeEvent({ orderId, outcome, secret }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: [order] } = await client.query("SELECT * FROM mock_provider_orders WHERE id=$1", [orderId]);
    if (!order) throw new Error("Provider order not found; reconcile legacy order first");
    if (order.run_id) {
      const run = await client.query("SELECT status FROM simulation_runs WHERE id=$1 FOR SHARE", [order.run_id]);
      if (!['PREPARING','RUNNING','STOPPING'].includes(run.rows[0]?.status)) throw new Error("Run is closed");
    }
    const generated = provider.createOutcomeEvent({ order, outcome, secret });
    await client.query(`INSERT INTO mock_provider_events(id,order_id,outcome,raw_body,signature)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(order_id,outcome) DO NOTHING`,
    [generated.event.id, orderId, outcome, generated.rawBody, generated.signature]);
    const { rows: [stored] } = await client.query("SELECT * FROM mock_provider_events WHERE order_id=$1 AND outcome=$2", [orderId,outcome]);
    await client.query("COMMIT");
    return { event: JSON.parse(stored.raw_body.toString()), rawBody: stored.raw_body, signature: stored.signature };
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

async function getEvents(orderId) {
  const result = await pool.query("SELECT * FROM mock_provider_events WHERE order_id=$1 ORDER BY created_at,id", [orderId]);
  return result.rows.map(row => ({ rawBody: row.raw_body, signature: row.signature }));
}

module.exports = { createOrder, getOrder, createOutcomeEvent, getEvents };
