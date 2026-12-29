const fs=require('node:fs');
const path=require('node:path');
const pool=require('../src/db');
const {createApp}=require('../src/server');
const verification=require('../src/simulation/verificationService');
const {cleanup}=require('./support/simulationCleanup');
process.env.SIMULATION_CONTROL_TOKEN='reports-control-secret';process.env.MOCK_PAYMENT_SIMULATION_ENABLED='true';process.env.MOCK_PAYMENT_SIMULATION_TOKEN='reports-provider-secret';process.env.MOCK_PAYMENT_WEBHOOK_SECRET='reports-signing-secret';
jest.setTimeout(30000);
describe('Persistent comparison and exports',()=>{
  let app,server,base,a,b,c,stored;const runs=[],scenarios=[];
  async function call(method,url,body,authenticated=true,headers={}){const res=await fetch(base+url,{method,headers:{'content-type':'application/json',...(authenticated?{'x-simulation-control-token':process.env.SIMULATION_CONTROL_TOKEN}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});return {status:res.status,body:await res.json()};}
  async function fixture(capacity=1,verify=true,count=2){
    const s=await call('POST','/simulation/scenarios',{name:'Report <script>alert(1)</script>',config:{schemaVersion:2,fixture:{capacity,pricePaise:100},users:{count,requestsPerUser:1},seatSelection:'distributed',seed:process.env.SIMULATION_CONTROL_TOKEN,payment:{outcome:'SUCCESS',enabled:true}}});expect(s.status).toBe(201);scenarios.push(s.body.scenario.id);
    const r=await call('POST','/simulation/runs',{scenario_id:s.body.scenario.id});runs.push(r.body.run.id);
    expect((await call('POST',`/simulation/runs/${r.body.run.id}/start`,{},true,{'x-simulation-run-token':r.body.run_token})).status).toBe(202);
    await app.locals.simulationEngine.wait(r.body.run.id);const report=verify?await verification.verify(r.body.run.id):null;return {run_id:r.body.run.id,...(report?{verification_id:report.id}:{})};
  }
  beforeAll(async()=>{
    app=createApp({simulation:true});server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));base=`http://127.0.0.1:${server.address().port}`;
    a=await fixture();b=await fixture();c=await fixture(2,false);
  });
  afterAll(async()=>{await app.locals.simulationEngine.shutdown();await app.locals.eventStream.shutdown();server.closeIdleConnections();await new Promise(r=>server.close(r));await cleanup(runs,scenarios);});
  test('compatible comparison uses persisted snapshots, latency samples and peak concurrency',async()=>{
    const r=await call('POST','/simulation/comparisons',{selections:[a,b]});expect(r.status).toBe(200);expect(r.body.comparison.configuration_differences).toEqual([]);expect(r.body.comparison.runs[0].metrics.confirmed.value).toBe(1);expect(r.body.comparison.runs[0].metrics.p99.value).toBeNull();expect(r.body.comparison.runs[0].metrics.p99.reason).toContain('100');expect(r.body.comparison.runs[0].metrics.peak.value).toBeGreaterThan(0);
  });
  test('different configurations and missing verification are explicit',async()=>{
    const r=await call('POST','/simulation/comparisons',{selections:[a,c]});expect(r.body.comparison.configuration_differences.some(d=>d.key==='fixture.capacity')).toBe(true);expect(r.body.comparison.runs[1].metrics.verdict.value).toBeNull();expect(r.body.comparison.warnings.join(' ')).toContain('cannot be attributed');
  });
  test('rates use distinct denominators and P99 is available with 100 valid samples',async()=>{
    const large=await fixture(14,true,14);
    const r=await call('POST','/simulation/comparisons',{selections:[a,large]});expect(r.status).toBe(200);
    expect(r.body.comparison.runs[0].metrics.allocation.value).toBe(100);expect(r.body.comparison.runs[0].metrics.booking_success.value).toBe(50);
    expect(r.body.comparison.runs[1].metrics.p99.samples).toBeGreaterThanOrEqual(100);expect(typeof r.body.comparison.runs[1].metrics.p99.value).toBe('number');
  });
  test('generates durable JSON, pins historical verification and refuses mutation',async()=>{
    const created=await call('POST','/simulation/reports',{selections:[a,b]});expect(created.status).toBe(201);stored=created.body.report;
    const before=structuredClone(stored.document);await verification.verify(a.run_id);
    const again=await call('GET',`/simulation/reports/${stored.id}`);expect(again.body.report.document).toEqual(before);
    const download=await fetch(`${base}/simulation/reports/${stored.id}/download?format=json`,{headers:{'x-simulation-control-token':process.env.SIMULATION_CONTROL_TOKEN}});expect(download.status).toBe(200);expect(await download.json()).toEqual(stored.document);
    await expect(pool.query("UPDATE simulation_reports SET document='{}' WHERE id=$1",[stored.id])).rejects.toHaveProperty('code','23514');
  });
  test('HTML escapes input and exports no configured secrets or sensitive fields',async()=>{
    const r=await fetch(`${base}/simulation/reports/${stored.id}/download?format=html`,{headers:{'x-simulation-control-token':process.env.SIMULATION_CONTROL_TOKEN}});const html=await r.text();expect(r.status).toBe(200);expect(html).not.toContain('<script>');expect(html).toContain('&lt;script&gt;');expect(r.headers.get('content-security-policy')).toContain('sandbox');
    const json=JSON.stringify(stored.document);for(const secret of [process.env.SIMULATION_CONTROL_TOKEN,process.env.MOCK_PAYMENT_WEBHOOK_SECRET,'user_email','token_hash','raw_body']){expect(json).not.toContain(secret);expect(html).not.toContain(secret);}
  });
  test('PDF and individual report are generated for actual persisted runs',async()=>{
    const one=await call('POST',`/simulation/runs/${a.run_id}/reports`,{verification_id:a.verification_id});expect(one.status).toBe(201);
    for(const [name,id] of [['comparison',stored.id],['individual',one.body.report.id]]){
      const r=await fetch(`${base}/simulation/reports/${id}/download?format=pdf`,{headers:{'x-simulation-control-token':process.env.SIMULATION_CONTROL_TOKEN}});expect(r.status).toBe(200);expect(r.headers.get('content-type')).toContain('application/pdf');const bytes=Buffer.from(await r.arrayBuffer());expect(bytes.subarray(0,5).toString()).toBe('%PDF-');expect(bytes.length).toBeGreaterThan(1000);
      fs.mkdirSync(path.join(__dirname,'../../output/pdf'),{recursive:true});fs.writeFileSync(path.join(__dirname,`../../output/pdf/${name}-report.pdf`),bytes);
    }
    const list=await call('GET',`/simulation/runs/${a.run_id}/reports`);expect(list.body.items.length).toBeGreaterThanOrEqual(2);
  });
  test('auth, environment and cross-run verification ownership are enforced',async()=>{
    expect((await call('POST','/simulation/comparisons',{selections:[a,b]},false)).status).toBe(401);
    expect((await call('GET',`/simulation/reports/${stored.id}`,undefined,false)).status).toBe(401);
    expect((await call('POST','/simulation/reports',{selections:[{run_id:a.run_id,verification_id:b.verification_id}]})).status).toBe(404);
    const env=process.env.NODE_ENV;process.env.NODE_ENV='production';try{expect((await call('GET',`/simulation/reports/${stored.id}`)).status).toBe(404);}finally{process.env.NODE_ENV=env;}
  });
  test('bounded selection validation and history filtering',async()=>{
    for(const selections of [[a],[a,a],Array(6).fill(a),[{run_id:'invalid'},b]])expect((await call('POST','/simulation/comparisons',{selections})).status).toBe(400);
    const r=await call('GET','/simulation/runs?status=COMPLETED&sort=oldest&search=Report');expect(r.status).toBe(200);expect(r.body.items.every(x=>x.status==='COMPLETED')).toBe(true);
    expect((await call('GET','/simulation/runs?sort=arbitrary')).status).toBe(400);
  });
});
