const crypto=require('node:crypto');
const pool=require('../db');
const {assertEnabled,uuid}=require('./runService');
const verification=require('./verificationService');
const {readSnapshot}=require('./verificationSnapshot');
const error=(message,status=400)=>Object.assign(new Error(message),{status});
const definitions=[
 ['requests','Execution','Total HTTP requests','requests'],['successful_requests','Execution','Successful HTTP requests','requests'],['failed_requests','Execution','Failed HTTP requests','requests'],
 ['mean','Latency','Average response time','ms'],['p50','Latency','Median response time','ms'],['p95','Latency','P95 response time','ms'],['p99','Latency','P99 response time','ms'],['max','Latency','Maximum response time','ms'],
 ['duration','Execution','Execution duration','ms'],['peak','Execution','Peak observed HTTP concurrency','requests'],['retries','Execution','Dispatched retries','requests'],['timeouts','Execution','Request timeouts','requests'],
 ['confirmed','Booking','Confirmed bookings','bookings'],['failed_bookings','Booking','Failed bookings','bookings'],['expired','Booking','Expired bookings','bookings'],['cancelled','Booking','Cancelled bookings','bookings'],['allocation','Booking','Seat allocation success rate','%'],['booking_success','Booking','Booking success per observed journey','%'],['contention','Booking','Seat contention responses','requests'],
 ['paid','Payment','Successful payments','payments'],['payment_failed','Payment','Failed payments','payments'],['pending','Payment','Pending / initiating payments','payments'],['delayed','Payment','Payments scheduled with delayed outcomes','payments'],['duplicates','Payment','Duplicate webhook acknowledgements','responses'],['late','Payment','Captures after cancellation / expiry','captures'],['refund','Payment','Refund-required outcomes','payments'],['delivery_failed','Payment','Webhook delivery failures','requests'],
 ['checks','Correctness','Total checks','checks'],['pass','Correctness','Passed checks','checks'],['fail','Correctness','Failed checks','checks'],['warning','Correctness','Warnings','checks'],['verdict','Correctness','Verification status','status']
].map(([key,group,label,unit])=>({key,group,label,unit}));
const finite=v=>typeof v==='number'&&Number.isFinite(v)?v:null;
function sanitize(value) {
  const secrets=['PGPASSWORD','DATABASE_URL','SIMULATION_CONTROL_TOKEN','SIMULATION_OPERATOR_PASSWORD','MOCK_PAYMENT_SIMULATION_TOKEN','MOCK_PAYMENT_WEBHOOK_SECRET'].map(k=>process.env[k]).filter(v=>v&&v.length>=4);
  function clean(v){if(v instanceof Date)return v.toISOString();if(typeof v==='string'){for(const secret of secrets)v=v.split(secret).join('[redacted]');return v.replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g,'[redacted email]').slice(0,4000);}
    if(Array.isArray(v))return v.map(clean);if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).filter(([k,x])=>!/(password|token|secret|signature|raw_body|user_email|idempotency_key)/i.test(k)||(k==='invalidSignature'&&typeof x==='boolean')).map(([k,x])=>[k,clean(x)]));return v;}
  return clean(value);
}
function buildRun(run,report,s) {
  const summary=report?.summary||verification.summarize(s,[]),requests=s.requests||[],history=s.history||[];
  const count=(rows,p)=>rows.filter(p).length;
  const valid=requests.filter(r=>r.status==='COMPLETED'&&r.http_status!==null&&!r.failure_reason&&r.completed_at&&r.dispatched_at)
    .map(r=>+new Date(r.completed_at)-+new Date(r.dispatched_at)).filter(v=>v>=0).sort((a,b)=>a-b);
  const percentile=p=>valid.length?valid[Math.max(0,Math.ceil(valid.length*p)-1)]:null;
  const statuses=(s.payments||[]),bookings=s.bookings||[],seats=s.seats||[];
  const observedJourneys=new Set(requests.filter(r=>r.user_id&&r.dispatched_at&&r.endpoint.endsWith('/hold')).map(r=>`${r.user_id}:${r.journey}`)).size;
  const failures={transport:count(requests,r=>!!r.failure_reason),http_4xx:count(requests,r=>r.http_status>=400&&r.http_status<500),http_5xx:count(requests,r=>r.http_status>=500),provider_failed:count(statuses,p=>p.status==='FAILED')};
  const values={requests:summary.total_http_requests,successful_requests:summary.successful_http_requests,failed_requests:summary.failed_http_requests,
    mean:valid.length?valid.reduce((a,b)=>a+b,0)/valid.length:null,p50:percentile(.5),p95:percentile(.95),p99:valid.length>=100?percentile(.99):null,max:valid.at(-1)??null,
    duration:s.run.engine_started_at&&s.run.engine_finished_at?+new Date(s.run.engine_finished_at)-+new Date(s.run.engine_started_at):null,
    peak:finite(s.run.peak_concurrency),retries:summary.retry_count,timeouts:count(requests,r=>r.failure_reason==='timeout_unknown'),
    confirmed:summary.confirmed_bookings,failed_bookings:summary.failed_bookings,expired:summary.expired_bookings,cancelled:summary.cancelled_bookings,
    allocation:seats.length?new Set(bookings.filter(b=>b.status==='CONFIRMED').map(b=>b.seat_id)).size/seats.length*100:null,
    booking_success:observedJourneys?summary.confirmed_bookings/observedJourneys*100:null,
    contention:count(requests,r=>r.endpoint.endsWith('/hold')&&r.http_status===409),paid:summary.successful_payments,payment_failed:summary.failed_payments,
    pending:count(statuses,p=>['INITIATING','PENDING'].includes(p.status)),
    delayed:summary.experiments?new Set(history.filter(e=>e.event_type==='PAYMENT_OUTCOME_SCHEDULED'&&e.payload?.delay_ms>0).map(e=>e.payload.payment_id)).size:null,
    duplicates:count(requests,r=>r.response_summary?.outcome==='duplicate_event'),
    refund:summary.refund_required_payments,delivery_failed:count(requests,r=>r.endpoint==='/payments/webhooks/mock'&&(r.http_status>=400||!!r.failure_reason)),
    checks:report?report.checks.length:null,pass:report?count(report.checks,c=>c.status==='PASS'):null,fail:report?count(report.checks,c=>c.status==='FAIL'):null,warning:report?count(report.checks,c=>c.status==='WARNING'):null,verdict:report?.summary.correctness.status??null};
  const captures=s.captures||[];
  const bookingMap=new Map(bookings.map(b=>[b.id,b])),paymentBookings=new Map(statuses.map(p=>[p.id,p.booking_id])),cancellations=new Map();
  for(const e of history)if(e.entity_type==='bookings'&&e.new_status==='CANCELLED')cancellations.set(String(e.entity_id),+new Date(e.occurred_at));
  values.late=captures.filter(c=>{const b=bookingMap.get(paymentBookings.get(c.payment_id)),time=+new Date(c.created_at);return c.disposition==='REFUND_REQUIRED'&&b&&
    ((b.hold_expires_at&&+new Date(b.hold_expires_at)<=time)||(cancellations.has(String(b.id))&&cancellations.get(String(b.id))<=time));}).length;
  if(captures.some(c=>c.disposition==='REFUND_REQUIRED'&&(!c.event_id||!c.created_at)))values.late=null;
  const metrics=Object.fromEntries(definitions.map(d=>[d.key,{value:values[d.key]??null,unit:d.unit,
    reason:values[d.key]==null?(d.key==='p99'?'Requires at least 100 valid response samples':d.key==='delayed'?'Historical report lacks experiment instrumentation':'Not recorded in the selected snapshot'):null,
    ...(d.group==='Latency'?{samples:valid.length}:d.key==='booking_success'?{samples:observedJourneys}:{})}]));
  const important=history.filter(e=>e.source==='application'||!/^(REQUEST_|USER_)/.test(e.event_type||''));
  return sanitize({run_id:run.id,scenario_id:run.scenario_id,scenario_name:run.scenario_name,status:s.run.status,
    created_at:run.created_at,snapshot_at:report?.snapshot_at||s.snapshot_at,verification_id:report?.id||null,verifier_version:report?.verifier_version||null,
    configuration:s.run.execution_config||s.run.config_snapshot,metrics,failure_categories:failures,
    checks:(report?.checks||[]).map(c=>({check_id:c.check_id,name:c.name,status:c.status,explanation:c.explanation,relevant_ids:c.relevant_ids,evidence:c.evidence.slice(0,10),evidence_total:c.evidence.length,verified_at:c.verified_at})),
    timeline:important.slice(-100).map(e=>({id:e.id,type:e.event_type||e.operation,entity_type:e.entity_type,entity_id:e.entity_id,old_status:e.old_status,new_status:e.new_status,occurred_at:e.occurred_at})),timeline_total:important.length,
    limitations:['Latency uses complete non-ambiguous client wall-clock samples; P99 requires 100 samples.',
      'Seat allocation = distinct confirmed seats / persisted fixture seats. Hold 409 responses are contention-like conflicts, including possible consistency rejection.',
      'Booking success = persisted confirmed bookings / distinct user journeys with a dispatched hold request. Not-started users are excluded; retries do not inflate the denominator.',
      'Failed bookings = non-confirmed bookings with a failed payment; may overlap expired/cancelled.',
      'Late captures require persisted capture time after hold deadline or committed cancellation. Superseded captures without either condition are excluded.',
      'Failure categories use requests and payments as different units and may overlap.',
      'Timeline is the latest 100 important records in insertion order, not lossless publication order. Check evidence is capped at 10 items per check.',
      ...(report?[]:['No verification report exists; correctness is unavailable. Metrics use a read-only database snapshot.'])]});
}
function flatten(value,prefix='',out={}){for(const [k,v]of Object.entries(value||{})){const key=prefix?`${prefix}.${k}`:k;if(v&&typeof v==='object'&&!Array.isArray(v))flatten(v,key,out);else out[key]=v;}return out;}
async function compare(selections,{single=false}={}) {
  assertEnabled();await pool.verifyDatabase();
  if(!Array.isArray(selections)||selections.length<(single?1:2)||selections.length>5||new Set(selections.map(x=>x?.run_id)).size!==selections.length||selections.some(x=>!uuid(x?.run_id)||(x.verification_id&&!uuid(x.verification_id))))throw error('Select distinct runs (comparison: 2–5, report: 1–5) with valid UUIDs');
  const items=[],rawConfigs=[];
  for(const selection of selections){
    const {rows:[run]}=await pool.query('SELECT r.id,r.scenario_id,r.created_at,r.status,s.name AS scenario_name FROM simulation_runs r JOIN simulation_scenarios s ON s.id=r.scenario_id WHERE r.id=$1',[selection.run_id]);
    if(!run)throw error('Run not found',404);
    if(!['COMPLETED','STOPPED','INTERRUPTED','FAILED'].includes(run.status))throw error('Only terminal runs can be compared or exported',409);
    const {rows:[report]}=await pool.query(`SELECT * FROM simulation_verifications WHERE run_id=$1 AND ($2::uuid IS NULL OR id=$2) ORDER BY created_at DESC,id DESC LIMIT 1`,[run.id,selection.verification_id||null]);
    if(selection.verification_id&&!report)throw error('Verification not found in this run',404);
    if(report&&Buffer.byteLength(JSON.stringify(report.evidence))>20000000)throw error('Verification evidence exceeds the 20 MB processing limit',413);
    const snapshot=report?.evidence||await readSnapshot(run.id);
    rawConfigs.push(flatten(snapshot.run.execution_config||snapshot.run.config_snapshot));
    items.push(buildRun(run,report,snapshot));
  }
  const configs=items.map(r=>flatten(r.configuration));
  const differences=[...new Set(rawConfigs.flatMap(Object.keys))].filter(k=>new Set(rawConfigs.map(c=>JSON.stringify(c[k]??null))).size>1).map(key=>({key,values:configs.map(c=>c[key]??null)}));
  return {schema_version:1,generated_at:new Date().toISOString(),runs:items,definitions,configuration_differences:differences,
    warnings:[...(differences.length?['Scenario configuration differs; outcome differences cannot be attributed to one setting.']:[]),
      ...(new Set(items.map(r=>r.verifier_version)).size>1?['Verifier versions differ or verification is missing.']:[]),
      ...(items.some(r=>r.status!=='COMPLETED')?['Includes stopped, interrupted or failed execution; workloads may be partial.']:[]),
      'Comparisons are descriptive, not causal. Race winners and wall-clock measurements can vary with identical inputs.',
      'Verification snapshots may represent different observation times; historical reports are never refreshed implicitly.']};
}
async function create(selections){const document=await compare(selections,{single:true});if(Buffer.byteLength(JSON.stringify(document))>1000000)throw error('Report exceeds 1 MB limit; reduce selections',413);
  const id=crypto.randomUUID();await pool.query('INSERT INTO simulation_reports(id,run_ids,document) VALUES($1,$2,$3)',[id,selections.map(s=>s.run_id),document]);return {id,document};}
async function get(id){assertEnabled();await pool.verifyDatabase();if(!uuid(id))throw error('Invalid report UUID');const {rows:[r]}=await pool.query('SELECT id,created_at,document FROM simulation_reports WHERE id=$1',[id]);if(!r)throw error('Report not found',404);return r;}
module.exports={compare,create,get,definitions,sanitize};
