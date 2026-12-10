// Read-only persisted observations, separate from the HTTP actor. No booking mutation SQL.
async function snapshot(client,runId) {
  const {rows:[row]}=await client.query(`SELECT
    (SELECT count(*)::int FROM bookings b JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id
      WHERE e.simulation_run_id=$1 AND b.status='PENDING') AS pending_bookings,
    (SELECT count(*)::int FROM bookings b JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id
      WHERE e.simulation_run_id=$1 AND b.status='CONFIRMED') AS confirmed_bookings,
    (SELECT count(*)::int FROM payments p JOIN bookings b ON b.id=p.booking_id JOIN seats s ON s.id=b.seat_id
      JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1 AND p.status IN ('INITIATING','PENDING')) AS pending_payments,
    (SELECT count(*)::int FROM mock_provider_events pe JOIN mock_provider_orders po ON po.id=pe.order_id
      WHERE po.run_id=$1 AND NOT EXISTS(SELECT 1 FROM payment_webhook_events w WHERE w.provider_event_id=pe.id)) AS pending_events`,[runId]);
  return {...row,unresolved:row.pending_bookings+row.pending_payments+row.pending_events};
}
module.exports={snapshot};
