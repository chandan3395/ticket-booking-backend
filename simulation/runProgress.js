const pool=require('../db');
// One statement has one MVCC snapshot. Counts derive from records, not incremented HTTP counters.
async function getProgress(runId) {
  const {rows:[row]}=await pool.query(`SELECT r.id,r.status,r.started_at,r.finished_at,
    transaction_timestamp() AS observed_at,
    COALESCE((r.execution_config->'users'->>'count')::int,(r.config_snapshot->'users'->>'count')::int,1) AS configured_users,
    (SELECT jsonb_build_object('total',count(*),'completed',count(*) FILTER(WHERE status='COMPLETED'),
      'failed',count(*) FILTER(WHERE status='FAILED'),'interrupted',count(*) FILTER(WHERE status IN ('INTERRUPTED','STOPPED')),
      'running',count(*) FILTER(WHERE status='RUNNING'),'scheduled',count(*) FILTER(WHERE status='SCHEDULED'))
      FROM simulation_users WHERE run_id=r.id) AS users,
    (SELECT jsonb_build_object('dispatched',count(*) FILTER(WHERE dispatched_at IS NOT NULL),
      'completed',count(*) FILTER(WHERE completed_at IS NOT NULL),'successful',count(*) FILTER(WHERE http_status BETWEEN 200 AND 299),
      'failed',count(*) FILTER(WHERE http_status>=300 OR (failure_reason IS NOT NULL AND dispatched_at IS NOT NULL)),
      'unresolved',count(*) FILTER(WHERE dispatched_at IS NOT NULL AND completed_at IS NULL))
      FROM simulation_request_attempts WHERE run_id=r.id) AS requests,
    (SELECT jsonb_build_object('total',count(*),'confirmed',count(*) FILTER(WHERE b.status='CONFIRMED'),
      'pending',count(*) FILTER(WHERE b.status='PENDING'),'cancelled',count(*) FILTER(WHERE b.status='CANCELLED'),
      'expired',count(*) FILTER(WHERE b.status='EXPIRED')) FROM bookings b JOIN seats s ON s.id=b.seat_id
      JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=r.id) AS bookings,
    (SELECT jsonb_build_object('total',count(*),'successful',count(*) FILTER(WHERE p.status='SUCCEEDED'),
      'failed',count(*) FILTER(WHERE p.status='FAILED'),'unresolved',count(*) FILTER(WHERE p.status IN ('INITIATING','PENDING','REFUND_REQUIRED')))
      FROM payments p JOIN bookings b ON b.id=p.booking_id JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=r.id) AS payments
    FROM simulation_runs r WHERE r.id=$1`,[runId]);
  return row||null;
}
module.exports={getProgress};
