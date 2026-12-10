const pool = require("../db");
const { uuid, hash } = require("./runService");

function runScope(enabled) {
  return async (req,res,next) => {
    let path;
    try { path = decodeURIComponent(req.path).replace(/\/$/, ""); }
    catch { return res.status(400).json({error:"Invalid URL encoding"}); }
    if (req.path.startsWith("/health") || req.path.startsWith("/simulation")) return next();
    if (!enabled) {
      if (req.get("x-simulation-run-id")) return res.status(404).json({error:"Simulation profile is disabled"});
      return next();
    }
    // Provider notifications authenticate using their signed bytes. Their run is
    // derived from the stored order and enforced by database mutation guards.
    if (path === "/payments/webhooks/mock") return next();
    const runId = req.get("x-simulation-run-id");
    const token = req.get("x-simulation-run-token");
    if (!uuid(runId) || typeof token !== "string" || token.length !== 64) {
      return res.status(401).json({error:"Run capability required"});
    }
    const result = await pool.query("SELECT * FROM simulation_runs WHERE id=$1 AND token_hash=$2", [runId,hash(token)]);
    const run = result.rows[0];
    if (!run) return res.status(403).json({error:"Invalid run capability"});
    req.simulationRun = run;
    if (req.method !== "GET") {
      const draining = /\/cancel$|\/simulate$/.test(req.path);
      if (!["PREPARING","RUNNING", ...(draining ? ["STOPPING"] : [])].includes(run.status)) {
        return res.status(409).json({error:"Run is not accepting this operation"});
      }
    }
    let match, query, id;
    if ((match = path.match(/^\/events\/(\d+)\/seats\/?$/))) {
      query = "SELECT simulation_run_id AS run FROM events WHERE id=$1"; id=match[1];
    } else if ((match = path.match(/^\/seats\/(\d+)\/hold\/?$/))) {
      query = "SELECT e.simulation_run_id AS run FROM seats s JOIN events e ON e.id=s.event_id WHERE s.id=$1"; id=match[1];
    } else if ((match = path.match(/^\/(?:payments\/)?bookings\/(\d+)(?:\/payments|\/cancel)?\/?$/))) {
      query = `SELECT e.simulation_run_id AS run FROM bookings b JOIN seats s ON s.id=b.seat_id
        JOIN events e ON e.id=s.event_id WHERE b.id=$1`; id=match[1];
    } else if ((match = path.match(/^\/payments\/(\d+)(?:\/simulate)?\/?$/))) {
      query = `SELECT e.simulation_run_id AS run FROM payments p JOIN bookings b ON b.id=p.booking_id
        JOIN seats s ON s.id=b.seat_id JOIN events e ON e.id=s.event_id WHERE p.id=$1`; id=match[1];
    }
    if (query) {
      if (Number(id)>2147483647) return res.status(400).json({error:"Invalid entity ID"});
      const entity = await pool.query(query,[id]);
      if (!entity.rowCount || entity.rows[0].run !== runId) return res.status(404).json({error:"Entity not found in this run"});
    } else if (path !== "/events") {
      // Fail closed: Number("1e0") and Number("+1") are valid in legacy handlers,
      // but must never bypass the ownership lookup above.
      return res.status(404).json({error:"Unknown scoped endpoint"});
    }
    next();
  };
}
module.exports = { runScope };
