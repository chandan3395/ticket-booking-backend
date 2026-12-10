const pool = require("../db");
const { assertEnabled } = require("./runService");

async function markInterruptedRuns() {
  assertEnabled();
  const record=require("./recorder");
  return record.transaction(async client=>{
    const result=await client.query(`UPDATE simulation_runs SET status='INTERRUPTED',finished_at=clock_timestamp(),
      engine_finished_at=CASE WHEN engine_started_at IS NOT NULL THEN clock_timestamp() ELSE engine_finished_at END,
      finish_reason='Previous process ended before explicit termination'
      WHERE status IN ('PREPARING','RUNNING','STOPPING') RETURNING id`);
    for(const run of result.rows) {
      await client.query(`UPDATE simulation_request_attempts SET status='INTERRUPTED',failure_reason='process_interrupted'
        WHERE run_id=$1 AND status IN ('RESERVED','DISPATCHED')`,[run.id]);
      await client.query(`UPDATE simulation_users SET status='INTERRUPTED',finished_at=clock_timestamp(),
        final_result='UNKNOWN',failure_reason='process_interrupted' WHERE run_id=$1 AND status IN ('SCHEDULED','RUNNING')`,[run.id]);
      await client.query("UPDATE simulation_runs SET finished_users=(SELECT count(*) FROM simulation_users WHERE run_id=$1) WHERE id=$1",[run.id]);
      await record.event(client,run.id,"RUN_INTERRUPTED",{data:{reason:"process_interrupted"}});
    }
    return result;
  });
}

async function acquireInstance() {
  assertEnabled();
  const client=await pool.connect();
  const result=await client.query("SELECT pg_try_advisory_lock(812614,1) AS acquired");
  if (!result.rows[0].acquired) {client.release();throw new Error("A simulation instance already owns this database");}
  try { await markInterruptedRuns(); }
  catch(error) {await client.query("SELECT pg_advisory_unlock(812614,1)");client.release();throw error;}
  return async () => {await client.query("SELECT pg_advisory_unlock(812614,1)");client.release();};
}

async function reopenForRecovery(id) {
  assertEnabled();
  await pool.query(`UPDATE simulation_runs SET status='STOPPING',finished_at=NULL,
    stop_requested_at=clock_timestamp(),finish_reason='Explicit recovery of interrupted run'
    WHERE id=$1 AND status='INTERRUPTED'`,[id]);
  return require("./runService").getRun(id);
}
module.exports={acquireInstance,markInterruptedRuns,reopenForRecovery};
