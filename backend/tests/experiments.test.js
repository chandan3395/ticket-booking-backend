const pool=require('../src/db');
const {createApp}=require('../src/server');
const {cleanup}=require('./support/simulationCleanup');
const verification=require('../src/simulation/verificationService');
process.env.SIMULATION_CONTROL_TOKEN='experiment-control';
process.env.MOCK_PAYMENT_SIMULATION_ENABLED='true';
process.env.MOCK_PAYMENT_SIMULATION_TOKEN='experiment-provider';
process.env.MOCK_PAYMENT_WEBHOOK_SECRET='experiment-signature';
jest.setTimeout(30000);
describe('Advanced experiments over HTTP and PostgreSQL',()=>{
  let app,server,base;const runs=[],scenarios=[];
  beforeAll(async()=>{app=createApp({simulation:true});server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));base=`http://127.0.0.1:${server.address().port}`;});
  afterEach(async()=>{await app.locals.simulationEngine.shutdown();await cleanup(runs.splice(0),scenarios.splice(0));});
  afterAll(async()=>{await app.locals.eventStream.shutdown();server.closeIdleConnections();await new Promise(r=>server.close(r));});
  async function call(path,body,headers={}){const r=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json','x-simulation-control-token':process.env.SIMULATION_CONTROL_TOKEN,...headers},body:JSON.stringify(body)});return {status:r.status,body:await r.json()};}
  async function run(experiments,overrides={},stopOnSchedule=false){
    const config={schemaVersion:2,fixture:{capacity:1,pricePaise:100},users:{count:1,requestsPerUser:1},payment:{enabled:true,outcome:'SUCCESS',experiments},seatSelection:'distributed',seed:'seed-a',execution:{maxConcurrentRequests:1,requestTimeoutMs:2000,maxDurationMs:10000,drainTimeoutMs:10},...overrides};
    const saved=await call('/simulation/scenarios',{name:'Experiment',config});expect(saved.status).toBe(201);scenarios.push(saved.body.scenario.id);
    const created=await call('/simulation/runs',{scenario_id:saved.body.scenario.id});expect(created.status).toBe(201);const id=created.body.run.id;runs.push(id);
    expect((await call(`/simulation/runs/${id}/start`,{}, {'x-simulation-run-token':created.body.run_token})).status).toBe(202);
    if(stopOnSchedule) {
      const until=Date.now()+3000;
      while(Date.now()<until) {
        if((await pool.query("SELECT id FROM domain_event_outbox WHERE run_id=$1 AND event_type='PAYMENT_OUTCOME_SCHEDULED'",[id])).rowCount)break;
        await new Promise(r=>setTimeout(r,10));
      }
      await call(`/simulation/runs/${id}/stop`,{});
    }
    await app.locals.simulationEngine.wait(id);
    const report=await verification.verify(id);
    expect(report.checks.filter(c=>c.status==='FAIL')).toEqual([]);
    return {id,token:created.body.run_token,report,summary:report.summary};
  }
  test('delayed outcome and provider response, duplicate delivery preserve one capture',async()=>{
    const {id,summary}=await run({providerDelayMs:40,outcomeDelayMs:40,webhookDelayMs:40,duplicateDeliveries:2});
    expect(summary.confirmed_bookings).toBe(1);expect(summary.experiments.duplicate_acknowledgements).toBe(2);
    const {rows}=await pool.query("SELECT * FROM domain_event_outbox WHERE run_id=$1 AND event_type IN ('PROVIDER_DELAY_INJECTED','PAYMENT_OUTCOME_SCHEDULED')",[id]);expect(rows).toHaveLength(2);
    const {rows:traces}=await pool.query("SELECT * FROM simulation_request_attempts WHERE run_id=$1 AND endpoint LIKE '%/payments'",[id]);expect(+new Date(traces[0].completed_at)-+new Date(traces[0].dispatched_at)).toBeGreaterThanOrEqual(35);
  });
  test.each(['failure_then_success','success_then_failure'])('out-of-order %s preserves capture',async eventOrder=>{
    const {summary}=await run({eventOrder});expect(summary.successful_payments).toBe(1);expect(summary.failed_payments).toBe(0);expect(summary.experiments.scheduled_outcomes).toBe(2);
  });
  test('temporary delivery failure retries actual 503 responses',async()=>{
    const {summary}=await run({temporaryFailures:2,deliveryRetries:2,deliveryIntervalMs:10});expect(summary.confirmed_bookings).toBe(1);expect(summary.experiments.delivery_failures).toBe(2);expect(summary.experiments.delivery_retries).toBe(2);
  });
  test('exhausted delivery retries retain unresolved payment',async()=>{
    const {summary}=await run({temporaryFailures:3,deliveryRetries:1,deliveryIntervalMs:10});expect(summary.confirmed_bookings).toBe(0);expect(summary.pending_or_unresolved_payments).toBe(1);
  });
  test('invalid signature is rejected and never confirms',async()=>{
    const {summary}=await run({invalidSignature:true});expect(summary.confirmed_bookings).toBe(0);expect(summary.failed_http_requests).toBe(1);expect(summary.experiments.delivery_retries).toBe(0);
  });
  test('acknowledgement timeout retries a committed event idempotently without asserting user success',async()=>{
    const {summary}=await run({acknowledgementDelayMs:150,deliveryTimeoutMs:50,deliveryRetries:1,deliveryIntervalMs:10});
    expect(summary.confirmed_bookings).toBe(1);expect(summary.experiments.duplicate_acknowledgements).toBe(1);expect(summary.business.confirmed_journeys).toBe(0);expect(summary.execution.status).toBe('INTERRUPTED');
  });
  test('provider timeout does not invent acceptance; explicit recovery stays unknown',async()=>{
    const {summary}=await run({providerMode:'timeout',providerTimeoutMs:25,recoverAmbiguous:true});expect(summary.confirmed_bookings).toBe(0);expect(summary.pending_or_unresolved_payments).toBe(1);expect(summary.experiments.provider_timeouts).toBe(1);expect(summary.experiments.recovery_observations).toBe(1);
  });
  test.each([false,true])('accepted response lost with explicit recovery=%s',async recoverAmbiguous=>{
    const {summary}=await run({providerMode:'accepted_response_lost',recoverAmbiguous});expect(summary.confirmed_bookings).toBe(recoverAmbiguous?1:0);expect(summary.experiments.lost_provider_responses).toBe(1);
  });
  test('hold expires naturally during payment and next journey retries the seat',async()=>{
    const {summary}=await run({holdTtlMs:250,bookingAction:'expire'},{users:{count:1,requestsPerUser:2}});
    expect(summary.refund_required_payments).toBe(2);expect(summary.expired_bookings).toBe(2);expect(summary.confirmed_bookings).toBe(0);
  });
  test('provider delay crosses hold lifetime and late success requires refund',async()=>{
    const {summary}=await run({holdTtlMs:150,providerDelayMs:250});expect(summary.expired_bookings).toBe(1);expect(summary.refund_required_payments).toBe(1);
  });
  test('cancellation during payment retains capture obligation',async()=>{
    const {summary}=await run({bookingAction:'cancel',cancelAfterMs:20});expect(summary.cancelled_bookings).toBe(1);expect(summary.refund_required_payments).toBe(1);
  });
  test('superseded capture cannot corrupt selected payment',async()=>{
    const {summary}=await run({competingAttempts:true});expect(summary.successful_payments).toBe(1);expect(summary.refund_required_payments).toBe(1);expect(summary.confirmed_bookings).toBe(1);
  });
  test('seeded probability reproduces decisions on real distinct-seat runs',async()=>{
    const outcomes=[];
    for(const seed of ['repeat','repeat','different']) {
      const {id}=await run({successProbability:0.5},{seed,fixture:{capacity:12,pricePaise:100},users:{count:12,requestsPerUser:1}});
      outcomes.push((await pool.query("SELECT final_result FROM simulation_users WHERE run_id=$1 ORDER BY ordinal",[id])).rows.map(r=>r.final_result));
    }
    expect(outcomes[0]).toEqual(outcomes[1]);expect(outcomes[0]).not.toEqual(outcomes[2]);expect(outcomes[0]).toContain('CONFIRMED');expect(outcomes[0]).toContain('PAYMENT_FAILED');
  });
  test('bounds and unknown settings fail closed',async()=>{
    for(const experiments of [{deliveryRetries:6},{successProbability:1.1},{holdTtlMs:0},{processKill:true},{constructor:'invalid'}]){
      const r=await call('/simulation/scenarios',{name:'Invalid',config:{schemaVersion:2,fixture:{capacity:1,pricePaise:1},payment:{outcome:'SUCCESS',experiments}}});expect(r.status).toBe(422);
    }
  });
  test('stop cancels delayed delivery while preserving pending provider evidence',async()=>{
    const {summary}=await run({outcomeDelayMs:2000},{},true);
    expect(summary.confirmed_bookings).toBe(0);expect(summary.experiments.scheduled_outcomes).toBe(1);expect(summary.execution.status).toBe('INTERRUPTED');
  });
  test('concurrent lost-response recovery does not exhaust transaction connections',async()=>{
    const {summary}=await run({providerMode:'accepted_response_lost',recoverAmbiguous:true},{fixture:{capacity:20,pricePaise:100},users:{count:20,requestsPerUser:1},execution:{maxConcurrentRequests:20,requestTimeoutMs:5000,maxDurationMs:10000,drainTimeoutMs:10}});
    expect(summary.confirmed_bookings).toBe(20);expect(summary.experiments.recovery_observations).toBe(20);
  });
  test('delivery fault switches require a run capability and cannot target another run',async()=>{
    const a=await run({});const b=await run({});
    const r=await call('/payments/webhooks/mock',{id:'not-real',payment:{order_id:'not-real'}},{'x-simulation-run-id':b.id,'x-simulation-run-token':a.token,'x-simulation-delivery-attempt':'0'});expect(r.status).toBe(403);
    const created=await call('/simulation/runs',{scenario_id:scenarios[0]});expect(created.status).toBe(201);const own=created.body;runs.push(own.run.id);
    expect((await call(`/simulation/runs/${own.run.id}/prepare`,{})).status).toBe(200);
    const order=(await pool.query('SELECT id FROM mock_provider_orders WHERE run_id=$1',[a.id])).rows[0];
    const cross=await call('/payments/webhooks/mock',{id:'foreign',payment:{order_id:order.id}},{'x-simulation-run-id':own.run.id,'x-simulation-run-token':own.run_token,'x-simulation-delivery-attempt':'0'});expect(cross.status).toBe(404);
  });
});
