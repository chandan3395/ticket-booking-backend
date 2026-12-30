const pool = require("../db");
const { assertEnabled } = require("./runService");
const { delay } = require("./scheduling");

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

async function tryAcquireInstance() {
  assertEnabled();
  await pool.verifyDatabase();
  const client=await pool.connect();
  let lockAcquired=false;
  try {
    const result=await client.query("SELECT pg_try_advisory_lock(812614,1) AS acquired");
    if (!result.rows[0].acquired) {client.release();return null;}
    lockAcquired=true;
    await markInterruptedRuns();
  } catch(error) {
    let releaseError=error;
    if(lockAcquired) {
      try {await client.query("SELECT pg_advisory_unlock(812614,1)");releaseError=undefined;}
      catch(unlockError) {releaseError=unlockError;}
    }
    client.release(releaseError);
    throw error;
  }

  let released=false;
  return async () => {
    if(released)return;
    released=true;
    try {
      const result=await client.query("SELECT pg_advisory_unlock(812614,1) AS unlocked");
      if(!result.rows[0].unlocked)throw new Error("Simulation advisory lock was not held by this connection");
      client.release();
    } catch(error) {
      // Closing a broken connection makes PostgreSQL release its session lock.
      client.release(error);
      throw error;
    }
  };
}

async function acquireInstance() {
  const release=await tryAcquireInstance();
  if(!release)throw new Error("A simulation instance already owns this database");
  return release;
}

async function acquireInstanceWithRetry({retryIntervalMs=1000,timeoutMs=300000,signal,onWaiting}={}) {
  assertEnabled();
  if(!Number.isInteger(retryIntervalMs)||retryIntervalMs<10||retryIntervalMs>30000||
      !Number.isInteger(timeoutMs)||timeoutMs<retryIntervalMs||timeoutMs>900000) {
    throw new Error("Invalid simulation lock retry interval or timeout");
  }
  const startedAt=Date.now(),deadline=startedAt+timeoutMs;
  let lastNotice=0,lastError=null;
  while(!signal?.aborted) {
    try {
      const release=await tryAcquireInstance();
      if(signal?.aborted) {
        if(release)await release();
        return null;
      }
      if(release)return release;
    } catch(error) {
      if(error.code==="database_target_mismatch")throw error;
      lastError=error;
    }
    if(signal?.aborted)return null;
    const now=Date.now(),elapsedMs=now-startedAt,remainingMs=deadline-now;
    if(remainingMs<=0) {
      const error=Object.assign(new Error(`Timed out after ${timeoutMs}ms waiting for the simulation advisory lock`),
        {code:"simulation_lock_timeout"});
      if(lastError)error.cause=lastError;
      throw error;
    }
    if(onWaiting&&(!lastNotice||elapsedMs-lastNotice>=10000)) {
      onWaiting({elapsedMs,lastError});
      lastNotice=elapsedMs||1;
    }
    await delay(Math.min(retryIntervalMs,remainingMs),signal);
  }
  return null;
}

async function reopenForRecovery(id) {
  assertEnabled();
  await pool.query(`UPDATE simulation_runs SET status='STOPPING',finished_at=NULL,
    stop_requested_at=clock_timestamp(),finish_reason='Explicit recovery of interrupted run'
    WHERE id=$1 AND status='INTERRUPTED'`,[id]);
  return require("./runService").getRun(id);
}
module.exports={acquireInstance,acquireInstanceWithRetry,markInterruptedRuns,reopenForRecovery};
