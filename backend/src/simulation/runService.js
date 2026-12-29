const crypto = require("node:crypto");
const pool = require("../db");

const uuid = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
function assertEnabled() {
  if ((process.env.NODE_ENV === "production" && !pool.runtime.portfolioDemo) || !["simulation","test"].includes(pool.runtime.profile)) {
    throw Object.assign(new Error("Simulation controls are disabled"), { status: 404, code: "simulation_disabled" });
  }
}
const { validateConfig } = require("./scenarioSchema");

async function createScenario({ name, config, description='', category='Custom' }) {
  assertEnabled(); config = validateConfig(config);
  if (typeof name !== "string" || !name.trim() || name.length > 200) {
    throw Object.assign(new Error("Scenario name must contain 1–200 characters"), { status: 422, code: "invalid_scenario" });
  }
  if(typeof description!=='string'||description.length>2000||typeof category!=='string'||!category.trim()||category.length>80)
    throw Object.assign(new Error('Invalid scenario description/category'),{status:422});
  return (await pool.query("INSERT INTO simulation_scenarios(id,name,config,description,category) VALUES($1,$2,$3,$4,$5) RETURNING *",
    [crypto.randomUUID(),name.trim(),config,description,category.trim()])).rows[0];
}
async function createRun(scenarioId) {
  assertEnabled();
  const token = crypto.randomBytes(32).toString("hex");
  const result = await pool.query(`INSERT INTO simulation_runs(id,scenario_id,config_snapshot,token_hash)
    SELECT $1,id,config,$3 FROM simulation_scenarios WHERE id=$2 RETURNING *`,
  [crypto.randomUUID(),scenarioId,hash(token)]);
  if (!result.rowCount) return null;
  const { token_hash, ...run } = result.rows[0];
  return { run, run_token: token };
}
async function getRun(id) {
  assertEnabled();
  const { rows: [row] } = await pool.query("SELECT * FROM simulation_runs WHERE id=$1", [id]);
  if (!row) return null;
  const { token_hash, ...run } = row;
  return run;
}
async function prepareRun(id) {
  assertEnabled();
  await pool.query(`UPDATE simulation_runs SET status='PREPARING',started_at=clock_timestamp()
    WHERE id=$1 AND status='CREATED'`, [id]);
  const run = await getRun(id);
  if (run && !["PREPARING","RUNNING"].includes(run.status)) {
    throw Object.assign(new Error("Run cannot be prepared from its current status"), {status:409,code:"run_state_conflict"});
  }
  return run;
}
async function stopRun(id) {
  assertEnabled();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: [run] } = await client.query("SELECT * FROM simulation_runs WHERE id=$1 FOR UPDATE", [id]);
    if (!run) { await client.query("COMMIT"); return null; }
    if (["CREATED","PREPARING","RUNNING","STOPPING"].includes(run.status)) {
      const unresolved = await client.query(`SELECT
        (SELECT count(*) FROM bookings b JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id
          WHERE e.simulation_run_id=$1 AND b.status='PENDING') +
        (SELECT count(*) FROM payments p JOIN bookings b ON b.id=p.booking_id JOIN seats s ON s.id=b.seat_id
          JOIN events e ON e.id=s.event_id WHERE e.simulation_run_id=$1 AND p.status IN ('INITIATING','PENDING')) +
        (SELECT count(*) FROM mock_provider_events pe JOIN mock_provider_orders po ON po.id=pe.order_id
          WHERE po.run_id=$1 AND NOT EXISTS(SELECT 1 FROM payment_webhook_events w WHERE w.provider_event_id=pe.id))
        AS count`, [id]);
      const pending = Number(unresolved.rows[0].count) + (run.engine_started_at && !run.engine_finished_at ? 1 : 0);
      if (run.status !== "CREATED" && run.status !== "STOPPING") {
        await client.query("UPDATE simulation_runs SET status='STOPPING',stop_requested_at=clock_timestamp() WHERE id=$1", [id]);
      }
      if (!pending) {
        await client.query(`UPDATE simulation_runs SET status='STOPPED',finished_at=clock_timestamp(),
          stop_requested_at=COALESCE(stop_requested_at,clock_timestamp()),finish_reason='Explicit stop; no unresolved holds/payments/events'
          WHERE id=$1`, [id]);
      }
    }
    await client.query("COMMIT");
    return getRun(id);
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

module.exports = { uuid, hash, assertEnabled, validateConfig, createScenario, createRun, getRun, prepareRun, stopRun };
