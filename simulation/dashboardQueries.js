const pool=require('../db');
function page(query) {const limit=Number(query.limit||20),offset=Number(query.offset||0);
  if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0) throw Object.assign(new Error('Invalid pagination'),{status:400});return {limit,offset};}
async function scenarios(query) {
  const {limit,offset}=page(query);
  return {items:(await pool.query('SELECT * FROM simulation_scenarios ORDER BY created_at DESC,id DESC LIMIT $1 OFFSET $2',[limit,offset])).rows,
    total:(await pool.query('SELECT count(*)::int AS n FROM simulation_scenarios')).rows[0].n,limit,offset};
}
const runSelect=`SELECT r.id,r.scenario_id,r.status,r.created_at,r.started_at,r.finished_at,r.config_snapshot,r.execution_config,r.finish_reason,
  sc.name AS scenario_name,(SELECT count(*)::int FROM simulation_users u WHERE u.run_id=r.id) AS user_count,
  (SELECT count(*)::int FROM bookings b JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=r.id AND b.status='CONFIRMED') AS confirmed_bookings,
  (SELECT summary->'correctness'->>'status' FROM simulation_verifications v WHERE v.run_id=r.id ORDER BY v.created_at DESC,v.id DESC LIMIT 1) AS verification_status
  FROM simulation_runs r JOIN simulation_scenarios sc ON sc.id=r.scenario_id`;
async function runs(query) {const {limit,offset}=page(query);
  const status=query.status||null,search=query.search||'',sort=query.sort||'newest';
  if(status&&!['CREATED','PREPARING','RUNNING','STOPPING','STOPPED','INTERRUPTED','FAILED','COMPLETED'].includes(status)||typeof search!=='string'||search.length>100||!['newest','oldest','scenario'].includes(sort))throw Object.assign(new Error('Invalid run filter/sort'),{status:400});
  const where=" WHERE ($3::text IS NULL OR r.status=$3) AND sc.name ILIKE '%'||$4||'%'";
  const order={newest:'r.created_at DESC,r.id DESC',oldest:'r.created_at,r.id',scenario:'sc.name,r.created_at DESC,r.id'}[sort];return {
  items:(await pool.query(`${runSelect}${where} ORDER BY ${order} LIMIT $1 OFFSET $2`,[limit,offset,status,search])).rows,
  total:(await pool.query("SELECT count(*)::int AS n FROM simulation_runs r JOIN simulation_scenarios sc ON sc.id=r.scenario_id WHERE ($1::text IS NULL OR r.status=$1) AND sc.name ILIKE '%'||$2||'%'",[status,search])).rows[0].n,limit,offset};}
async function overview() {
  const totals=(await pool.query(`SELECT count(*)::int AS total,count(*) FILTER(WHERE status='COMPLETED')::int AS completed,
    count(*) FILTER(WHERE status='FAILED')::int AS failed,count(*) FILTER(WHERE status IN ('PREPARING','RUNNING','STOPPING'))::int AS active FROM simulation_runs`)).rows[0];
  const findings=(await pool.query(`SELECT v.run_id,v.id AS verification_id,v.created_at,c.value AS check FROM
    (SELECT id,run_id,created_at,checks FROM simulation_verifications ORDER BY created_at DESC,id DESC LIMIT 20) v
    CROSS JOIN LATERAL jsonb_array_elements(v.checks) c WHERE c.value->>'status' IN ('FAIL','WARNING') ORDER BY v.created_at DESC LIMIT 8`)).rows;
  return {totals,scenarios:(await scenarios({limit:5})).items,runs:(await runs({limit:6})).items,findings};
}
async function entities(runId,kind,query) {
  const limit=Number(query.limit||100),after=Number(query.after||0);
  if(!Number.isInteger(limit)||limit<1||limit>500||!Number.isSafeInteger(after)||after<0) throw Object.assign(new Error('Invalid pagination'),{status:400});
  const sql={seats:`SELECT s.id,s.seat_number,s.status,s.hold_expires_at FROM seats s JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1 AND s.id>$2 ORDER BY s.id LIMIT $3`,
    bookings:`SELECT b.id,b.seat_id,b.status,b.hold_expires_at FROM bookings b JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1 AND b.id>$2 ORDER BY b.id LIMIT $3`,
    payments:`SELECT p.id,p.booking_id,p.status,p.amount_paise,p.currency FROM payments p JOIN bookings b ON b.id=p.booking_id JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1 AND p.id>$2 ORDER BY p.id LIMIT $3`}[kind];
  if(!sql)throw Object.assign(new Error('Unknown entity collection'),{status:404});
  const rows=(await pool.query(sql,[runId,after,limit+1])).rows,items=rows.slice(0,limit);return {items,nextCursor:rows.length>limit?items.at(-1).id:null};
}
module.exports={scenarios,runs,overview,entities};
