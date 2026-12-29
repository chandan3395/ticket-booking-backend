const pool=require('../src/db');
const {createApp}=require('../src/server');
const verification=require('../src/simulation/verificationService');
const {readSnapshot}=require('../src/simulation/verificationSnapshot');
process.env.SIMULATION_CONTROL_TOKEN='verification-control';
process.env.MOCK_PAYMENT_SIMULATION_ENABLED='true';
process.env.MOCK_PAYMENT_SIMULATION_TOKEN='verification-provider';
process.env.MOCK_PAYMENT_WEBHOOK_SECRET='verification-webhook';
jest.setTimeout(30000);

describe('Persisted-state correctness verification',()=>{
  let app,server,base;
  const runs=[],scenarios=[];
  beforeAll(async()=>{
    app=createApp({simulation:true});server=app.listen(0,'127.0.0.1');
    await new Promise(resolve=>server.once('listening',resolve));base=`http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async()=>{await app.locals.simulationEngine.shutdown();server.closeIdleConnections();await new Promise(resolve=>server.close(resolve));});
  async function call(method,path,body,headers={}) {
    const response=await fetch(base+path,{method,headers:{'content-type':'application/json',
      'x-simulation-control-token':process.env.SIMULATION_CONTROL_TOKEN,...headers},body:body===undefined?undefined:JSON.stringify(body)});
    return {status:response.status,body:await response.json()};
  }
  async function fixture(settings={}) {
    const scenario=await call('POST','/simulation/scenarios',{name:'Verification integration',config:{schemaVersion:2,
      fixture:{capacity:1,pricePaise:10000},payment:{enabled:true,outcome:'SUCCESS'},users:{count:2,requestsPerUser:1},
      execution:{maxConcurrentRequests:2,requestTimeoutMs:3000,maxDurationMs:10000,drainTimeoutMs:10},...settings}});
    expect(scenario.status).toBe(201);scenarios.push(scenario.body.scenario.id);
    const created=await call('POST','/simulation/runs',{scenario_id:scenario.body.scenario.id});
    const run=created.body; runs.push(run.run.id);
    expect((await call('POST',`/simulation/runs/${run.run.id}/start`,{}, {'x-simulation-run-token':run.run_token})).status).toBe(202);
    await app.locals.simulationEngine.wait(run.run.id);
    return {id:run.run.id,token:run.run_token,snapshot:await readSnapshot(run.run.id)};
  }
  // Only controlled test corruption bypasses the terminal-run mutation guard. Restore transactionally.
  async function corrupt(table,sql,args=[]) {
    const allowed=['seats','bookings','payments'];expect(allowed).toContain(table);
    const client=await pool.connect();
    try {
      await client.query('BEGIN');await client.query(`ALTER TABLE ${table} DISABLE TRIGGER application_run_guard`);
      await client.query(sql,args);await client.query(`ALTER TABLE ${table} ENABLE TRIGGER application_run_guard`);
      await client.query('COMMIT');
    } catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  }
  afterEach(async()=>{
    await app.locals.simulationEngine.shutdown();
    const client=await pool.connect();
    try {
      await client.query('BEGIN');
      // Reports intentionally reject deletion in the app. Test-owned cleanup is explicit DDL.
      await client.query('ALTER TABLE simulation_verifications DISABLE TRIGGER immutable_verification_report');
      for(const id of runs.splice(0)) {
        await client.query('DELETE FROM simulation_verifications WHERE run_id=$1',[id]);
        await client.query(`DELETE FROM payment_webhook_events WHERE payment_id IN (SELECT p.id FROM payments p
          JOIN bookings b ON b.id=p.booking_id JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1)
          OR provider_event_id IN (SELECT pe.id FROM mock_provider_events pe JOIN mock_provider_orders o ON o.id=pe.order_id WHERE o.run_id=$1)`,[id]);
        await client.query('DELETE FROM mock_provider_events WHERE order_id IN (SELECT id FROM mock_provider_orders WHERE run_id=$1)',[id]);
        await client.query('DELETE FROM mock_provider_orders WHERE run_id=$1',[id]);
        await client.query(`DELETE FROM payments WHERE booking_id IN (SELECT b.id FROM bookings b JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1)`,[id]);
        await client.query('DELETE FROM bookings WHERE seat_id IN (SELECT s.id FROM seats s JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1)',[id]);
        await client.query('DELETE FROM events WHERE simulation_run_id=$1',[id]);
        await client.query('DELETE FROM domain_event_outbox WHERE run_id=$1',[id]);
        await client.query('DELETE FROM simulation_runs WHERE id=$1',[id]);
      }
      for(const id of scenarios.splice(0)) await client.query('DELETE FROM simulation_scenarios WHERE id=$1',[id]);
      await client.query('ALTER TABLE simulation_verifications ENABLE TRIGGER immutable_verification_report');
      await client.query('COMMIT');
    } catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  });
  const check=(report,id)=>report.checks.find(c=>c.check_id===id);

  test('correct competing run passes; report uses actual rows and measured durations',async()=>{
    const run=await fixture();
    // Counters are not the source of verification truth.
    await pool.query('UPDATE simulation_runs SET total_users=900,completed_requests=800 WHERE id=$1',[run.id]);
    const response=await call('POST',`/simulation/runs/${run.id}/verifications`);
    expect(response.status).toBe(201);
    const report=response.body.report;
    expect(report.summary.correctness.status).toBe('PASS');
    expect(report.summary.total_virtual_users).toBe(2);expect(report.summary.completed_users).toBe(1);
    expect(report.summary.failed_users).toBe(1);expect(report.summary.confirmed_bookings).toBe(1);
    expect(report.summary.total_http_requests).toBe(run.snapshot.requests.length);
    expect(report.summary.failed_http_requests).toBe(1);expect(report.summary.retry_count).toBe(0);
    expect(report.summary.response_time_ms.samples).toBe(run.snapshot.requests.length);
    expect(report.summary.response_time_ms.p95).toBeGreaterThanOrEqual(0);
    expect(report.summary.response_time_ms.p99).toBeNull();
    expect(report.verifier_version).toBe(3);
    expect(report.summary.execution.success).toBe(true);expect(report.summary.overall_outcome).toBe('VERIFIED');
    expect(report.checks.every(c=>c.check_id&&c.name&&c.explanation&&c.verified_at&&Array.isArray(c.evidence))).toBe(true);
    const detail=await call('GET',`/simulation/runs/${run.id}/verifications/${report.id}`);
    expect(detail.body.report.evidence.bookings).toHaveLength(1);
    const serialized=JSON.stringify(detail.body);
    // Rule descriptions can discuss signatures; signed bytes and credentials must never leak.
    for(const secret of ['user_email','token_hash','"signature":','raw_body','idempotency_key',run.token,process.env.MOCK_PAYMENT_WEBHOOK_SECRET]) expect(serialized).not.toContain(secret);
  });
  test.each([
    ['AVAILABLE','seat.available','booking.association'],
    ['HELD','seat.held','booking.association']
  ])('detects %s seat with a confirmed booking',async(status,rule,association)=>{
    const run=await fixture();
    await corrupt('seats',"UPDATE seats SET status=$2::text,hold_expires_at=CASE WHEN $2::text='HELD' THEN clock_timestamp()+interval '1 minute' ELSE NULL END WHERE id=$1",[run.snapshot.seats[0].id,status]);
    const report=await verification.verify(run.id);
    expect(check(report,rule).status).toBe('FAIL');expect(check(report,association).status).toBe('FAIL');
  });
  test('detects booked seat without confirmation and retained cancelled reservation',async()=>{
    const run=await fixture();await corrupt('bookings',"UPDATE bookings SET status='CANCELLED' WHERE id=$1",[run.snapshot.bookings[0].id]);
    const report=await verification.verify(run.id);
    for(const id of ['seat.booked','booking.closed_reservation','booking.transitions','simulation.outcomes']) expect(check(report,id).status).toBe('FAIL');
  });
  test('database prevents a second confirmed booking without weakening its constraint',async()=>{
    const run=await fixture();
    await expect(corrupt('bookings',`INSERT INTO bookings(seat_id,user_email,status,hold_expires_at)
      VALUES($1,'test@example.test','CONFIRMED',clock_timestamp()+interval '1 minute')`,[run.snapshot.seats[0].id])).rejects.toMatchObject({code:'23505'});
    expect(check(await verification.verify(run.id),'seat.unique_confirmation').status).toBe('PASS');
  });
  test('detects payment amount mismatch',async()=>{
    const run=await fixture();await corrupt('payments','UPDATE payments SET amount_paise=amount_paise+1 WHERE id=$1',[run.snapshot.payments[0].id]);
    expect(check(await verification.verify(run.id),'payment.amount').status).toBe('FAIL');
  });
  test('detects confirmed booking backed only by failed payment',async()=>{
    const run=await fixture();await corrupt('payments',"UPDATE payments SET status='FAILED' WHERE id=$1",[run.snapshot.payments[0].id]);
    const report=await verification.verify(run.id);
    for(const id of ['payment.confirmation','payment.captures','payment.selected','simulation.outcomes']) expect(check(report,id).status).toBe('FAIL');
  });
  test('detects missing successful payment record',async()=>{
    const run=await fixture();await pool.query('DELETE FROM payments WHERE id=$1',[run.snapshot.payments[0].id]);
    const report=await verification.verify(run.id);
    expect(check(report,'payment.confirmation').status).toBe('FAIL');
    expect(check(report,'simulation.outcomes').status).toBe('FAIL');
  });
  test('detects corrupted aggregate and missing successful booking reference',async()=>{
    const run=await fixture();const loser=run.snapshot.users.find(u=>u.final_result==='CONFLICT');
    await pool.query("UPDATE simulation_users SET final_result='CONFIRMED',booking_id=2147483647 WHERE id=$1",[loser.id]);
    const report=await verification.verify(run.id);
    expect(check(report,'simulation.outcomes').status).toBe('FAIL');expect(check(report,'simulation.correlation').status).toBe('FAIL');
  });
  test('detects interrupted HTTP operation incorrectly reported as successful',async()=>{
    const run=await fixture();const winner=run.snapshot.users.find(u=>u.final_result==='CONFIRMED');
    await pool.query("UPDATE simulation_request_attempts SET status='INTERRUPTED',completed_at=NULL,http_status=NULL,failure_reason='process_interrupted' WHERE user_id=$1 AND sequence=1",[winner.id]);
    const report=await verification.verify(run.id);
    expect(check(report,'simulation.interrupted_success').status).toBe('FAIL');
    expect(report.summary.unresolved_http_requests).toBe(1);
  });
  test('cross-run references are detected without returning foreign records',async()=>{
    const first=await fixture(),second=await fixture();
    await pool.query('UPDATE simulation_users SET booking_id=$2 WHERE id=$1',[first.snapshot.users[0].id,second.snapshot.bookings[0].id]);
    const report=await verification.verify(first.id),other=await verification.verify(second.id);
    expect(check(report,'simulation.correlation').status).toBe('FAIL');expect(other.summary.correctness.status).toBe('PASS');
    expect(await verification.get(second.id,report.id)).toBeNull();
    const details=await verification.get(first.id,report.id);
    expect(details.evidence.bookings.map(b=>b.id)).not.toContain(second.snapshot.bookings[0].id);
    expect((await call('GET',`/simulation/runs/${second.id}/verifications/${report.id}`)).status).toBe(404);
  });
  test('reverification is append-only and does not mutate application or recording data',async()=>{
    const run=await fixture(),before=await readSnapshot(run.id);
    const a=await verification.verify(run.id),b=await verification.verify(run.id),after=await readSnapshot(run.id);
    delete before.snapshot_at;delete after.snapshot_at;
    // Verification notifications are report metadata committed alongside each report.
    before.history=before.history.filter(e=>e.source!=='verification');
    after.history=after.history.filter(e=>e.source!=='verification');
    expect(after).toEqual(before);
    expect(a.id).not.toBe(b.id);expect(await verification.list(run.id)).toHaveLength(2);
    expect((await verification.get(run.id,a.id)).summary).toEqual(a.summary);
    await expect(pool.query("UPDATE simulation_verifications SET verifier_version=2 WHERE id=$1",[a.id])).rejects.toMatchObject({code:'23514'});
    await expect(pool.query('DELETE FROM simulation_verifications WHERE id=$1',[a.id])).rejects.toMatchObject({code:'23514'});
  });
  test('failed-check investigation and historical evidence survive subsequent corruption',async()=>{
    const run=await fixture();const old=await verification.verify(run.id);
    await corrupt('payments','UPDATE payments SET amount_paise=1 WHERE id=$1',[run.snapshot.payments[0].id]);
    const newer=await verification.verify(run.id);
    const filtered=await call('GET',`/simulation/runs/${run.id}/verifications/${newer.id}/checks?status=FAIL&check_id=payment.amount`);
    expect(filtered.body.items).toHaveLength(1);expect(filtered.body.items[0].evidence[0].payment_id).toBe(run.snapshot.payments[0].id);
    expect((await verification.get(run.id,old.id)).evidence.payments[0].amount_paise).toBe(10000);
    expect((await call('GET',`/simulation/runs/${run.id}/verifications?limit=1`)).body.items).toHaveLength(1);
  });
  test('failure payment run is correct but business unsuccessful',async()=>{
    const run=await fixture({payment:{enabled:true,outcome:'FAILURE'},releasePendingHolds:true});
    const report=await verification.verify(run.id);
    expect(report.summary.correctness.status).toBe('PASS');expect(report.summary.confirmed_bookings).toBe(0);
    expect(report.summary.failed_payments).toBeGreaterThan(0);expect(report.summary.failed_bookings).toBeGreaterThan(0);
    expect(report.summary.execution.success).toBe(true);
  });
  test('interrupted pending holds are warnings, not invented successes',async()=>{
    const run=await fixture({payment:{enabled:false,outcome:'SUCCESS'}});
    const report=await verification.verify(run.id);
    expect(report.summary.execution.status).toBe('INTERRUPTED');expect(report.summary.confirmed_bookings).toBe(0);
    expect(report.summary.pending_bookings).toBe(1);
  });
  test('missing history produces warning; duplicate committed confirmation is detected',async()=>{
    const run=await fixture(),booking=run.snapshot.bookings[0];
    await pool.query("DELETE FROM domain_event_outbox WHERE run_id=$1 AND entity_type='bookings' AND operation='INSERT'",[run.id]);
    expect(check(await verification.verify(run.id),'booking.history').status).toBe('WARNING');
    await pool.query(`INSERT INTO domain_event_outbox(run_id,entity_type,entity_id,operation,old_status,new_status)
      VALUES($1,'bookings',$2,'UPDATE','PENDING','CONFIRMED')`,[run.id,String(booking.id)]);
    expect(check(await verification.verify(run.id),'payment.duplicate_effects').status).toBe('FAIL');
  });
  test('active runs cannot be verified and control APIs require authentication',async()=>{
    const scenario=await call('POST','/simulation/scenarios',{name:'Not started',config:{schemaVersion:1,fixture:{capacity:1,pricePaise:10000},payment:{outcome:'SUCCESS'}}});
    scenarios.push(scenario.body.scenario.id);
    const run=await call('POST','/simulation/runs',{scenario_id:scenario.body.scenario.id});runs.push(run.body.run.id);
    expect((await call('POST',`/simulation/runs/${run.body.run.id}/verifications`)).status).toBe(409);
    expect((await call('GET',`/simulation/runs/${run.body.run.id}/verifications`,undefined,{'x-simulation-control-token':'wrong'})).status).toBe(401);
  });

  test('oversized persisted evidence is refused without saving a partial verification',async()=>{
    const run=await fixture();
    await pool.query(`INSERT INTO domain_event_outbox(run_id,entity_type,entity_id,operation,source,event_type,payload)
      VALUES($1::uuid,'simulation_run',($1::uuid)::text,'OBSERVED','engine','AUDIT_SIZE_FIXTURE',jsonb_build_object('test',repeat('x',20000001)))`,[run.id]);
    await expect(verification.verify(run.id)).rejects.toMatchObject({status:413});
    expect(await verification.list(run.id)).toHaveLength(0);
  });

  async function manual() {
    const scenario=await call('POST','/simulation/scenarios',{name:'Payment verification',config:{schemaVersion:1,
      fixture:{capacity:1,pricePaise:10000},payment:{outcome:'SUCCESS'}}});scenarios.push(scenario.body.scenario.id);
    const created=(await call('POST','/simulation/runs',{scenario_id:scenario.body.scenario.id})).body;
    const id=created.run.id;runs.push(id);
    await call('POST',`/simulation/runs/${id}/prepare`);
    const headers={'x-simulation-run-id':id,'x-simulation-run-token':created.run_token,
      'x-mock-simulation-token':process.env.MOCK_PAYMENT_SIMULATION_TOKEN};
    const scoped=(method,path,body,extra={})=>call(method,path,body,{...headers,...extra});
    const event=await scoped('POST','/events',{name:'Manual verification',venue:'Test',starts_at:'2027-01-01T00:00:00Z',capacity:1,price_paise:10000});
    const seat=(await scoped('GET',`/events/${event.body.event.id}/seats`)).body.seats[0];
    const booking=(await scoped('POST',`/seats/${seat.id}/hold`,{user_email:'verification@example.test'})).body.booking;
    const pay=async key=>(await scoped('POST',`/payments/bookings/${booking.id}/payments`,{}, {'idempotency-key':`${id}:${key}`})).body.payment;
    return {id,scoped,booking,seat,pay};
  }
  test('superseded capture requires refund and does not corrupt selected successful attempt',async()=>{
    const run=await manual();const a=await run.pay('a');
    await run.scoped('POST',`/payments/${a.id}/simulate`,{outcome:'FAILURE'});
    const b=await run.pay('b');
    expect((await run.scoped('POST',`/payments/${a.id}/simulate`,{outcome:'SUCCESS'})).status).toBe(200);
    await run.scoped('POST',`/payments/${b.id}/simulate`,{outcome:'SUCCESS'});
    const duplicate=await run.scoped('POST',`/payments/${b.id}/simulate`,{outcome:'SUCCESS'});
    expect(duplicate.body.outcome).toBe('duplicate_event');
    await call('POST',`/simulation/runs/${run.id}/stop`);
    const report=await verification.verify(run.id);
    for(const id of ['payment.selected','payment.captures','payment.confirmation','payment.event_correlation','payment.duplicate_effects']) expect(check(report,id).status).toBe('PASS');
    expect(report.summary.refund_required_payments).toBe(1);expect(report.summary.confirmed_bookings).toBe(1);
    // Corrupt a non-selected capture disposition; no working payment code is changed.
    await pool.query("UPDATE payment_captures SET disposition='APPLIED' WHERE payment_id=$1",[a.id]);
    expect(check(await verification.verify(run.id),'payment.captures').status).toBe('FAIL');
  });
  test.each(['cancellation','expiration'])('late success after %s is a refund obligation, not confirmation',async(mode)=>{
    const run=await manual(),payment=await run.pay('late');
    if(mode==='cancellation') await run.scoped('POST',`/bookings/${run.booking.id}/cancel`);
    else {
      const deadline=new Date(Date.now()-1000);
      await pool.query('UPDATE bookings SET hold_expires_at=$2 WHERE id=$1',[run.booking.id,deadline]);
      await pool.query('UPDATE seats SET hold_expires_at=$2 WHERE id=$1',[run.seat.id,deadline]);
      await require('../src/services/holdExpirationService').expireHold(run.seat.id);
    }
    await run.scoped('POST',`/payments/${payment.id}/simulate`,{outcome:'SUCCESS'});
    await call('POST',`/simulation/runs/${run.id}/stop`);
    const report=await verification.verify(run.id);
    expect(check(report,'payment.captures').status).toBe('PASS');
    expect(report.summary.confirmed_bookings).toBe(0);expect(report.summary.refund_required_payments).toBe(1);
    expect(report.summary.correctness.status).toBe('WARNING');
  });
  test('cancelled historical booking may share a seat subsequently confirmed by another booking',async()=>{
    const run=await manual();await run.scoped('POST',`/bookings/${run.booking.id}/cancel`);
    const booking=(await run.scoped('POST',`/seats/${run.seat.id}/hold`,{user_email:'second@example.test'})).body.booking;
    const payment=(await run.scoped('POST',`/payments/bookings/${booking.id}/payments`,{}, {'idempotency-key':`${run.id}:second`})).body.payment;
    await run.scoped('POST',`/payments/${payment.id}/simulate`,{outcome:'SUCCESS'});
    await call('POST',`/simulation/runs/${run.id}/stop`);
    const report=await verification.verify(run.id);
    expect(check(report,'booking.closed_reservation').status).toBe('PASS');
    expect(report.summary.cancelled_bookings).toBe(1);expect(report.summary.confirmed_bookings).toBe(1);
  });
});
