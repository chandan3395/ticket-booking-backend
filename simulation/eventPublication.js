const pool=require('../db');
const BATCH_SIZE=200;
// Serialize only the short publication transaction, never application transactions.
// Re-scan unpublished rows each time: a lower insertion ID may commit after a higher one.
async function publish(runId) {
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL statement_timeout='2000ms'");
    await client.query("SET LOCAL lock_timeout='1000ms'");
    const {rows:[lock]}=await client.query('SELECT pg_try_advisory_xact_lock(812615,hashtext($1)) AS acquired',[runId]);
    if(!lock.acquired) {await client.query('COMMIT');return;}
    await client.query('INSERT INTO simulation_event_publication(run_id) VALUES($1) ON CONFLICT DO NOTHING',[runId]);
    const {rows:[position]}=await client.query('SELECT last_position FROM simulation_event_publication WHERE run_id=$1 FOR UPDATE',[runId]);
    const result=await client.query(`WITH batch AS (
      SELECT id FROM domain_event_outbox WHERE run_id=$1 AND stream_position IS NULL ORDER BY id LIMIT $2
    ), numbered AS (SELECT id,row_number() OVER(ORDER BY id) AS n FROM batch)
    UPDATE domain_event_outbox e SET stream_position=$3::bigint+n.n FROM numbered n WHERE e.id=n.id RETURNING e.id`,
    [runId,BATCH_SIZE,position.last_position]);
    if(result.rowCount) await client.query('UPDATE simulation_event_publication SET last_position=last_position+$2 WHERE run_id=$1',[runId,result.rowCount]);
    await client.query('COMMIT');
  } catch(error) {await client.query('ROLLBACK');throw error;} finally {client.release();}
}
async function read(runId,after) {
  return (await pool.query(`SELECT id,run_id,stream_position,entity_type,entity_id,operation,old_status,new_status,
    occurred_at,source,event_type,user_id,request_attempt_id,payload FROM domain_event_outbox
    WHERE run_id=$1 AND stream_position>$2 ORDER BY stream_position LIMIT $3`,[runId,after,BATCH_SIZE])).rows;
}
function parseCursor(value,runId) {
  if(!value) return '0';
  const match=/^([a-f0-9-]{36}):([1-9][0-9]{0,18})$/i.exec(value);
  if(!match||match[1].toLowerCase()!==runId.toLowerCase()||BigInt(match[2])>9223372036854775807n)
    throw Object.assign(new Error('Invalid or cross-run Last-Event-ID'),{status:400});
  return match[2];
}
async function validateCursor(runId,position) {
  if(position==='0') return;
  const result=await pool.query('SELECT 1 FROM domain_event_outbox WHERE run_id=$1 AND stream_position=$2',[runId,position]);
  if(!result.rowCount) throw Object.assign(new Error('Stream cursor is unavailable; reconnect without Last-Event-ID to replay retained history'),{status:409});
}
module.exports={publish,read,parseCursor,validateCursor,BATCH_SIZE};
