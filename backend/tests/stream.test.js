const pool=require('../src/db');
const {createApp}=require('../src/server');
const record=require('../src/simulation/recorder');
const publication=require('../src/simulation/eventPublication');
const verification=require('../src/simulation/verificationService');
process.env.SIMULATION_CONTROL_TOKEN='stream-control';
process.env.MOCK_PAYMENT_SIMULATION_ENABLED='true';
process.env.MOCK_PAYMENT_SIMULATION_TOKEN='stream-provider';
process.env.MOCK_PAYMENT_WEBHOOK_SECRET='stream-webhook';
jest.setTimeout(30000);

describe('Durable HTTP SSE streams',()=>{
  let app,server,base;const runs=[],scenarios=[],connections=[];
  beforeEach(async()=>{
    app=createApp({simulation:true,streamOptions:{pollMs:15,heartbeatMs:60,maxClients:4,maxPerRun:2}});
    server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
    base=`http://127.0.0.1:${server.address().port}`;
  });
  async function call(method,path,body,headers={}) {
    const response=await fetch(base+path,{method,headers:{'content-type':'application/json',
      'x-simulation-control-token':process.env.SIMULATION_CONTROL_TOKEN,...headers},body:body===undefined?undefined:JSON.stringify(body)});
    return {status:response.status,body:await response.json()};
  }
  async function saved(overrides={}) {
    const scenario=(await call('POST','/simulation/scenarios',{name:'SSE integration',config:{schemaVersion:2,
      fixture:{capacity:1,pricePaise:10000},payment:{enabled:true,outcome:'SUCCESS'},users:{count:3,requestsPerUser:1},
      execution:{maxConcurrentRequests:2,requestTimeoutMs:3000,maxDurationMs:10000,drainTimeoutMs:20},...overrides}})).body.scenario;
    scenarios.push(scenario.id);const run=(await call('POST','/simulation/runs',{scenario_id:scenario.id})).body;
    runs.push(run.run.id);return run;
  }
  async function start(run) {
    expect((await call('POST',`/simulation/runs/${run.run.id}/start`,{}, {'x-simulation-run-token':run.run_token})).status).toBe(202);
  }
  async function waitFor(predicate) {
    const end=Date.now()+8000;
    while(Date.now()<end) {const found=predicate();if(found)return found;await new Promise(resolve=>setTimeout(resolve,10));}
    throw new Error('SSE observation timed out');
  }
  async function stream(runId,lastId,extra={}) {
    const controller=new AbortController();
    const response=await fetch(`${base}/simulation/runs/${runId}/stream`,{headers:{'x-simulation-control-token':process.env.SIMULATION_CONTROL_TOKEN,
      ...(lastId?{'last-event-id':lastId}:{}),...extra},signal:controller.signal});
    if(response.status!==200) return {status:response.status,body:await response.json()};
    const connection={status:200,response,controller,frames:[],closed:false};connections.push(connection);
    connection.task=(async()=>{
      const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='';
      try {while(true) {
        const {done,value}=await reader.read();if(done)break;
        buffer+=decoder.decode(value,{stream:true});let end;
        while((end=buffer.indexOf('\n\n'))>=0) {
          const raw=buffer.slice(0,end);buffer=buffer.slice(end+2);
          const fields={raw};for(const line of raw.split('\n')) {
            const colon=line.indexOf(':');if(colon>0) fields[line.slice(0,colon)]=line.slice(colon+1).trimStart();
          }
          if(fields.data) fields.data=JSON.parse(fields.data);
          connection.frames.push(fields);
        }
      }} catch {} finally {connection.closed=true;reader.releaseLock();}
    })();
    await waitFor(()=>connection.frames.find(f=>f.event==='RUN_SNAPSHOT'));
    return connection;
  }
  const events=c=>c.frames.filter(f=>f.id);
  afterEach(async()=>{
    for(const c of connections.splice(0)) {c.controller.abort();await c.task;}
    await app.locals.simulationEngine.shutdown();await app.locals.eventStream.shutdown();
    server.closeIdleConnections();await new Promise(resolve=>server.close(resolve));
    const client=await pool.connect();
    try {
      await client.query('BEGIN');await client.query('ALTER TABLE simulation_verifications DISABLE TRIGGER immutable_verification_report');
      for(const id of runs.splice(0)) {
        await client.query('DELETE FROM simulation_verifications WHERE run_id=$1',[id]);
        await client.query(`DELETE FROM payment_webhook_events WHERE payment_id IN (SELECT p.id FROM payments p JOIN bookings b ON b.id=p.booking_id
          JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1)`,[id]);
        await client.query('DELETE FROM mock_provider_events WHERE order_id IN (SELECT id FROM mock_provider_orders WHERE run_id=$1)',[id]);
        await client.query('DELETE FROM mock_provider_orders WHERE run_id=$1',[id]);
        await client.query(`DELETE FROM payments WHERE booking_id IN (SELECT b.id FROM bookings b JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1)`,[id]);
        await client.query('DELETE FROM bookings WHERE seat_id IN (SELECT s.id FROM seats s JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1)',[id]);
        await client.query('DELETE FROM events WHERE simulation_run_id=$1',[id]);
        await client.query('DELETE FROM domain_event_outbox WHERE run_id=$1',[id]);
        await client.query('DELETE FROM simulation_runs WHERE id=$1',[id]);
      }
      for(const id of scenarios.splice(0)) await client.query('DELETE FROM simulation_scenarios WHERE id=$1',[id]);
      await client.query('ALTER TABLE simulation_verifications ENABLE TRIGGER immutable_verification_report');await client.query('COMMIT');
    } catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  });

  test('initial snapshot and progress derive from persisted records, not counters',async()=>{
    const run=await saved();await pool.query('UPDATE simulation_runs SET total_users=999,dispatched_requests=999 WHERE id=$1',[run.run.id]);
    const client=await stream(run.run.id),snapshot=client.frames[0];
    expect(client.response.headers.get('content-type')).toContain('text/event-stream');
    expect(snapshot.id).toBeUndefined();expect(snapshot.data.status).toBe('CREATED');
    expect(snapshot.data.users.total).toBe(0);expect(snapshot.data.configured_users).toBe(3);expect(snapshot.data.requests.dispatched).toBe(0);
    const progress=(await call('GET',`/simulation/runs/${run.run.id}/progress`)).body.progress;
    expect(progress.users).toEqual(snapshot.data.users);expect(progress.bookings.total).toBe(0);
    expect(JSON.stringify(snapshot)).not.toMatch(/token_hash|run_token|signature|user_email/);
  });
  test('streams real execution events in stable publication order and completed-run replay',async()=>{
    const run=await saved(),client=await stream(run.run.id);await start(run);
    await app.locals.simulationEngine.wait(run.run.id);
    await waitFor(()=>events(client).some(e=>e.event==='RUN_COMPLETED'));
    for(const type of ['RUN_STARTED','USER_STARTED','REQUEST_DISPATCHED','REQUEST_COMPLETED','HOLD_CREATED','BOOKING_CREATED',
      'PAYMENT_INITIATED','PAYMENT_SUCCEEDED','USER_COMPLETED','USER_FAILED']) expect(events(client).some(e=>e.event===type)).toBe(true);
    const positions=events(client).map(e=>BigInt(e.id.split(':')[1]));
    expect(positions.every((p,i)=>i===0||p>positions[i-1])).toBe(true);
    expect(new Set(events(client).map(e=>e.id)).size).toBe(positions.length);
    const second=await stream(run.run.id);
    expect(second.frames[0].data.status).toBe('COMPLETED');expect(second.frames[0].data.bookings.confirmed).toBe(1);
    await waitFor(()=>events(second).some(e=>e.event==='RUN_COMPLETED'));
    expect(events(second).map(e=>e.id)).toEqual(events(client).map(e=>e.id));
  });
  test('reconnect replays missed events; duplicate IDs can be safely deduplicated',async()=>{
    const run=await saved();for(let i=0;i<3;i++) await record.emit(run.run.id,'USER_STARTED',{data:{ordinal:i}});
    const first=await stream(run.run.id);await waitFor(()=>events(first).length===3);
    const original=events(first).map(e=>e.id);first.controller.abort();await first.task;
    await record.emit(run.run.id,'USER_COMPLETED');
    const second=await stream(run.run.id,original[0]);await waitFor(()=>events(second).length===3);
    expect(events(second)[0].id).toBe(original[1]);expect(events(second)[1].id).toBe(original[2]);
    expect(new Set([...original,...events(second).map(e=>e.id)]).size).toBe(4);
  });
  test('late commit with lower outbox ID is not skipped',async()=>{
    const run=await saved(),transaction=await pool.connect();
    try {
      await transaction.query('BEGIN');await record.event(transaction,run.run.id,'USER_STARTED',{data:{ordinal:1}});
      await record.emit(run.run.id,'USER_STARTED',{data:{ordinal:2}});
      const client=await stream(run.run.id);await waitFor(()=>events(client).length===1);
      const first=events(client)[0];expect(first.data.payload.ordinal).toBe(2);
      await transaction.query('COMMIT');await waitFor(()=>events(client).length===2);
      const late=events(client)[1];expect(late.data.payload.ordinal).toBe(1);
      expect(BigInt(late.data.id)).toBeLessThan(BigInt(first.data.id));
      expect(BigInt(late.data.stream_position)).toBeGreaterThan(BigInt(first.data.stream_position));
    } finally {await transaction.query('ROLLBACK');transaction.release();}
  });
  test('rollback creates no streamed event and concurrent publishers do not duplicate positions',async()=>{
    const run=await saved(),transaction=await pool.connect();
    try {await transaction.query('BEGIN');await record.event(transaction,run.run.id,'USER_FAILED');await transaction.query('ROLLBACK');}
    finally{transaction.release();}
    await record.emit(run.run.id,'USER_STARTED');await Promise.all([publication.publish(run.run.id),publication.publish(run.run.id)]);
    const client=await stream(run.run.id);await waitFor(()=>events(client).length===1);
    expect(events(client)[0].event).toBe('USER_STARTED');
    await expect(pool.query('UPDATE domain_event_outbox SET stream_position=99 WHERE run_id=$1',[run.run.id])).rejects.toMatchObject({code:'23514'});
  });
  test('multiple clients receive the same events and enforce connection limits',async()=>{
    const run=await saved(),a=await stream(run.run.id),b=await stream(run.run.id);
    expect((await stream(run.run.id)).status).toBe(429);
    await record.emit(run.run.id,'USER_STARTED');await waitFor(()=>events(a).length&&events(b).length);
    expect(events(a)[0].id).toBe(events(b)[0].id);
  });
  test('cross-run cursors, unknown cursors and unauthenticated access are rejected',async()=>{
    const a=await saved(),b=await saved();await record.emit(a.run.id,'USER_STARTED');await record.emit(b.run.id,'USER_FAILED');
    const first=await stream(a.run.id);await waitFor(()=>events(first).length===1);
    const second=await stream(b.run.id);await waitFor(()=>events(second).length===1);
    expect(events(second).every(e=>e.data.run_id===b.run.id)).toBe(true);
    expect((await stream(b.run.id,events(first)[0].id)).status).toBe(400);
    expect((await stream(b.run.id,`${b.run.id}:999999`)).status).toBe(409);
    expect((await stream(a.run.id,undefined,{'x-simulation-control-token':'wrong'})).status).toBe(401);
  });
  test('heartbeats have no event ID and client disconnect releases the subscription',async()=>{
    const run=await saved(),client=await stream(run.run.id);
    await waitFor(()=>client.frames.some(f=>f.raw===': heartbeat'));
    expect(client.frames.find(f=>f.raw===': heartbeat').id).toBeUndefined();expect(events(client)).toHaveLength(0);
    client.controller.abort();await client.task;await waitFor(()=>app.locals.eventStream.clientCount()===0);
  });
  test('stopped engine run streams its persisted terminal event',async()=>{
    const run=await saved({arrivals:{mode:'staggered',intervalMs:2000},users:{count:3,requestsPerUser:1}});
    const client=await stream(run.run.id);await start(run);
    await waitFor(()=>events(client).some(e=>e.event==='USER_COMPLETED'));
    await call('POST',`/simulation/runs/${run.run.id}/stop`);await app.locals.simulationEngine.wait(run.run.id);
    await waitFor(()=>events(client).some(e=>e.event==='RUN_STOPPED'));
    const other=await stream(run.run.id);expect(other.frames[0].data.status).toBe('STOPPED');
    expect(other.frames[0].data.users.interrupted).toBe(2);
  });
  test('verification completion and findings are persisted atomically and streamed',async()=>{
    const run=await saved();await call('POST',`/simulation/runs/${run.run.id}/stop`);
    const client=await stream(run.run.id),report=await verification.verify(run.run.id);
    await waitFor(()=>events(client).some(e=>e.event==='VERIFICATION_FINDING'));
    const complete=events(client).find(e=>e.event==='VERIFICATION_COMPLETED');
    expect(complete.data.payload.verification_id).toBe(report.id);
    expect(events(client).find(e=>e.event==='VERIFICATION_FINDING').data.payload.status).toBe('WARNING');
    const transaction=await pool.connect();
    try {
      await transaction.query('BEGIN');
      await transaction.query(`INSERT INTO simulation_verifications(id,run_id,verifier_version,snapshot_at,summary,checks,evidence)
        VALUES($1,$2,1,clock_timestamp(),'{}','[]','{}')`,[require('node:crypto').randomUUID(),run.run.id]);
      await transaction.query('ROLLBACK');
    }finally{transaction.release();}
    await publication.publish(run.run.id);
    expect((await pool.query("SELECT count(*)::int AS n FROM domain_event_outbox WHERE run_id=$1 AND event_type='VERIFICATION_COMPLETED'",[run.run.id])).rows[0].n).toBe(1);
  });
  test('shutdown closes clients and rejects new connections',async()=>{
    const run=await saved(),client=await stream(run.run.id);
    await app.locals.eventStream.shutdown();await waitFor(()=>client.closed);
    expect(app.locals.eventStream.clientCount()).toBe(0);
    expect((await stream(run.run.id)).status).toBe(503);
  });
  test('publication IDs survive an application stream-service restart',async()=>{
    const run=await saved();await record.emit(run.run.id,'USER_STARTED');
    const first=await stream(run.run.id);await waitFor(()=>events(first).length===1);const id=events(first)[0].id;
    await app.locals.eventStream.shutdown();await waitFor(()=>first.closed);
    app.locals.eventStream=require('../src/simulation/eventStream').createEventStream({pollMs:15,heartbeatMs:60});
    await record.emit(run.run.id,'USER_COMPLETED');
    const second=await stream(run.run.id,id);await waitFor(()=>events(second).length===1);
    expect(events(second)[0].event).toBe('USER_COMPLETED');expect(events(second)[0].id).not.toBe(id);
  });
  test('bounded publication batches replay a backlog without gaps',async()=>{
    const run=await saved();
    await pool.query(`INSERT INTO domain_event_outbox(run_id,entity_type,entity_id,operation,source,event_type,payload)
      SELECT $1::uuid,'simulation_run',($1::uuid)::text,'OBSERVED','engine','USER_STARTED',jsonb_build_object('ordinal',n)
      FROM generate_series(1,450) n`,[run.run.id]);
    const client=await stream(run.run.id);await waitFor(()=>events(client).length===450);
    expect(events(client).map(e=>Number(e.data.stream_position))).toEqual(Array.from({length:450},(_,i)=>i+1));
    expect(events(client).map(e=>e.data.payload.ordinal)).toEqual(Array.from({length:450},(_,i)=>i+1));
  });
});
