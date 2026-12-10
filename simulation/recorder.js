const pool=require("../db");
async function transaction(work) {
  const client=await pool.connect();
  try {await client.query("BEGIN");const result=await work(client);await client.query("COMMIT");return result;}
  catch(error){await client.query("ROLLBACK");throw error;}
  finally{client.release();}
}
async function event(client,runId,type,{userId=null,requestId=null,data={}}={}) {
  await client.query(`INSERT INTO domain_event_outbox(run_id,entity_type,entity_id,operation,source,event_type,user_id,request_attempt_id,payload)
    VALUES($1,$2,$3,'OBSERVED','engine',$4,$5,$6,$7)`,
  [runId,userId?"simulation_user":"simulation_run",userId||runId,type,userId,requestId,data]);
}
const emit=(runId,type,details)=>event(pool,runId,type,details);
function summary(body) {
  // Deliberately never persist headers, raw bodies, emails, capabilities or signatures.
  const value={};
  for(const key of ["outcome","code","event_id","ignored","payment_status"]) {
    if(typeof body?.[key]==="string") value[key]=body[key].slice(0,100);
    else if(typeof body?.[key]==="boolean") value[key]=body[key];
  }
  for(const kind of ["booking","payment","event"]) if(body?.[kind]) {
    value[kind]={};
    for(const key of ["id","status","seat_id","booking_id"]) if(body[kind][key]!==undefined) value[kind][key]=body[kind][key];
  }
  if(Array.isArray(body?.seats)) value.seat_count=body.seats.length;
  return value;
}
async function reserve(runId,user,method,endpoint,retryCount) {
  const {rows:[row]}=await pool.query(`INSERT INTO simulation_request_attempts
    (run_id,user_id,sequence,journey,retry_count,method,endpoint,selected_seat_id,booking_id,payment_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
  [runId,user.id||null,++user.sequence,user.journey??null,retryCount,method,endpoint,user.seatId||null,user.bookingId||null,user.paymentId||null]);
  return row.id;
}
async function dispatched(runId,userId,id,time,active) {
  await transaction(async client=>{
    await client.query("UPDATE simulation_request_attempts SET status='DISPATCHED',dispatched_at=$2 WHERE id=$1",[id,time]);
    await client.query(`UPDATE simulation_runs SET dispatched_requests=dispatched_requests+1,
      peak_concurrency=GREATEST(peak_concurrency,$2) WHERE id=$1`,[runId,active]);
    await event(client,runId,"REQUEST_DISPATCHED",{userId,requestId:id});
  });
}
async function completed(runId,userId,id,result,time) {
  await transaction(async client=>{
    await client.query(`UPDATE simulation_request_attempts SET status='COMPLETED',completed_at=$2,http_status=$3,
      response_summary=$4,failure_reason=$5,booking_id=COALESCE($6,booking_id),payment_id=COALESCE($7,payment_id)
      WHERE id=$1`,[id,time,result.status||null,summary(result.body),result.failure||null,
      result.body?.booking?.id||null,result.body?.payment?.id||null]);
    await client.query("UPDATE simulation_runs SET completed_requests=completed_requests+1 WHERE id=$1",[runId]);
    await event(client,runId,"REQUEST_COMPLETED",{userId,requestId:id,data:{http_status:result.status||null,failure:result.failure||null}});
  });
}
async function finishUser(runId,user,status,result,reason,results) {
  await transaction(async client=>{
    const changed=await client.query(`UPDATE simulation_users SET status=$2,finished_at=clock_timestamp(),
      final_result=$3,failure_reason=$4,selected_seat_id=$5,booking_id=$6,payment_id=$7,results=$8
      WHERE id=$1 AND status IN ('RUNNING','SCHEDULED') RETURNING id`,
    [user.id,status,result,reason||null,user.seatId||null,user.bookingId||null,user.paymentId||null,JSON.stringify(results)]);
    if(changed.rowCount) {
      await client.query("UPDATE simulation_runs SET finished_users=finished_users+1 WHERE id=$1",[runId]);
      await event(client,runId,status==="COMPLETED"?"USER_COMPLETED":status==="FAILED"?"USER_FAILED":"USER_STOPPED",
        {userId:user.id,data:{result,failure_reason:reason||null}});
    }
  });
}
module.exports={transaction,event,emit,reserve,dispatched,completed,finishUser};
