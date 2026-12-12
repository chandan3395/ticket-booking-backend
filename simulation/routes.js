const express = require("express");
const pool = require("../db");
const service = require("./runService");
const { verifySimulationToken } = require("../services/mockPaymentProvider");
const { recoverPayment } = require("../services/paymentRecoveryService");
const router = express.Router();

router.use(async (req,res,next) => {
  service.assertEnabled();
  res.set('Cache-Control','no-store');
  if(!req.get('x-simulation-control-token')) return req.app.locals.operatorSessions.authenticate(req,res,next);
  if (!process.env.SIMULATION_CONTROL_TOKEN) return res.status(503).json({error:"Simulation control token is not configured"});
  if (!verifySimulationToken(req.get("x-simulation-control-token"),process.env.SIMULATION_CONTROL_TOKEN)) {
    return res.status(401).json({error:"Invalid simulation control token"});
  }
  next();
});
router.param("id", (req,res,next,id) => service.uuid(id) ? next() : res.status(400).json({error:"Invalid UUID"}));
router.get("/capabilities", (req,res) => res.json({ schemaVersion:2, engine:true, verification:true, sse:true, frontend:true,
  runPreparation:true, durableProvider:true, explicitPaymentRecovery:true, paymentExperiments:true }));
router.post("/scenarios", async (req,res) => res.status(201).json({scenario:await service.createScenario(req.body || {})}));
router.get("/scenarios/:id", async (req,res) => {
  const result = await pool.query("SELECT * FROM simulation_scenarios WHERE id=$1", [req.params.id]);
  return result.rowCount ? res.json({scenario:result.rows[0]}) : res.status(404).json({error:"Scenario not found"});
});
router.post("/runs", async (req,res) => {
  if (!service.uuid(req.body?.scenario_id)) return res.status(400).json({error:"Invalid scenario UUID"});
  const result = await service.createRun(req.body.scenario_id);
  if(result&&req.operator) {
    if(req.operator.runs.size>=100) req.operator.runs.delete(req.operator.runs.keys().next().value);
    req.operator.runs.set(result.run.id,result.run_token);delete result.run_token;
  }
  return result ? res.status(201).json(result) : res.status(404).json({error:"Scenario not found"});
});
router.get("/runs/:id", async (req,res) => {
  const run = await service.getRun(req.params.id);
  return run ? res.json({run}) : res.status(404).json({error:"Run not found"});
});
for (const [action, handler] of [["prepare",service.prepareRun],["stop",service.stopRun]]) {
  router.post(`/runs/:id/${action}`, async (req,res) => {
    const run = await (action === "stop" ? req.app.locals.simulationEngine.stop(req.params.id) : handler(req.params.id));
    return run ? res.status(run.status === "STOPPING" ? 202 : 200).json({run}) : res.status(404).json({error:"Run not found"});
  });
}
router.post("/runs/:id/payments/:paymentId/recover", async (req,res) => {
  const paymentId = Number(req.params.paymentId);
  if (!Number.isInteger(paymentId) || paymentId < 1 || paymentId > 2147483647) return res.status(400).json({error:"Invalid payment ID"});
  const result = await recoverPayment(paymentId,{runId:req.params.id});
  return res.status(result.outcome === "not_found" ? 404 : result.outcome === "run_closed" ? 409 : 200).json(result);
});
router.post("/runs/:id/recovery",async(req,res)=>{
  const run=await require("./lifecycle").reopenForRecovery(req.params.id);
  return run ? res.json({run}) : res.status(404).json({error:"Run not found"});
});
router.post("/runs/:id/start",async(req,res)=>{
  const baseUrl=`http://127.0.0.1:${req.socket.localPort}`;
  const token=req.operator?req.operator.runs.get(req.params.id):req.get('x-simulation-run-token');
  if(req.operator&&!token)return res.status(409).json({error:'This session cannot start that run. Create a new run from the saved scenario.'});
  const run=await req.app.locals.simulationEngine.start(req.params.id,token,baseUrl);
  return run ? res.status(202).json({run}) : res.status(404).json({error:"Run not found"});
});
for(const [path,table] of [["users","simulation_users"],["requests","simulation_request_attempts"],["events","domain_event_outbox"]]) {
  router.get(`/runs/:id/${path}`,async(req,res)=>{
    if(!await service.getRun(req.params.id)) return res.status(404).json({error:"Run not found"});
    const limit=Number(req.query.limit || 100);
    if(!Number.isInteger(limit)||limit<1||limit>500) return res.status(400).json({error:"Invalid limit"});
    const cursor=Number(req.query.after || 0);
    if(!Number.isSafeInteger(cursor)||cursor<0) return res.status(400).json({error:"Invalid cursor"});
    const key=path==="users"?"ordinal":"id";
    const after=path==="users"?cursor-1:cursor;
    if(req.query.user_id&&!service.uuid(req.query.user_id))return res.status(400).json({error:'Invalid user UUID'});
    let result;
    if(path==='users') result=await pool.query(`SELECT u.*,
      (SELECT count(*)::int FROM simulation_request_attempts q WHERE q.user_id=u.id) AS request_count,
      (SELECT count(*)::int FROM simulation_request_attempts q WHERE q.user_id=u.id AND q.retry_count>0) AS retry_count,
      (SELECT method||' '||endpoint||' · '||status FROM simulation_request_attempts q WHERE q.user_id=u.id ORDER BY sequence DESC LIMIT 1) AS current_activity
      FROM simulation_users u WHERE run_id=$1 AND ordinal>$2 ORDER BY ordinal LIMIT $3`,[req.params.id,after,limit+1]);
    else if(path==='requests') result=await pool.query(`SELECT * FROM simulation_request_attempts WHERE run_id=$1 AND id>$2 AND ($4::uuid IS NULL OR user_id=$4) ORDER BY id LIMIT $3`,[req.params.id,after,limit+1,req.query.user_id||null]);
    else result=await pool.query(`SELECT * FROM ${table} WHERE run_id=$1 AND ${key}>$2 ORDER BY ${key} LIMIT $3`,[req.params.id,after,limit+1]);
    const more=result.rows.length>limit,items=result.rows.slice(0,limit);
    const next=more?Number(items[items.length-1][key])+(path==="users"?1:0):null;
    return res.json({items,nextCursor:next});
  });
}
const verification=require('./verificationService');
const reports=require('./reportService');
const render=require('./reportRender');
router.post('/comparisons',async(req,res)=>res.json({comparison:await reports.compare(req.body?.selections)}));
router.post('/reports',async(req,res)=>res.status(201).json({report:await reports.create(req.body?.selections)}));
router.post('/runs/:id/reports',async(req,res)=>res.status(201).json({report:await reports.create([{run_id:req.params.id,verification_id:req.body?.verification_id}])}));
router.get('/runs/:id/reports',async(req,res)=>{
  if(!await service.getRun(req.params.id))return res.status(404).json({error:'Run not found'});
  res.json({items:(await pool.query('SELECT id,created_at FROM simulation_reports WHERE $1::uuid=ANY(run_ids) ORDER BY created_at DESC,id DESC LIMIT 50',[req.params.id])).rows});
});
router.get('/reports/:reportId',async(req,res)=>res.json({report:await reports.get(req.params.reportId)}));
router.get('/reports/:reportId/download',async(req,res)=>{
  const format=req.query.format||'json';if(!['json','html','pdf'].includes(format))return res.status(400).json({error:'Unsupported report format'});
  const report=await reports.get(req.params.reportId);
  res.set('X-Content-Type-Options','nosniff');
  res.set('Content-Disposition',`attachment; filename="seatlab-${report.id}.${format}"`);
  if(format==='json')return res.type('application/json').send(JSON.stringify(report.document,null,2));
  if(format==='html'){res.set('Content-Security-Policy',"sandbox; default-src 'none'; style-src 'unsafe-inline'");return res.type('html').send(render.html(report.document));}
  return res.type('application/pdf').send(await render.pdf(report.document));
});
const dashboard=require('./dashboardQueries');
router.get('/overview',async(req,res)=>res.json(await dashboard.overview()));
router.get('/scenarios',async(req,res)=>res.json(await dashboard.scenarios(req.query)));
router.get('/runs',async(req,res)=>res.json(await dashboard.runs(req.query)));
router.get('/runs/:id/entities/:kind',async(req,res)=>{
  if(!await service.getRun(req.params.id))return res.status(404).json({error:'Run not found'});
  res.json(await dashboard.entities(req.params.id,req.params.kind,req.query));
});
router.get('/runs/:id/progress',async(req,res)=>{
  const progress=await require('./runProgress').getProgress(req.params.id);
  return progress?res.json({progress}):res.status(404).json({error:'Run not found'});
});
router.get('/runs/:id/stream',async(req,res)=>req.app.locals.eventStream.connect(req,res));
router.post('/runs/:id/verifications',async(req,res)=>{
  const report=await verification.verify(req.params.id);
  return report?res.status(201).json({report}):res.status(404).json({error:'Run not found'});
});
router.get('/runs/:id/verifications',async(req,res)=>{
  if(!await service.getRun(req.params.id)) return res.status(404).json({error:'Run not found'});
  return res.json({items:await verification.list(req.params.id,{limit:Number(req.query.limit||100),offset:Number(req.query.offset||0)})});
});
router.get('/runs/:id/verifications/:verificationId',async(req,res)=>{
  const report=await verification.get(req.params.id,req.params.verificationId);
  return report?res.json({report}):res.status(404).json({error:'Verification not found'});
});
router.get('/runs/:id/verifications/:verificationId/checks',async(req,res)=>{
  if(req.query.status&&!['PASS','FAIL','WARNING'].includes(req.query.status)) return res.status(400).json({error:'Invalid check status'});
  const report=await verification.get(req.params.id,req.params.verificationId);
  return report?res.json({items:report.checks.filter(c=>(!req.query.status||c.status===req.query.status)&&(!req.query.check_id||c.check_id===req.query.check_id))}):res.status(404).json({error:'Verification not found'});
});
module.exports = router;
