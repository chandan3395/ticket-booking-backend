const request = require("supertest");
const crypto = require("node:crypto");
const pool = require("../src/db");
const { createApp } = require("../src/server");
const runs = require("../src/simulation/runService");
const { resolveConfig } = require("../src/config/runtime");
const app = createApp({ simulation: true });
const config = {schemaVersion:1,fixture:{capacity:1,pricePaise:10000},payment:{outcome:"SUCCESS"}};
process.env.SIMULATION_CONTROL_TOKEN="test-control-token";
process.env.MOCK_PAYMENT_SIMULATION_ENABLED="true";
process.env.MOCK_PAYMENT_SIMULATION_TOKEN="test-mock-token";
process.env.MOCK_PAYMENT_WEBHOOK_SECRET="test-webhook-secret";

describe("Simulation foundation", () => {
  const scenarioIds=[], runIds=[];
  const control = (method,path) => request(app)[method](path).set("x-simulation-control-token",process.env.SIMULATION_CONTROL_TOKEN);
  const scoped = (method,path,run) => request(app)[method](path)
    .set("x-simulation-run-id",run.run.id).set("x-simulation-run-token",run.run_token);
  async function fixtureRun() {
    const created=await control("post","/simulation/scenarios").send({name:"Foundation test",config});
    expect(created.status).toBe(201); scenarioIds.push(created.body.scenario.id);
    const result=await control("post","/simulation/runs").send({scenario_id:created.body.scenario.id});
    expect(result.status).toBe(201);runIds.push(result.body.run.id);
    return result.body;
  }
  async function fixtureEvent(run) {
    expect((await control("post",`/simulation/runs/${run.run.id}/prepare`)).status).toBe(200);
    const created=await scoped("post","/events",run).send({name:"Scoped fixture",venue:"Local",starts_at:"2027-01-01T00:00:00Z",capacity:1,price_paise:10000});
    expect(created.status).toBe(201);
    const seats=await scoped("get",`/events/${created.body.event.id}/seats`,run);
    expect(seats.status).toBe(200);
    return {eventId:created.body.event.id,seatId:seats.body.seats[0].id};
  }
  afterEach(async () => {
    // Fixture-scoped cleanup only; never truncate shared tables.
    for (const id of runIds.splice(0)) {
      await pool.query(`DELETE FROM payment_webhook_events WHERE payment_id IN (
        SELECT p.id FROM payments p JOIN bookings b ON b.id=p.booking_id JOIN seats s ON s.id=b.seat_id
        JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1)`,[id]);
      await pool.query("DELETE FROM mock_provider_events WHERE order_id IN (SELECT id FROM mock_provider_orders WHERE run_id=$1)",[id]);
      await pool.query("DELETE FROM mock_provider_orders WHERE run_id=$1",[id]);
      await pool.query(`DELETE FROM payments WHERE booking_id IN (SELECT b.id FROM bookings b
        JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1)`,[id]);
      await pool.query("DELETE FROM bookings WHERE seat_id IN (SELECT s.id FROM seats s JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1)",[id]);
      await pool.query("DELETE FROM events WHERE simulation_run_id=$1",[id]);
      await pool.query("DELETE FROM domain_event_outbox WHERE run_id=$1",[id]);
      await pool.query("DELETE FROM simulation_runs WHERE id=$1",[id]);
    }
    for(const id of scenarioIds.splice(0)) await pool.query("DELETE FROM simulation_scenarios WHERE id=$1",[id]);
  });

  test("persists unique scenarios/runs and immutable configuration snapshots",async()=>{
    const first=await fixtureRun(),second=await fixtureRun();
    expect(first.run.id).not.toBe(second.run.id);
    expect(first.run.scenario_id).not.toBe(second.run.scenario_id);
    expect(first.run.config_snapshot).toEqual(config);
    expect(first.run.status).toBe("CREATED");
    expect(first.run.created_at).toBeTruthy();
    expect(first.run.token_hash).toBeUndefined();
    const freshApp=createApp({simulation:true});
    const read=await request(freshApp).get(`/simulation/runs/${first.run.id}`).set("x-simulation-control-token",process.env.SIMULATION_CONTROL_TOKEN);
    expect(read.body.run.config_snapshot).toEqual(config);
    await expect(pool.query("UPDATE simulation_scenarios SET name='changed' WHERE id=$1",[first.run.scenario_id])).rejects.toMatchObject({code:"23514"});
    await expect(pool.query("UPDATE simulation_runs SET config_snapshot='{}' WHERE id=$1",[first.run.id])).rejects.toMatchObject({code:"23514"});
  });

  test("requires control credentials and rejects unsupported configuration",async()=>{
    expect((await request(app).post("/simulation/scenarios").send({name:"x",config})).status).toBe(401);
    expect((await control("post","/simulation/scenarios").send({name:"x",config:{...config,users:{count:20}}})).status).toBe(422);
    expect((await control("get","/simulation/runs/not-a-uuid")).status).toBe(400);
  });

  test("database enforces one active run and legal lifecycle",async()=>{
    const first=await fixtureRun(),second=await fixtureRun();
    expect((await control("post",`/simulation/runs/${first.run.id}/prepare`)).status).toBe(200);
    expect((await control("post",`/simulation/runs/${second.run.id}/prepare`)).status).toBe(409);
    await expect(pool.query("UPDATE simulation_runs SET status='COMPLETED',finished_at=now() WHERE id=$1",[first.run.id])).rejects.toMatchObject({code:"23514"});
    const stop=await control("post",`/simulation/runs/${first.run.id}/stop`);
    expect(stop.body.run.status).toBe("STOPPED");
    expect(stop.body.run.finished_at).toBeTruthy();
    expect((await control("post",`/simulation/runs/${first.run.id}/stop`)).body.run.status).toBe("STOPPED");
    expect((await control("post",`/simulation/runs/${second.run.id}/prepare`)).status).toBe(200);
  });

  test("requires run capability, scopes reads and rejects cross-run entity mutations",async()=>{
    const first=await fixtureRun(),second=await fixtureRun();
    const fixture=await fixtureEvent(first);
    expect((await request(app).get("/events")).status).toBe(401);
    expect((await scoped("get","/events",second)).body.events).toHaveLength(0);
    expect((await scoped("get",`/events/${fixture.eventId}/seats`,second)).status).toBe(404);
    const fake={...first,run_token:crypto.randomBytes(32).toString("hex")};
    expect((await scoped("post",`/seats/${fixture.seatId}/hold`,fake).send({user_email:"x@example.test"})).status).toBe(403);
    expect((await scoped("post",`/seats/${fixture.seatId}/hold`,second).send({user_email:"x@example.test"})).status).not.toBe(201);
    await expect(pool.query("UPDATE events SET simulation_run_id=$1 WHERE id=$2",[second.run.id,fixture.eventId])).rejects.toMatchObject({code:"23514"});
  });

  test("stop does not claim settlement while a payment remains unresolved",async()=>{
    const run=await fixtureRun();const fixture=await fixtureEvent(run);
    const held=await scoped("post",`/seats/${fixture.seatId}/hold`,run).send({user_email:"hold@example.test"});
    const bookingId=held.body.booking.id;
    const paid=await scoped("post",`/payments/bookings/${bookingId}/payments`,run).set("Idempotency-Key","run-payment-key");
    expect(paid.status).toBe(201);
    expect((await control("post",`/simulation/runs/${run.run.id}/stop`)).body.run.status).toBe("STOPPING");
    expect((await scoped("post",`/seats/${fixture.seatId}/hold`,run).send({user_email:"blocked@example.test"})).status).toBe(409);
    const notification=await scoped("post",`/payments/${paid.body.payment.id}/simulate`,run)
      .set("x-mock-simulation-token",process.env.MOCK_PAYMENT_SIMULATION_TOKEN).send({outcome:"SUCCESS"});
    expect(notification.body.outcome).toBe("confirmed");
    expect((await control("post",`/simulation/runs/${run.run.id}/stop`)).body.run.status).toBe("STOPPED");
    await expect(pool.query("UPDATE bookings SET status='CANCELLED' WHERE id=$1",[bookingId])).rejects.toMatchObject({code:"23514"});
  });

  test("transactional evidence appears only after commit and excludes rolled-back changes",async()=>{
    const run=await fixtureRun();const fixture=await fixtureEvent(run);
    const client=await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE seats SET status='HELD',hold_expires_at=now()+interval '1 minute' WHERE id=$1",[fixture.seatId]);
      const invisible=await pool.query("SELECT * FROM domain_event_outbox WHERE run_id=$1 AND entity_type='seats' AND new_status='HELD'",[run.run.id]);
      expect(invisible.rowCount).toBe(0);
      await client.query("ROLLBACK");
    } finally {client.release();}
    await scoped("post",`/seats/${fixture.seatId}/hold`,run).send({user_email:"evidence@example.test"});
    const facts=await pool.query("SELECT * FROM domain_event_outbox WHERE run_id=$1 AND entity_type='seats' AND new_status='HELD'",[run.run.id]);
    expect(facts.rowCount).toBe(1);
  });

  test("run recovery cannot target another run's payment",async()=>{
    const run=await fixtureRun(),other=await fixtureRun();const fixture=await fixtureEvent(run);
    const held=await scoped("post",`/seats/${fixture.seatId}/hold`,run).send({user_email:"isolation@example.test"});
    const paid=await scoped("post",`/payments/bookings/${held.body.booking.id}/payments`,run).set("Idempotency-Key","run-recovery-key");
    expect((await control("post",`/simulation/runs/${other.run.id}/payments/${paid.body.payment.id}/recover`)).status).toBe(404);
    expect((await control("post",`/simulation/runs/${run.run.id}/payments/${paid.body.payment.id}/recover`)).body.outcome).toBe("awaiting_provider_event");
  });

  test("alternative numeric/encoded paths cannot bypass ownership checks",async()=>{
    const run=await fixtureRun(),other=await fixtureRun();const fixture=await fixtureEvent(run);
    const held=await scoped("post",`/seats/${fixture.seatId}/hold`,run).send({user_email:"path@example.test"});
    const id=held.body.booking.id;
    for (const value of [`${id}e0`,`+${id}`,String(id).split("").map(c=>`%${c.charCodeAt(0).toString(16)}`).join("")]) {
      const result=await scoped("get",`/bookings/${value}`,other);
      expect(result.status).toBe(404);
    }
  });

  test("restart marks unfinished runs interrupted; explicit recovery reopens only draining",async()=>{
    const run=await fixtureRun();const fixture=await fixtureEvent(run);
    await scoped("post",`/seats/${fixture.seatId}/hold`,run).send({user_email:"restart@example.test"});
    const {acquireInstance}=require("../src/simulation/lifecycle");
    const release=await acquireInstance();
    try {
      expect((await runs.getRun(run.run.id)).status).toBe("INTERRUPTED");
      await expect(acquireInstance()).rejects.toThrow("already owns");
    } finally {await release();}
    const recovery=await control("post",`/simulation/runs/${run.run.id}/recovery`);
    expect(recovery.body.run.status).toBe("STOPPING");
    expect(recovery.body.run.finished_at).toBeNull();
    expect((await scoped("post",`/seats/${fixture.seatId}/hold`,run).send({user_email:"no-new-work@example.test"})).status).toBe(409);
    expect((await control("post",`/simulation/runs/${run.run.id}/stop`)).status).toBe(202);
  });

  test("replacement waits for the advisory lock and acquires it after release",async()=>{
    const {acquireInstance,acquireInstanceWithRetry}=require("../src/simulation/lifecycle");
    const owner=await acquireInstance();
    let acquired=false;
    const waiting=acquireInstanceWithRetry({retryIntervalMs:10,timeoutMs:1000}).then(release=>{acquired=true;return release;});
    await new Promise(resolve=>setTimeout(resolve,40));
    expect(acquired).toBe(false);
    await owner();
    const replacement=await waiting;
    expect(typeof replacement).toBe("function");
    await replacement();
  });

  test("lock standby remains healthy and rejects application requests temporarily",async()=>{
    const standby=createApp({simulation:true,simulationReady:false});
    const health=await request(standby).get("/health");
    expect(health.status).toBe(200);
    expect(health.body.simulation).toBe("standby");
    expect((await request(standby).get("/health/db")).status).toBe(200);
    const session=await request(standby).get("/simulation/session");
    expect(session.status).toBe(503);
    expect(session.headers["retry-after"]).toBe("2");
    expect(session.body.code).toBe("simulation_standby");
    expect((await request(standby).get("/events")).status).toBe(503);
  });

  test("lock wait timeout and shutdown cancellation fail closed",async()=>{
    const {acquireInstance,acquireInstanceWithRetry}=require("../src/simulation/lifecycle");
    const owner=await acquireInstance();
    await expect(acquireInstanceWithRetry({retryIntervalMs:10,timeoutMs:60})).rejects.toMatchObject({code:"simulation_lock_timeout"});
    const abort=new AbortController();
    const waiting=acquireInstanceWithRetry({retryIntervalMs:10,timeoutMs:1000,signal:abort.signal});
    await new Promise(resolve=>setTimeout(resolve,20));
    abort.abort();
    await expect(waiting).resolves.toBeNull();
    await owner();
  });

  test("transient database connection errors retry without taking an unowned lock",async()=>{
    const {acquireInstance,acquireInstanceWithRetry}=require("../src/simulation/lifecycle");
    const owner=await acquireInstance();
    const verify=pool.verifyDatabase;
    let attempts=0;
    pool.verifyDatabase=async()=>{
      attempts++;
      if(attempts===1)throw Object.assign(new Error("temporary database disconnect"),{code:"ECONNRESET"});
      return verify();
    };
    try {
      const waiting=acquireInstanceWithRetry({retryIntervalMs:10,timeoutMs:1000});
      await new Promise(resolve=>setTimeout(resolve,30));
      await owner();
      const replacement=await waiting;
      expect(attempts).toBeGreaterThan(1);
      expect(typeof replacement).toBe("function");
      await replacement();
    } finally {
      pool.verifyDatabase=verify;
    }
  });

  test("a transaction admitted before stop prevents premature terminal status",async()=>{
    const run=await fixtureRun();const fixture=await fixtureEvent(run);
    const client=await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO bookings(seat_id,user_email,status,hold_expires_at)
        VALUES($1,'race@example.test','PENDING',now()+interval '5 minutes')`,[fixture.seatId]);
      const stopping=runs.stopRun(run.run.id);
      await client.query("COMMIT");
      expect((await stopping).status).toBe("STOPPING");
    } finally {await client.query("ROLLBACK");client.release();}
  });
});

describe("Database/profile boundaries",()=>{
  test.each(["ticket_booking","ticket_booking_test"])("simulation refuses %s",database=>{
    expect(()=>resolveConfig({APP_PROFILE:"simulation",PGDATABASE:database})).toThrow("requires ticket_booking_simulation");
  });
  test("development refuses reserved databases and conflicting URL",()=>{
    expect(()=>resolveConfig({PGDATABASE:"ticket_booking_simulation"})).toThrow("reserved");
    expect(()=>resolveConfig({APP_PROFILE:"simulation",PGDATABASE:"ticket_booking_simulation",DATABASE_URL:"postgres://localhost/ticket_booking"})).toThrow("must agree");
  });
  test("simulation requires an explicit portfolio demo opt-in in production",()=>{
    expect(()=>resolveConfig({NODE_ENV:"production",APP_PROFILE:"simulation",PGDATABASE:"ticket_booking_simulation"})).toThrow("forbidden");
    expect(()=>resolveConfig({NODE_ENV:"production",APP_PROFILE:"development",PORTFOLIO_DEMO_MODE:"true",MOCK_PAYMENT_SIMULATION_ENABLED:"true",PGDATABASE:"ticket_booking"})).toThrow("forbidden");
    expect(resolveConfig({NODE_ENV:"production",APP_PROFILE:"simulation",PORTFOLIO_DEMO_MODE:"true",MOCK_PAYMENT_SIMULATION_ENABLED:"true",PGDATABASE:"ticket_booking_simulation"}))
      .toMatchObject({profile:"simulation",simulation:true,portfolioDemo:true,database:"ticket_booking_simulation"});
  });
  test("ordinary app does not mount simulation controls",async()=>{
    const ordinary=createApp();
    expect((await request(ordinary).get("/simulation/capabilities")).status).toBe(404);
  });

  test("API errors remain JSON with legacy error plus additive correlation",async()=>{
    const ordinary=createApp();
    const malformed=await request(ordinary).post("/events").set("Content-Type","application/json").send('{');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error).toBeTruthy();
    expect(malformed.body.request_id).toBe(malformed.headers['x-request-id']);
    const missing=await request(ordinary).post("/seats/1/hold");
    expect(missing.status).toBe(400);
    const overflow=await request(ordinary).get("/payments/2147483648");
    expect(overflow.status).toBe(400);
  });
});
