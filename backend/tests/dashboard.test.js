const request=require('supertest');
const pool=require('../src/db');
const {createApp}=require('../src/server');
const {cleanup}=require('./support/simulationCleanup');
process.env.SIMULATION_CONTROL_TOKEN='dashboard-test-control';
process.env.SIMULATION_OPERATOR_PASSWORD='dashboard-test-password-long';
process.env.MOCK_PAYMENT_SIMULATION_ENABLED='true';process.env.MOCK_PAYMENT_SIMULATION_TOKEN='dashboard-test-provider';process.env.MOCK_PAYMENT_WEBHOOK_SECRET='dashboard-test-signing';
const origin='http://127.0.0.1:5173';
describe('Dashboard session and read API integration',()=>{
  let app,agent,csrf;const runs=[],scenarios=[];
  beforeEach(async()=>{app=createApp({simulation:true});agent=request.agent(app);csrf='';});
  afterEach(async()=>{await app.locals.simulationEngine.shutdown();await app.locals.eventStream.shutdown();await cleanup(runs.splice(0),scenarios.splice(0));});
  async function login(){const result=await agent.post('/api/simulation/session').set('Origin',origin).send({password:process.env.SIMULATION_OPERATOR_PASSWORD});expect(result.status).toBe(200);csrf=result.body.csrfToken;return result;}
  const post=(path,body={})=>agent.post(`/api/simulation${path}`).set('Origin',origin).set('x-csrf-token',csrf).send(body);
  async function scenario(){const response=await post('/scenarios',{name:'Dashboard fixture',description:'Actual DB metadata',category:'Contention',config:{schemaVersion:2,fixture:{capacity:2,pricePaise:10000},users:{count:2,requestsPerUser:1},seatSelection:'distributed',payment:{outcome:'SUCCESS'},execution:{drainTimeoutMs:10}}});expect(response.status).toBe(201);scenarios.push(response.body.scenario.id);return response.body.scenario;}
  test('password authentication creates an HttpOnly cookie, never returns internal secrets',async()=>{const response=await login();expect(response.headers['set-cookie'][0]).toMatch(/HttpOnly/);expect(response.headers['set-cookie'][0]).toMatch(/SameSite=Strict/);expect(JSON.stringify(response.body)).not.toContain(process.env.SIMULATION_CONTROL_TOKEN);expect((await agent.get('/api/simulation/capabilities')).status).toBe(200);expect((await agent.get('/api/simulation/session')).body.authenticated).toBe(true);});
  test('rejects wrong origins and missing CSRF on cookie mutations',async()=>{expect((await agent.post('/api/simulation/session').set('Origin','https://attacker.example').send({password:process.env.SIMULATION_OPERATOR_PASSWORD})).status).toBe(403);await login();expect((await agent.post('/api/simulation/scenarios').send({})).status).toBe(403);expect((await agent.post('/api/simulation/scenarios').set('Origin',origin).set('x-csrf-token','wrong').send({})).status).toBe(403);});
  test('enforces login rate limit and refuses bad passwords',async()=>{for(let i=0;i<10;i++)expect((await agent.post('/api/simulation/session').set('Origin',origin).send({password:'wrong'})).status).toBe(401);expect((await agent.post('/api/simulation/session').set('Origin',origin).send({password:'wrong'})).status).toBe(429);});
  test('lists real scenarios/runs and dashboard counts without exposing capability hashes',async()=>{await login();const before=(await agent.get('/api/simulation/overview')).body;const s=await scenario();const run=(await post('/runs',{scenario_id:s.id})).body.run;runs.push(run.id);
    const listing=await agent.get('/api/simulation/scenarios?limit=1');expect(listing.body.items[0]).toMatchObject({description:'Actual DB metadata',category:'Contention'});
    const history=await agent.get('/api/simulation/runs?limit=1');expect(history.body.items[0].id).toBe(run.id);expect(history.body.items[0].scenario_name).toBe(s.name);expect(JSON.stringify(history.body)).not.toContain('token_hash');
    expect((await agent.get('/api/simulation/overview')).body.totals.total).toBe(before.totals.total+1);expect((await agent.get('/api/simulation/runs?limit=999')).status).toBe(400);
  });
  test('keeps browser-created run capability server-side and starts real HTTP execution',async()=>{await login();const s=await scenario(),created=await post('/runs',{scenario_id:s.id});const run=created.body.run;runs.push(run.id);expect(created.body.run_token).toBeUndefined();
    // Keep an actual listener alive while the engine calls back into the app.
    const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
    try{const session=await agent.get('/api/simulation/session');const cookie=session.req.getHeader('cookie');const response=await fetch(`http://127.0.0.1:${server.address().port}/api/simulation/runs/${run.id}/start`,{method:'POST',headers:{cookie,Origin:origin,'x-csrf-token':csrf}});expect(response.status).toBe(202);await app.locals.simulationEngine.wait(run.id);
      const seats=(await agent.get(`/api/simulation/runs/${run.id}/entities/seats`)).body;expect(seats.items.filter(x=>x.status==='BOOKED')).toHaveLength(2);
      const p=(await agent.get(`/api/simulation/runs/${run.id}/progress`)).body.progress;expect(p.payments.successful).toBe(2);
      const users=(await agent.get(`/api/simulation/runs/${run.id}/users`)).body.items;expect(users[0].request_count).toBe(7);
      const traces=(await agent.get(`/api/simulation/runs/${run.id}/requests?user_id=${users[0].id}`)).body.items;expect(traces.every(t=>t.user_id===users[0].id)).toBe(true);
    }finally{server.closeIdleConnections();await new Promise(resolve=>server.close(resolve));}
  });
  test('a different operator session cannot borrow an internal run capability',async()=>{await login();const s=await scenario(),run=(await post('/runs',{scenario_id:s.id})).body.run;runs.push(run.id);await login();expect((await post(`/runs/${run.id}/start`)).status).toBe(409);});
  test('logout invalidates session and active-session authorization',async()=>{const logged=await login();const token=logged.headers['set-cookie'][0].split(';')[0].split('=')[1];expect(app.locals.operatorSessions.isActive(token)).toBe(true);expect((await agent.delete('/api/simulation/session').set('Origin',origin).set('x-csrf-token',csrf)).status).toBe(200);expect(app.locals.operatorSessions.isActive(token)).toBe(false);expect((await agent.get('/api/simulation/overview')).status).toBe(401);});
  test('metadata is validated and existing scenario records stay immutable',async()=>{await login();const s=await scenario();await expect(pool.query("UPDATE simulation_scenarios SET description='changed' WHERE id=$1",[s.id])).rejects.toMatchObject({code:'23514'});expect((await post('/scenarios',{name:'Bad',description:'x'.repeat(2001),config:s.config})).status).toBe(422);});
});
