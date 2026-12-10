const express = require("express");
const pool = require("../db");
const service = require("./runService");
const { verifySimulationToken } = require("../services/mockPaymentProvider");
const { recoverPayment } = require("../services/paymentRecoveryService");
const router = express.Router();

router.use(async (req,res,next) => {
  service.assertEnabled();
  if (!process.env.SIMULATION_CONTROL_TOKEN) return res.status(503).json({error:"Simulation control token is not configured"});
  if (!verifySimulationToken(req.get("x-simulation-control-token"),process.env.SIMULATION_CONTROL_TOKEN)) {
    return res.status(401).json({error:"Invalid simulation control token"});
  }
  next();
});
router.param("id", (req,res,next,id) => service.uuid(id) ? next() : res.status(400).json({error:"Invalid UUID"}));
router.get("/capabilities", (req,res) => res.json({ schemaVersion:2, engine:true, verification:true, sse:true, frontend:false,
  runPreparation:true, durableProvider:true, explicitPaymentRecovery:true }));
router.post("/scenarios", async (req,res) => res.status(201).json({scenario:await service.createScenario(req.body || {})}));
router.get("/scenarios/:id", async (req,res) => {
  const result = await pool.query("SELECT * FROM simulation_scenarios WHERE id=$1", [req.params.id]);
  return result.rowCount ? res.json({scenario:result.rows[0]}) : res.status(404).json({error:"Scenario not found"});
});
router.post("/runs", async (req,res) => {
  if (!service.uuid(req.body?.scenario_id)) return res.status(400).json({error:"Invalid scenario UUID"});
  const result = await service.createRun(req.body.scenario_id);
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
  const run=await req.app.locals.simulationEngine.start(req.params.id,req.get("x-simulation-run-token"),baseUrl);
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
    const result=await pool.query(`SELECT * FROM ${table} WHERE run_id=$1 AND ${key}>$2 ORDER BY ${key} LIMIT $3`,[req.params.id,after,limit+1]);
    const more=result.rows.length>limit,items=result.rows.slice(0,limit);
    const next=more?Number(items[items.length-1][key])+(path==="users"?1:0):null;
    return res.json({items,nextCursor:next});
  });
}
const verification=require('./verificationService');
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
