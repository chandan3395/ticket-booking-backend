const pool=require('../db');
const record=require('./recorder');
const {delay}=require('./scheduling');
async function config(runId) {
  if(!runId||(process.env.NODE_ENV==='production'&&!pool.runtime.portfolioDemo)||!['test','simulation'].includes(pool.runtime.profile))return null;
  const {rows:[run]}=await pool.query('SELECT config_snapshot,status FROM simulation_runs WHERE id=$1',[runId]);
  if(!run||!['PREPARING','RUNNING','STOPPING'].includes(run.status))return null;
  const saved=run.config_snapshot.payment.experiments;
  return saved?require('./paymentExperiments').validate(saved):null;
}
async function beforeOrder(runId) {
  const e=await config(runId);if(!e)return null;
  if(e.providerDelayMs) {
    await record.emit(runId,'PROVIDER_DELAY_INJECTED',{data:{delay_ms:e.providerDelayMs}});
    await delay(e.providerDelayMs);
  }
  if(e.providerMode==='timeout') {
    await record.emit(runId,'PROVIDER_TIMEOUT_INJECTED',{data:{timeout_ms:e.providerTimeoutMs}});
    await delay(e.providerTimeoutMs);
    throw new Error('Simulated provider timeout; acceptance unknown');
  }
  return e;
}
async function accepted(runId,order,e) {
  if(e?.providerMode==='accepted_response_lost') {
    await record.emit(runId,'PROVIDER_RESPONSE_LOST',{data:{order_id:order.id}});
    throw new Error('Simulated accepted order response lost; explicit recovery required');
  }
}
// Fault headers are capabilities, never public unauthenticated webhook switches.
async function webhook(req,res) {
  if(req.get('x-simulation-delivery-attempt')===undefined)return null;
  const {uuid,hash}=require('./runService');
  const id=req.get('x-simulation-run-id'),token=req.get('x-simulation-run-token');
  if(!uuid(id)||typeof token!=='string'||token.length!==64) {res.status(403).json({error:'Run capability required for delivery experiments'});return false;}
  const {rows:[run]}=await pool.query('SELECT id FROM simulation_runs WHERE id=$1 AND token_hash=$2',[id,hash(token)]);
  const e=run&&await config(id);
  const attempt=Number(req.get('x-simulation-delivery-attempt'));
  if(!e||!Number.isInteger(attempt)||attempt<0||attempt>e.deliveryRetries) {res.status(403).json({error:'Invalid delivery experiment'});return false;}
  const orderId=req.body?.payment?.order_id;
  const order=await pool.query('SELECT id FROM mock_provider_orders WHERE id=$1 AND run_id=$2',[orderId,id]);
  if(!order.rowCount){res.status(404).json({error:'Order not found in this run'});return false;}
  if(attempt<e.temporaryFailures) {
    await record.emit(id,'WEBHOOK_FAILURE_INJECTED',{data:{event_id:req.body.id,attempt}});
    res.status(503).json({error:'Injected temporary delivery failure'});return false;
  }
  return {runId:id,delayMs:attempt===0?e.acknowledgementDelayMs:0};
}
module.exports={beforeOrder,accepted,webhook};
