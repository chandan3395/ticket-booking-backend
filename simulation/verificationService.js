const crypto=require('node:crypto');
const pool=require('../db');
const {assertEnabled,uuid}=require('./runService');
const {readSnapshot}=require('./verificationSnapshot');
const {evaluate}=require('./verificationRules');

function summarize(s,checks) {
  const count=(rows,predicate)=>rows.filter(predicate).length;
  const durations=s.requests.filter(r=>r.http_status!==null&&!r.failure_reason&&r.status==='COMPLETED'&&r.dispatched_at&&r.completed_at)
    .map(r=>+new Date(r.completed_at)-+new Date(r.dispatched_at)).filter(n=>n>=0).sort((a,b)=>a-b);
  const percentile=p=>durations.length?durations[Math.max(0,Math.ceil(durations.length*p)-1)]:null;
  const totals=Object.fromEntries(['PASS','FAIL','WARNING'].map(status=>[status,count(checks,c=>c.status===status)]));
  const correctness=totals.FAIL?'FAIL':totals.WARNING?'WARNING':'PASS';
  const confirmed=count(s.bookings,b=>b.status==='CONFIRMED');
  const validSuccesses=s.users.flatMap(u=>u.results||[]).filter(r=>r.result==='CONFIRMED'&&s.bookings.some(b=>b.id===r.booking_id&&b.status==='CONFIRMED'));
  return {
    total_virtual_users:s.users.length,completed_users:count(s.users,u=>u.status==='COMPLETED'),
    failed_users:count(s.users,u=>u.status==='FAILED'),
    interrupted_users:count(s.users,u=>!['COMPLETED','FAILED'].includes(u.status)),
    total_http_requests:count(s.requests,r=>!!r.dispatched_at),
    successful_http_requests:count(s.requests,r=>r.http_status>=200&&r.http_status<300),
    failed_http_requests:count(s.requests,r=>r.http_status>=300||!!r.failure_reason&&!!r.dispatched_at),
    unresolved_http_requests:count(s.requests,r=>!!r.dispatched_at&&!r.completed_at),
    retry_count:count(s.requests,r=>r.retry_count>0&&!!r.dispatched_at),
    confirmed_bookings:confirmed,
    failed_bookings:count(s.bookings,b=>b.status!=='CONFIRMED'&&s.payments.some(p=>p.booking_id===b.id&&p.status==='FAILED')),
    failed_bookings_definition:'Non-confirmed bookings with at least one FAILED payment; bookings have no FAILED state. Counts may overlap cancelled/expired.',
    expired_bookings:count(s.bookings,b=>b.status==='EXPIRED'),cancelled_bookings:count(s.bookings,b=>b.status==='CANCELLED'),
    pending_bookings:count(s.bookings,b=>b.status==='PENDING'),
    successful_payments:count(s.payments,p=>p.status==='SUCCEEDED'),failed_payments:count(s.payments,p=>p.status==='FAILED'),
    pending_or_unresolved_payments:count(s.payments,p=>['INITIATING','PENDING','REFUND_REQUIRED'].includes(p.status)),
    refund_required_payments:count(s.payments,p=>p.status==='REFUND_REQUIRED'),
    experiments:{scheduled_outcomes:count(s.history,e=>e.event_type==='PAYMENT_OUTCOME_SCHEDULED'),
      delivery_failures:count(s.history,e=>e.event_type==='WEBHOOK_DELIVERY_FAILED'),
      delivery_retries:count(s.history,e=>e.event_type==='WEBHOOK_RETRY_SCHEDULED'),
      duplicate_acknowledgements:count(s.requests,r=>r.response_summary?.outcome==='duplicate_event'),
      provider_timeouts:count(s.history,e=>e.event_type==='PROVIDER_TIMEOUT_INJECTED'),
      lost_provider_responses:count(s.history,e=>e.event_type==='PROVIDER_RESPONSE_LOST'),
      recovery_observations:count(s.history,e=>e.event_type==='PAYMENT_RECOVERY_OBSERVED')},
    response_time_ms:{samples:durations.length,min:durations[0]??null,max:durations.at(-1)??null,
      mean:durations.length?durations.reduce((a,b)=>a+b,0)/durations.length:null,p50:percentile(.5),p95:percentile(.95),p99:durations.length>=100?percentile(.99):null,
      measurement:'Client wall-clock response duration; excludes missing, negative and transport-ambiguous samples.'},
    correctness_check_totals:totals,
    execution:{status:s.run.status,success:s.run.status==='COMPLETED'},
    business:{confirmed_bookings:confirmed,confirmed_journeys:validSuccesses.length,total_journeys:s.users.reduce((n,u)=>n+(u.results||[]).length,0)},
    correctness:{status:correctness,success:correctness==='PASS'},
    overall_outcome:correctness==='FAIL'?'INCORRECT':correctness==='WARNING'?'INCONCLUSIVE':s.run.status==='COMPLETED'?'VERIFIED':'VERIFIED_PARTIAL_EXECUTION'
  };
}

async function verify(runId) {
  if(!uuid(runId)) throw Object.assign(new Error('Invalid run UUID'),{status:400});
  const evidence=await readSnapshot(runId);
  if(!evidence) return null;
  const checks=evaluate(evidence),summary=summarize(evidence,checks);
  // Only this INSERT writes data. Application snapshot was read in a READ ONLY transaction.
  return (await pool.query(`INSERT INTO simulation_verifications(id,run_id,verifier_version,snapshot_at,summary,checks,evidence)
    VALUES($1,$2,3,$3,$4,$5,$6) RETURNING id,run_id,verifier_version,snapshot_at,created_at,summary,checks`,
  [crypto.randomUUID(),runId,evidence.snapshot_at,summary,JSON.stringify(checks),evidence])).rows[0];
}
async function list(runId,{limit=100,offset=0}={}) {
  assertEnabled();
  if(!Number.isInteger(limit)||limit<1||limit>500||!Number.isSafeInteger(offset)||offset<0) throw Object.assign(new Error('Invalid pagination'),{status:400});
  return (await pool.query(`SELECT id,run_id,verifier_version,snapshot_at,created_at,summary FROM simulation_verifications
    WHERE run_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3`,[runId,limit,offset])).rows;
}
async function get(runId,id) {
  assertEnabled();
  if(!uuid(id)) throw Object.assign(new Error('Invalid verification UUID'),{status:400});
  return (await pool.query('SELECT * FROM simulation_verifications WHERE run_id=$1 AND id=$2',[runId,id])).rows[0]||null;
}
module.exports={verify,list,get,summarize};
