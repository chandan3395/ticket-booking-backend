const express=require("express");
const pool=require("../src/db");
const {createApp}=require("../src/server");
const {arrivalOffset,selectSeat}=require("../src/simulation/scheduling");
const {executionConfig}=require("../src/simulation/scenarioSchema");
const {spawn}=require("node:child_process");

process.env.SIMULATION_CONTROL_TOKEN="engine-control-secret";
process.env.MOCK_PAYMENT_SIMULATION_ENABLED="true";
process.env.MOCK_PAYMENT_SIMULATION_TOKEN="engine-provider-secret";
process.env.MOCK_PAYMENT_WEBHOOK_SECRET="engine-webhook-secret";
jest.setTimeout(30000);

describe("Real HTTP simulation engine",()=>{
  let app,server,base,delayHold=0,delayResponse=0,active=0,peak=0;
  const runs=[],scenarios=[],delays=[];
  const config=(override={})=>({schemaVersion:2,fixture:{capacity:1,pricePaise:10000},
    payment:{enabled:true,outcome:"SUCCESS"},users:{count:4,requestsPerUser:1},seatSelection:"same",
    execution:{maxConcurrentRequests:4,requestTimeoutMs:2000,maxDurationMs:10000,drainTimeoutMs:50},...override});
  beforeAll(async()=>{
    app=createApp({simulation:true});
    const transport=express();
    transport.use((req,res,next)=>{
      if(req.headers["x-simulation-run-id"]) {
        active++;peak=Math.max(peak,active);let ended=false;
        const end=()=>{if(!ended){ended=true;active--;}};
        res.once("finish",end);res.once("close",end);
      }
      if(delayResponse && /\/hold$/.test(req.path)) {
        const json=res.json.bind(res);
        res.json=body=>{delays.push(new Promise(resolve=>setTimeout(()=>{json(body);resolve();},delayResponse)));return res;};
      }
      if(delayHold && /\/hold$/.test(req.path)) delays.push(new Promise(resolve=>setTimeout(()=>{next();resolve();},delayHold)));
      else next();
    });
    transport.use(app);
    server=transport.listen(0,"127.0.0.1");await new Promise(resolve=>server.once("listening",resolve));
    base=`http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async()=>{await app.locals.simulationEngine.shutdown();server.closeIdleConnections();await new Promise(resolve=>server.close(resolve));});
  async function call(method,path,body,headers={}) {
    const response=await fetch(base+path,{method,headers:{"content-type":"application/json","x-simulation-control-token":process.env.SIMULATION_CONTROL_TOKEN,...headers},body:body===undefined?undefined:JSON.stringify(body)});
    return {status:response.status,body:await response.json()};
  }
  async function saved(settings=config()) {
    const scenario=await call("POST","/simulation/scenarios",{name:"HTTP engine integration",config:settings});
    expect(scenario.status).toBe(201);scenarios.push(scenario.body.scenario.id);
    const run=await call("POST","/simulation/runs",{scenario_id:scenario.body.scenario.id});
    expect(run.status).toBe(201);runs.push(run.body.run.id);
    return run.body;
  }
  async function start(run) {
    const result=await call("POST",`/simulation/runs/${run.run.id}/start`,{}, {"x-simulation-run-token":run.run_token});
    expect(result.status).toBe(202);return result;
  }
  async function finished(run) {
    await app.locals.simulationEngine.wait(run.run.id);
    return (await call("GET",`/simulation/runs/${run.run.id}`)).body.run;
  }
  const users=id=>pool.query("SELECT * FROM simulation_users WHERE run_id=$1 ORDER BY ordinal",[id]).then(r=>r.rows);
  const traces=id=>pool.query("SELECT * FROM simulation_request_attempts WHERE run_id=$1 ORDER BY id",[id]).then(r=>r.rows);
  async function waitFor(predicate) {
    const end=Date.now()+8000;
    while(Date.now()<end) {const result=await predicate();if(result)return result;await new Promise(r=>setTimeout(r,15));}
    throw new Error("Timed out waiting for engine observation");
  }
  afterEach(async()=>{
    delayHold=delayResponse=0;
    await app.locals.simulationEngine.shutdown();await Promise.all(delays.splice(0));
    for(const id of runs.splice(0)) {
      await pool.query(`DELETE FROM payment_webhook_events WHERE payment_id IN (SELECT p.id FROM payments p
        JOIN bookings b ON b.id=p.booking_id JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1)`,[id]);
      await pool.query("DELETE FROM mock_provider_events WHERE order_id IN (SELECT id FROM mock_provider_orders WHERE run_id=$1)",[id]);
      await pool.query("DELETE FROM mock_provider_orders WHERE run_id=$1",[id]);
      await pool.query(`DELETE FROM payments WHERE booking_id IN (SELECT b.id FROM bookings b JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1)`,[id]);
      await pool.query("DELETE FROM bookings WHERE seat_id IN (SELECT s.id FROM seats s JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1)",[id]);
      await pool.query("DELETE FROM events WHERE simulation_run_id=$1",[id]);
      await pool.query("DELETE FROM domain_event_outbox WHERE run_id=$1",[id]);
      await pool.query("DELETE FROM simulation_runs WHERE id=$1",[id]);
    }
    for(const id of scenarios.splice(0)) await pool.query("DELETE FROM simulation_scenarios WHERE id=$1",[id]);
    active=peak=0;
  });

  test("simultaneous same-seat users produce one actual confirmed booking",async()=>{
    const run=await saved();await start(run);const result=await finished(run);
    expect(result.status).toBe("COMPLETED");expect(result.execution_summary.confirmed_bookings).toBe(1);
    const rows=await users(run.run.id);
    expect(rows.filter(u=>u.final_result==="CONFIRMED")).toHaveLength(1);
    expect(rows.filter(u=>u.final_result==="CONFLICT")).toHaveLength(3);
    expect(rows.every(u=>u.scheduled_offset_ms===0)).toBe(true);
    const requests=await traces(run.run.id);
    expect(requests.filter(r=>r.endpoint.endsWith("/hold")&&r.http_status===201)).toHaveLength(1);
    expect(requests.some(r=>r.endpoint==="/payments/webhooks/mock"&&r.http_status===200)).toBe(true);
    expect(result.dispatched_requests).toBe(requests.length);
    expect(result.completed_requests).toBe(requests.length);
    expect(result.finished_users).toBe(4);
    const events=(await call("GET",`/simulation/runs/${run.run.id}/events?limit=500`)).body.items;
    for(const type of ["RUN_STARTED","USER_STARTED","REQUEST_DISPATCHED","REQUEST_COMPLETED","HOLD_CREATED","BOOKING_CREATED","PAYMENT_INITIATED","PAYMENT_SUCCEEDED","USER_COMPLETED","USER_FAILED","RUN_COMPLETED"]) {
      expect(events.some(e=>e.event_type===type)).toBe(true);
    }
  });

  test("distributed seats and multiple requests per user preserve independent traces",async()=>{
    const run=await saved(config({fixture:{capacity:4,pricePaise:10000},users:{count:2,requestsPerUser:2},seatSelection:"distributed"}));
    await start(run);expect((await finished(run)).execution_summary.confirmed_bookings).toBe(4);
    const rows=await users(run.run.id);expect(new Set(rows.map(u=>u.id)).size).toBe(2);
    expect(rows.every(u=>u.results.length===2&&u.results.every(r=>r.result==="CONFIRMED"))).toBe(true);
    const requests=await traces(run.run.id);
    for(const user of rows) {
      const own=requests.filter(r=>r.user_id===user.id);
      expect(own.map(r=>r.sequence)).toEqual(Array.from({length:14},(_,i)=>i+1));
      expect(own.every(r=>r.completed_at>=r.dispatched_at)).toBe(true);
      expect(own.filter(r=>r.endpoint.endsWith("/hold"))).toHaveLength(2);
    }
    const persisted=JSON.stringify({requests,rows});
    for(const secret of [run.run_token,process.env.MOCK_PAYMENT_SIMULATION_TOKEN,process.env.MOCK_PAYMENT_WEBHOOK_SECRET,process.env.SIMULATION_CONTROL_TOKEN]) expect(persisted).not.toContain(secret);
    expect(persisted).not.toContain("user_email");expect(persisted).not.toContain('"signature"');
  });

  test.each(["batch","staggered","randomized"])("%s arrivals follow persisted deterministic schedules",async mode=>{
    const settings=config({fixture:{capacity:4,pricePaise:10000},seatSelection:"distributed",seed:"arrival-seed",
      arrivals:{mode,batchSize:2,batchDelayMs:120,intervalMs:80,windowMs:200}});
    const run=await saved(settings);await start(run);expect((await finished(run)).status).toBe("COMPLETED");
    const rows=await users(run.run.id);const resolved=executionConfig(settings);
    expect(rows.map(r=>r.scheduled_offset_ms)).toEqual(rows.map(r=>arrivalOffset(resolved,r.ordinal)));
    const started=(await pool.query("SELECT occurred_at FROM domain_event_outbox WHERE run_id=$1 AND event_type='RUN_STARTED'",[run.run.id])).rows[0].occurred_at;
    for(const row of rows) expect(row.started_at.getTime()).toBeGreaterThanOrEqual(started.getTime()+row.scheduled_offset_ms-5);
  });

  test.each(["sequential","random"])("%s seat selection uses discovered IDs",async strategy=>{
    const settings=config({fixture:{capacity:3,pricePaise:10000},users:{count:1,requestsPerUser:3},seatSelection:strategy,
      payment:{enabled:false,outcome:"SUCCESS"},releasePendingHolds:true,seed:"selection-test"});
    const run=await saved(settings);await start(run);expect((await finished(run)).status).toBe("COMPLETED");
    const seats=(await pool.query("SELECT s.id FROM seats s JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1 ORDER BY s.id",[run.run.id])).rows;
    const holds=(await traces(run.run.id)).filter(r=>r.endpoint.endsWith("/hold"));
    expect(holds.map(r=>r.selected_seat_id)).toEqual([0,1,2].map(j=>selectSeat(executionConfig(settings),seats,0,j,0).id));
  });

  test("HTTP concurrency and per-user dispatch delays are actually bounded",async()=>{
    delayHold=60;
    const run=await saved(config({fixture:{capacity:6,pricePaise:10000},users:{count:6,requestsPerUser:1},seatSelection:"distributed",
      execution:{maxConcurrentRequests:2,perUserRequestDelayMs:20,maxDurationMs:10000}}));
    await start(run);const result=await finished(run);
    expect(result.status).toBe("COMPLETED");expect(peak).toBeLessThanOrEqual(2);expect(peak).toBe(2);
    expect(result.peak_concurrency).toBe(2);
    const requests=await traces(run.run.id);
    for(const user of await users(run.run.id)) {
      const own=requests.filter(r=>r.user_id===user.id);
      for(let i=1;i<own.length;i++) expect(own[i].dispatched_at-own[i-1].dispatched_at).toBeGreaterThanOrEqual(18);
    }
  });

  test("eligible hold conflicts retry only up to the configured bound",async()=>{
    const run=await saved(config({users:{count:2,requestsPerUser:1},payment:{enabled:false,outcome:"SUCCESS"},releasePendingHolds:true,
      retry:{onConflict:true,maxRetries:2,intervalMs:10},execution:{maxConcurrentRequests:2,perUserRequestDelayMs:40}}));
    await start(run);expect((await finished(run)).status).toBe("COMPLETED");
    const holds=(await traces(run.run.id)).filter(r=>r.endpoint.endsWith("/hold"));
    expect(holds.some(r=>r.http_status===409)).toBe(true);expect(holds.some(r=>r.retry_count>0)).toBe(true);
    expect(Math.max(...holds.map(r=>r.retry_count))).toBeLessThanOrEqual(2);
    const retryEvents=await pool.query("SELECT * FROM domain_event_outbox WHERE run_id=$1 AND event_type='RETRY_SCHEDULED'",[run.run.id]);
    expect(retryEvents.rowCount).toBeGreaterThan(0);
  });

  test("payment failure is observed, not counted as confirmation",async()=>{
    const run=await saved(config({users:{count:1,requestsPerUser:1},payment:{enabled:true,outcome:"FAILURE"},releasePendingHolds:true}));
    await start(run);const result=await finished(run);
    expect(result.status).toBe("COMPLETED");expect(result.execution_summary.confirmed_bookings).toBe(0);
    const [user]=await users(run.run.id);expect(user.final_result).toBe("PAYMENT_FAILED");
    expect(user.results[0]).toMatchObject({booking_status:"CANCELLED",payment_status:"FAILED"});
    expect((await pool.query("SELECT * FROM domain_event_outbox WHERE run_id=$1 AND event_type='PAYMENT_SUCCEEDED'",[run.run.id])).rowCount).toBe(0);
  });

  test("response timeout after committed hold preserves ambiguity without retry or deletion",async()=>{
    delayResponse=400;
    const run=await saved(config({users:{count:1,requestsPerUser:1},execution:{maxConcurrentRequests:1,requestTimeoutMs:150,drainTimeoutMs:30},retry:{onConflict:true,maxRetries:3}}));
    await start(run);const result=await finished(run);
    expect(result.status).toBe("INTERRUPTED");expect(result.execution_summary.pending_bookings).toBe(1);
    const holds=(await traces(run.run.id)).filter(r=>r.endpoint.endsWith("/hold"));
    expect(holds).toHaveLength(1);expect(holds[0].http_status).toBeNull();expect(holds[0].failure_reason).toBe("timeout_unknown");
    expect((await users(run.run.id))[0].final_result).toBe("UNKNOWN");
  });

  test("stop cancels future arrivals, preserves partial traces and makes no post-stop dispatches",async()=>{
    const run=await saved(config({fixture:{capacity:6,pricePaise:10000},users:{count:6,requestsPerUser:1},seatSelection:"distributed",
      arrivals:{mode:"staggered",intervalMs:1000}}));
    await start(run);
    await waitFor(async()=> (await users(run.run.id)).some(u=>u.final_result==="CONFIRMED"));
    const stopped=await call("POST",`/simulation/runs/${run.run.id}/stop`,{});expect(stopped.status).toBe(202);
    const result=await finished(run);expect(result.status).toBe("STOPPED");
    const rows=await users(run.run.id);expect(rows.some(u=>u.final_result==="NOT_STARTED")).toBe(true);
    const stopEvent=(await pool.query("SELECT occurred_at FROM domain_event_outbox WHERE run_id=$1 AND event_type='RUN_STOP_REQUESTED'",[run.run.id])).rows[0];
    expect((await traces(run.run.id)).every(r=>!r.dispatched_at||r.dispatched_at<=stopEvent.occurred_at)).toBe(true);
    expect(result.execution_summary.confirmed_bookings).toBeGreaterThan(0);
  });

  test("maximum duration bounds arrivals and leaves a terminal partial result",async()=>{
    const run=await saved(config({users:{count:5,requestsPerUser:1},arrivals:{mode:"staggered",intervalMs:2000},execution:{maxDurationMs:300,drainTimeoutMs:10}}));
    const began=Date.now();await start(run);const result=await finished(run);
    expect(["STOPPED","INTERRUPTED"]).toContain(result.status);expect(Date.now()-began).toBeLessThan(3000);
    expect((await users(run.run.id)).some(u=>u.final_result==="NOT_STARTED")).toBe(true);
  });

  test("stopping an in-flight hold preserves its committed booking and unknown response",async()=>{
    delayResponse=400;
    const run=await saved(config({users:{count:3,requestsPerUser:1},arrivals:{mode:"staggered",intervalMs:2000},execution:{maxConcurrentRequests:1,drainTimeoutMs:20}}));
    await start(run);
    await waitFor(async()=>{
      const result=await pool.query("SELECT b.id FROM bookings b JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1",[run.run.id]);
      return result.rowCount===1;
    });
    await call("POST",`/simulation/runs/${run.run.id}/stop`,{});
    const result=await finished(run);
    expect(result.status).toBe("INTERRUPTED");expect(result.execution_summary.pending_bookings).toBe(1);
    const holds=(await traces(run.run.id)).filter(r=>r.endpoint.endsWith("/hold"));
    expect(holds).toHaveLength(1);expect(holds[0].failure_reason).toBe("aborted_unknown");
    expect((await users(run.run.id)).filter(u=>u.final_result==="NOT_STARTED")).toHaveLength(2);
  });

  test("execution uses existing capability/isolation and repeat start creates no duplicate users",async()=>{
    const run=await saved();const other=await saved();
    expect((await call("POST",`/simulation/runs/${run.run.id}/start`,{}, {"x-simulation-run-token":other.run_token})).status).toBe(403);
    await start(run);await start(run);await finished(run);
    expect(await users(run.run.id)).toHaveLength(4);
    expect(await users(other.run.id)).toHaveLength(0);
    const scoped=await call("GET","/events",undefined,{"x-simulation-run-id":other.run.id,"x-simulation-run-token":other.run_token});
    expect(scoped.body.events).toHaveLength(0);
    const list=await call("GET",`/simulation/runs/${run.run.id}/requests?limit=2`);
    expect(list.body.items).toHaveLength(2);expect(list.body.nextCursor).toBeTruthy();
  });

  test("rejects unsupported behavior and an excessive request budget",async()=>{
    expect((await call("POST","/simulation/scenarios",{name:"invalid",config:config({payment:{enabled:true,outcome:"SUCCESS",probability:0.5}})})).status).toBe(422);
    expect((await call("POST","/simulation/scenarios",{name:"invalid",config:config({users:{count:1000,requestsPerUser:100}})})).status).toBe(422);
  });

  test("closed-run holds remain recoverable without blocking active expiration",async()=>{
    async function held() {
      const run=await saved(config());
      await call("POST",`/simulation/runs/${run.run.id}/prepare`,{});
      const headers={"x-simulation-run-id":run.run.id,"x-simulation-run-token":run.run_token};
      const event=await call("POST","/events",{name:"Expiration isolation",venue:"Local",starts_at:"2027-01-01T00:00:00Z",capacity:1,price_paise:10000},headers);
      const list=await call("GET",`/events/${event.body.event.id}/seats`,undefined,headers);
      const seatId=list.body.seats[0].id;
      const hold=await call("POST",`/seats/${seatId}/hold`,{user_email:"expiration@example.test"},headers);
      await pool.query("UPDATE bookings SET hold_expires_at=now()-interval '1 minute' WHERE id=$1",[hold.body.booking.id]);
      await pool.query("UPDATE seats SET hold_expires_at=now()-interval '1 minute' WHERE id=$1",[seatId]);
      return {run,seatId};
    }
    const first=await held();await require("../src/simulation/lifecycle").markInterruptedRuns();
    const second=await held();
    const {expireExpiredHolds,expireHold}=require("../src/services/holdExpirationService");
    expect((await expireHold(first.seatId)).outcome).toBe("not_expired");
    await expireExpiredHolds();
    expect((await pool.query("SELECT status FROM seats WHERE id=$1",[first.seatId])).rows[0].status).toBe("HELD");
    expect((await pool.query("SELECT status FROM seats WHERE id=$1",[second.seatId])).rows[0].status).toBe("AVAILABLE");
    await call("POST",`/simulation/runs/${second.run.run.id}/stop`,{});
    await call("POST",`/simulation/runs/${first.run.run.id}/recovery`,{});
    expect((await expireHold(first.seatId)).outcome).toBe("expired");
    expect((await call("POST",`/simulation/runs/${first.run.run.id}/stop`,{})).body.run.status).toBe("STOPPED");
  });

  test("process death preserves dispatched traces and recovery never replays virtual users",async()=>{
    const run=await saved(config({users:{count:2,requestsPerUser:1},payment:{enabled:false,outcome:"SUCCESS"},arrivals:{mode:"staggered",intervalMs:5000},execution:{requestTimeoutMs:10000,maxDurationMs:20000}}));
    const script=`
      const express=require('express');const app=require('./src/server').createApp({simulation:true});
      const outer=express();outer.use((req,res,next)=>{if(/^\\/bookings\\/\\d+$/.test(req.path))setTimeout(next,10000);else next();});outer.use(app);
      const server=outer.listen(0,'127.0.0.1',async()=>{
        try{await app.locals.simulationEngine.start(process.env.ENGINE_TEST_RUN,process.env.ENGINE_TEST_TOKEN,'http://127.0.0.1:'+server.address().port);}
        catch(error){console.error(error.message);process.exit(1);}
      });`;
    const child=spawn(process.execPath,["-e",script],{env:{...process.env,ENGINE_TEST_RUN:run.run.id,ENGINE_TEST_TOKEN:run.run_token},stdio:["ignore","pipe","pipe"]});
    let errors="";child.stderr.on("data",chunk=>{errors+=chunk.toString();});
    try {
      await waitFor(async()=>{
        if(child.exitCode!==null) throw new Error(`Child failed: ${errors}`);
        return (await traces(run.run.id)).some(r=>r.endpoint.startsWith("/bookings/")&&r.status==="DISPATCHED");
      });
    } finally {
      if(child.exitCode===null && child.signalCode===null){const exit=new Promise(resolve=>child.once("exit",resolve));child.kill("SIGKILL");await exit;}
    }
    await require("../src/simulation/lifecycle").markInterruptedRuns();
    const result=(await call("GET",`/simulation/runs/${run.run.id}`)).body.run;
    expect(result.status).toBe("INTERRUPTED");
    const requests=await traces(run.run.id);const interrupted=requests.find(r=>r.failure_reason==="process_interrupted");
    expect(interrupted.status).toBe("INTERRUPTED");expect(interrupted.completed_at).toBeNull();
    expect((await users(run.run.id)).every(u=>u.status==="INTERRUPTED")).toBe(true);
    expect((await call("POST",`/simulation/runs/${run.run.id}/recovery`,{})).body.run.status).toBe("STOPPING");
    const bookingId=requests.find(r=>r.response_summary?.booking?.id)?.response_summary.booking.id;
    expect(bookingId).toBeTruthy();
    await call("POST",`/bookings/${bookingId}/cancel`,{}, {"x-simulation-run-id":run.run.id,"x-simulation-run-token":run.run_token});
    expect((await call("POST",`/simulation/runs/${run.run.id}/stop`,{})).body.run.status).toBe("STOPPED");
    expect((await traces(run.run.id)).filter(r=>r.endpoint.endsWith("/hold"))).toHaveLength(1);
  });
});
