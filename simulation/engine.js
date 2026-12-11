const crypto=require("node:crypto");
const pool=require("../db");
const runs=require("./runService");
const {executionConfig}=require("./scenarioSchema");
const {arrivalOffset,selectSeat,delay}=require("./scheduling");
const {createHttpClient}=require("./httpClient");
const record=require("./recorder");
const {snapshot}=require("./runObservation");

const ok=response=>response.status>=200 && response.status<300;
const reason=response=>response.failure || `http_${response.status || "unknown"}`;

function createEngine() {
  const active=new Map();

  async function start(id,token,baseUrl) {
    runs.assertEnabled();await pool.verifyDatabase();
    const target=new URL(baseUrl);
    if(target.hostname!=="127.0.0.1" || target.protocol!=="http:" || target.pathname!=="/" || target.search || target.username || target.password) {
      throw new Error("Engine target must be the bound loopback application");
    }
    let claimed=false;
    const run=await record.transaction(async client=>{
      const {rows:[run]}=await client.query("SELECT * FROM simulation_runs WHERE id=$1 FOR UPDATE",[id]);
      if(!run) return null;
      if(typeof token!=="string" || token.length!==64 || runs.hash(token)!==run.token_hash) {
        throw Object.assign(new Error("Run capability required for execution"),{status:403});
      }
      const config=executionConfig(run.config_snapshot);
      if(run.engine_started_at) return run;
      if(!["CREATED","PREPARING"].includes(run.status)) throw Object.assign(new Error("Run cannot start from this status"),{status:409});
      if(config.payment.enabled && (!process.env.MOCK_PAYMENT_SIMULATION_TOKEN || !process.env.MOCK_PAYMENT_WEBHOOK_SECRET || process.env.MOCK_PAYMENT_SIMULATION_ENABLED!=="true")) {
        throw Object.assign(new Error("Mock payment simulation is not configured"),{status:503});
      }
      await client.query(`UPDATE simulation_runs SET status='PREPARING',started_at=COALESCE(started_at,clock_timestamp()),
        engine_started_at=clock_timestamp(),execution_config=$2,total_users=$3 WHERE id=$1`,[id,config,config.users.count]);
      for(let i=0;i<config.users.count;i++) {
        await client.query("INSERT INTO simulation_users(id,run_id,ordinal,scheduled_offset_ms) VALUES($1,$2,$3,$4)",
          [crypto.randomUUID(),id,i,arrivalOffset(config,i)]);
      }
      claimed=true;
      return {...run,execution_config:config};
    });
    if(!run) return null;
    if(claimed) {
      const state={id,token,baseUrl:target.origin,config:run.execution_config,controller:new AbortController(),
        active:0,requestCount:0,unknown:false,stopReason:null};
      active.set(id,state);
      state.send=createHttpClient(state);
      state.promise=execute(state).catch(error=>{
        // A persistence failure must never be advertised as successful completion.
        console.error("Simulation execution interrupted:",error.code || error.name);
      }).finally(()=>active.delete(id));
    }
    return runs.getRun(id);
  }

  async function execute(state) {
    const deadline=setTimeout(()=>{state.stopReason="max_duration";state.controller.abort();},state.config.execution.maxDurationMs);
    try {
      const setup={sequence:0};
      const health=await state.send(setup,"GET","/health/db");
      if(!ok(health) || health.body.database!==pool.runtime.database) throw new Error("Target database identity mismatch");
      let response=await state.send(setup,"GET","/events");
      if(!ok(response)) throw new Error("Fixture discovery failed");
      let fixture=response.body.events[0];
      if(!fixture) {
        response=await state.send(setup,"POST","/events",{name:`Simulation ${state.id}`,venue:"Local simulation",
          starts_at:new Date(Date.now()+86400000).toISOString(),capacity:state.config.fixture.capacity,price_paise:state.config.fixture.pricePaise});
        if(!ok(response)) throw new Error("Fixture creation failed");
        fixture=response.body.event;
      }
      const seats=[];let cursor=0;
      do {
        response=await state.send(setup,"GET",`/events/${fixture.id}/seats?limit=500&afterId=${cursor}`);
        if(!ok(response)) throw new Error("Seat discovery failed");
        seats.push(...response.body.seats);cursor=response.body.nextCursor;
      } while(cursor);
      if(seats.length!==state.config.fixture.capacity) throw new Error("Fixture capacity mismatch");
      if(state.controller.signal.aborted) return;
      const running=await record.transaction(async client=>{
        const result=await client.query("UPDATE simulation_runs SET status='RUNNING' WHERE id=$1 AND status='PREPARING' RETURNING id",[state.id]);
        if(result.rowCount) await record.event(client,state.id,"RUN_STARTED",{data:{users:state.config.users.count}});
        return result.rowCount;
      });
      if(!running) {state.stopReason="stop_requested";state.controller.abort();return;}
      const {rows:users}=await pool.query("SELECT * FROM simulation_users WHERE run_id=$1 ORDER BY scheduled_offset_ms,ordinal",[state.id]);
      const epoch=Date.now();let next=0;
      // At most N user promises exist, irrespective of the configured user population.
      async function worker() {
        while(!state.controller.signal.aborted) {
          const row=users[next++];if(!row) return;
          if(!await delay(epoch+row.scheduled_offset_ms-Date.now(),state.controller.signal)) return;
          await executeUser(state,{...row,sequence:0},seats);
        }
      }
      const workers=Array.from({length:Math.min(users.length,state.config.execution.maxConcurrentRequests)},()=>
        worker().catch(error=>{state.error=error.name;state.stopReason="engine_error";state.controller.abort();}));
      await Promise.all(workers);
    } catch(error) {
      if(!state.controller.signal.aborted) {state.error=error.message;state.stopReason="engine_error";state.controller.abort();}
    } finally {
      clearTimeout(deadline);
      await finalize(state);
    }
  }

  async function executeUser(state,user,seats) {
    if(state.controller.signal.aborted) return;
    await record.transaction(async client=>{
      await client.query("UPDATE simulation_users SET status='RUNNING',started_at=clock_timestamp() WHERE id=$1",[user.id]);
      await record.event(client,state.id,"USER_STARTED",{userId:user.id});
    });
    const results=[];
    for(let journey=0;journey<state.config.users.requestsPerUser && !state.controller.signal.aborted;journey++) {
      user.journey=journey;user.bookingId=null;user.paymentId=null;user.transportUnknown=false;
      const result=await executeJourney(state,user,seats);
      results.push({journey,seat_id:user.seatId,booking_id:user.bookingId,payment_id:user.paymentId,...result});
      if(result.result==="UNKNOWN") break; // Never blindly replay a non-idempotent timed-out hold.
    }
    const interrupted=state.controller.signal.aborted;
    const last=results[results.length-1];
    const failed=results.some(r=>["UNKNOWN","CONFLICT","ERROR","PAYMENT_FAILED"].includes(r.result));
    const aggregate=new Set(results.map(r=>r.result)).size>1?"PARTIAL":last?.result||"NO_REQUESTS";
    await record.finishUser(state.id,user,interrupted?"STOPPED":failed?"FAILED":"COMPLETED",
      interrupted?"STOPPED":aggregate,interrupted?state.stopReason:results.find(r=>r.failure_reason)?.failure_reason,results);
  }

  async function executeJourney(state,user,seats) {
    let response;
    for(let retry=0;retry<=state.config.retry.maxRetries;retry++) {
      user.seatId=selectSeat(state.config,seats,user.ordinal,user.journey,retry).id;
      response=await state.send(user,"POST",`/seats/${user.seatId}/hold`,{user_email:`sim-${user.id}-${user.journey}@example.test`},{retryCount:retry});
      if(response.failure) return {result:"UNKNOWN",failure_reason:response.failure};
      if(ok(response)) break;
      const eligible=response.status===409 && ["Seat is already held","Seat is already booked","Seat already has an active booking"].includes(response.body?.error);
      if(!eligible || !state.config.retry.onConflict || retry===state.config.retry.maxRetries) {
        return {result:response.status===409?"CONFLICT":"ERROR",failure_reason:reason(response)};
      }
      await record.emit(state.id,"RETRY_SCHEDULED",{userId:user.id,data:{journey:user.journey,retry_count:retry+1,delay_ms:state.config.retry.intervalMs}});
      if(!await delay(state.config.retry.intervalMs,state.controller.signal)) return {result:"UNKNOWN",failure_reason:"stopped"};
    }
    user.bookingId=response.body?.booking?.id;
    if(!user.bookingId) return {result:"ERROR",failure_reason:"missing_booking_reference"};
    await record.emit(state.id,"HOLD_CREATED",{userId:user.id,data:{seat_id:user.seatId,booking_id:user.bookingId}});
    await record.emit(state.id,"BOOKING_CREATED",{userId:user.id,data:{booking_id:user.bookingId}});
    let booking=await state.send(user,"GET",`/bookings/${user.bookingId}`);
    if(!ok(booking)) return {result:"UNKNOWN",failure_reason:reason(booking)};
    let payment;
    if(state.config.payment.enabled) {
      response=await state.send(user,"POST",`/payments/bookings/${user.bookingId}/payments`);
      if(!ok(response)) return {result:"UNKNOWN",failure_reason:reason(response)};
      user.paymentId=response.body?.payment?.id;
      if(!user.paymentId) return {result:"ERROR",failure_reason:"missing_payment_reference"};
      await record.emit(state.id,"PAYMENT_INITIATED",{userId:user.id,data:{payment_id:user.paymentId,status:response.body.payment.status}});
      if(response.body.payment.status==='INITIATING'&&state.config.payment.experiments?.recoverAmbiguous) {
        const recovered=await state.send(user,'POST',`/simulation/runs/${state.id}/payments/${user.paymentId}/recover`);
        await record.emit(state.id,'PAYMENT_RECOVERY_OBSERVED',{userId:user.id,data:{payment_id:user.paymentId,outcome:recovered.body?.outcome||recovered.failure}});
        response=await state.send(user,'GET',`/payments/${user.paymentId}`);
        if(!ok(response))return {result:'UNKNOWN',failure_reason:reason(response)};
      }
      if(response.body.payment.status==='PENDING'&&state.config.payment.experiments) {
        await require('./paymentExperiments').execute(state,user,booking.body.booking);
      } else if(response.body.payment.status==="PENDING") {
        const generated=await state.send(user,"POST",`/payments/${user.paymentId}/simulate`,{outcome:state.config.payment.outcome,delivery:"manual"});
        if(!ok(generated)) return {result:"UNKNOWN",failure_reason:reason(generated)};
        const delivered=await state.send(user,"POST","/payments/webhooks/mock",generated.body.raw_body,{raw:true,signature:generated.body.signature});
        if(!ok(delivered)) return {result:"UNKNOWN",failure_reason:reason(delivered)};
      }
      booking=await state.send(user,"GET",`/bookings/${user.bookingId}`);
      payment=await state.send(user,"GET",`/payments/${user.paymentId}`);
      if(!ok(booking)||!ok(payment)) return {result:"UNKNOWN",failure_reason:reason(!ok(booking)?booking:payment)};
      const status=payment.body.payment.status;
      if(status==='REFUND_REQUIRED')await record.emit(state.id,'LATE_CAPTURE_OBSERVED',{userId:user.id,data:{payment_id:user.paymentId,booking_id:user.bookingId}});
      if(["SUCCEEDED","FAILED"].includes(status)) await record.emit(state.id,status==="SUCCEEDED"?"PAYMENT_SUCCEEDED":"PAYMENT_FAILED",
        {userId:user.id,data:{payment_id:user.paymentId,booking_id:user.bookingId,payment_status:status,booking_status:booking.body.booking.status}});
    }
    if(state.config.releasePendingHolds && booking.body.booking.status==="PENDING") {
      const cancelled=await state.send(user,"POST",`/bookings/${user.bookingId}/cancel`);
      if(!ok(cancelled)) return {result:"UNKNOWN",failure_reason:reason(cancelled)};
      booking=await state.send(user,"GET",`/bookings/${user.bookingId}`);
      if(!ok(booking)) return {result:"UNKNOWN",failure_reason:reason(booking)};
    }
    const bs=booking.body.booking.status,ps=payment?.body.payment.status;
    const result=bs==="CONFIRMED"&&ps==="SUCCEEDED"?"CONFIRMED":ps==="FAILED"?"PAYMENT_FAILED":
      bs==="CANCELLED"?"CANCELLED":bs==="PENDING"&&!state.config.payment.enabled?"HELD":ps==="REFUND_REQUIRED"?"REFUND_REQUIRED":"UNKNOWN";
    return {result:user.transportUnknown?'UNKNOWN':result,booking_status:bs,payment_status:ps||null,...(result==="PAYMENT_FAILED"?{failure_reason:"provider_failure"}:{})};
  }

  async function finalize(state) {
    await record.transaction(async client=>{
      const stopped=await client.query(`UPDATE simulation_users SET status='STOPPED',finished_at=clock_timestamp(),
        final_result='NOT_STARTED',failure_reason=$2 WHERE run_id=$1 AND status='SCHEDULED' RETURNING id`,[state.id,state.stopReason||"execution_ended"]);
      for(const user of stopped.rows) await record.event(client,state.id,"USER_STOPPED",{userId:user.id,data:{result:"NOT_STARTED"}});
      const interrupted=await client.query(`UPDATE simulation_users SET status='INTERRUPTED',finished_at=clock_timestamp(),
        final_result='UNKNOWN',failure_reason='execution_interrupted' WHERE run_id=$1 AND status='RUNNING' RETURNING id`,[state.id]);
      for(const user of interrupted.rows) await record.event(client,state.id,"USER_FAILED",{userId:user.id,data:{result:"UNKNOWN",reason:"execution_interrupted"}});
      await client.query("UPDATE simulation_runs SET finished_users=(SELECT count(*) FROM simulation_users WHERE run_id=$1 AND status NOT IN ('RUNNING','SCHEDULED')) WHERE id=$1",[state.id]);
    });
    // No new requests during drain. Only read persisted observations; never alter booking outcomes.
    const drainDeadline=Date.now()+state.config.execution.drainTimeoutMs;
    let observed;
    do {
      observed=await snapshot(pool,state.id);
      if(!observed.unresolved || Date.now()>=drainDeadline) break;
      await delay(Math.min(50,drainDeadline-Date.now()));
    } while(true);
    await record.transaction(async client=>{
      const {rows:[run]}=await client.query("SELECT * FROM simulation_runs WHERE id=$1 FOR UPDATE",[state.id]);
      observed=await snapshot(client,state.id);
      const incomplete=observed.unresolved>0 || state.unknown;
      const stopped=state.stopReason || run.status==="STOPPING";
      const status=incomplete?"INTERRUPTED":state.error?"FAILED":stopped?"STOPPED":"COMPLETED";
      if(status==="STOPPED" && ["RUNNING","PREPARING"].includes(run.status)) await client.query("UPDATE simulation_runs SET status='STOPPING' WHERE id=$1",[state.id]);
      await client.query(`UPDATE simulation_runs SET status=$2,engine_finished_at=clock_timestamp(),finished_at=clock_timestamp(),
        finish_reason=$3,execution_summary=$4 WHERE id=$1`,[state.id,status,incomplete?"Partial execution; explicit reconciliation required":state.stopReason||"Execution finished",
        {...observed,transport_unknown:state.unknown,execution_error:state.error?"engine_error":null}]);
      await record.event(client,state.id,status==="COMPLETED"?"RUN_COMPLETED":status==="STOPPED"?"RUN_STOPPED":`RUN_${status}`,{data:{...observed,status}});
    });
  }

  async function stop(id) {
    runs.assertEnabled();
    const state=active.get(id);
    if(state) {state.stopReason="stop_requested";state.controller.abort();await record.emit(id,"RUN_STOP_REQUESTED");}
    return runs.stopRun(id);
  }
  async function shutdown() {
    const states=[...active.values()];
    for(const state of states) {state.stopReason="server_shutdown";state.controller.abort();}
    await Promise.all(states.map(state=>state.promise));
  }
  return {start,stop,shutdown,wait:id=>active.get(id)?.promise||Promise.resolve()};
}
module.exports={createEngine};
