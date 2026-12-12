const pool = require('../db');
const {assertEnabled} = require('./runService');
const crypto = require('node:crypto');

// This connection is READ ONLY for its entire transaction. Report persistence is separate.
async function readSnapshot(runId) {
  assertEnabled();
  await pool.verifyDatabase();
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout='10000ms'");
    let bytes=0;
    const query = async sql => {
      const rows=(await client.query(`${sql} LIMIT 100001`,[runId])).rows;
      bytes+=Buffer.byteLength(JSON.stringify(rows));
      if(rows.length>100000||bytes>20000000)throw Object.assign(new Error('Verification evidence exceeds the bounded snapshot limit'),{status:413});
      return rows;
    };
    const [run] = await query(`SELECT id,status,engine_started_at,engine_finished_at,peak_concurrency,
      config_snapshot,execution_config FROM simulation_runs WHERE id=$1`);
    if (!run) { await client.query('COMMIT'); return null; }
    if (!['COMPLETED','INTERRUPTED','STOPPED','FAILED'].includes(run.status)) {
      throw Object.assign(new Error('Verification requires a terminal run'),{status:409});
    }
    const {rows:[{snapshot_at}]} = await client.query('SELECT transaction_timestamp() AS snapshot_at');
    const events = await query('SELECT id,simulation_run_id,price_paise FROM events WHERE simulation_run_id=$1');
    const seats = await query(`SELECT s.id,s.event_id,s.status,s.hold_expires_at FROM seats s
      JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1`);
    const bookings = await query(`SELECT b.id,b.seat_id,b.status,b.hold_expires_at,b.created_at FROM bookings b
      JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1`);
    const payments = await query(`SELECT p.id,p.booking_id,p.status,p.amount_paise,p.currency,
      p.provider,p.provider_order_id,p.provider_payment_id FROM payments p JOIN bookings b ON b.id=p.booking_id
      JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1`);
    const guards = await query(`SELECT g.* FROM booking_payment_guards g JOIN bookings b ON b.id=g.booking_id
      JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1`);
    const captures = await query(`SELECT c.* FROM payment_captures c JOIN payments p ON p.id=c.payment_id
      JOIN bookings b ON b.id=p.booking_id JOIN seats s ON s.id=b.seat_id
      JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1`);
    const orders = await query(`SELECT o.id,o.run_id,o.amount,o.currency FROM mock_provider_orders o
      WHERE o.run_id=$1 OR EXISTS(SELECT 1 FROM payments p JOIN bookings b ON b.id=p.booking_id
      JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id
      WHERE e.simulation_run_id=$1 AND p.provider_order_id=o.id)`);
    const providerEvents = await query(`SELECT pe.id,pe.order_id,pe.outcome,pe.raw_body FROM mock_provider_events pe
      JOIN mock_provider_orders o ON o.id=pe.order_id WHERE o.run_id=$1 OR EXISTS(
      SELECT 1 FROM payments p JOIN bookings b ON b.id=p.booking_id JOIN seats s ON s.id=b.seat_id
      JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1 AND p.provider_order_id=o.id)`);
    // Exact bytes are used only to verify deduplication hashes, never returned/stored in reports.
    for (const event of providerEvents) {
      event.payload_hash = crypto.createHash('sha256').update(event.raw_body).digest('hex');
      delete event.raw_body;
    }
    const webhooks = await query(`SELECT w.* FROM payment_webhook_events w WHERE EXISTS(
      SELECT 1 FROM payments p JOIN bookings b ON b.id=p.booking_id JOIN seats s ON s.id=b.seat_id
      JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1 AND p.id=w.payment_id)
      OR EXISTS(SELECT 1 FROM mock_provider_events pe JOIN mock_provider_orders o ON o.id=pe.order_id
      WHERE o.run_id=$1 AND pe.id=w.provider_event_id)`);
    const users = await query(`SELECT id,run_id,ordinal,status,final_result,selected_seat_id,booking_id,payment_id,results
      FROM simulation_users WHERE run_id=$1 ORDER BY ordinal`);
    const requests = await query(`SELECT id,run_id,user_id,sequence,journey,retry_count,method,endpoint,status,
      dispatched_at,completed_at,http_status,response_summary,failure_reason,selected_seat_id,booking_id,payment_id
      FROM simulation_request_attempts WHERE run_id=$1 ORDER BY id`);
    const history = await query(`SELECT id,entity_type,entity_id,operation,old_status,new_status,occurred_at,
      source,event_type,user_id,request_attempt_id,payload FROM domain_event_outbox WHERE run_id=$1 ORDER BY id`);
    await client.query('COMMIT');
    return {snapshot_at,run,events,seats,bookings,payments,guards,captures,orders,providerEvents,webhooks,users,requests,history};
  } catch(error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
module.exports = {readSnapshot};
