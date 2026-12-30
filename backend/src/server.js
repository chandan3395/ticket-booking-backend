const express = require("express");
const pool = require("./db");
const eventRoutes = require("./routes/events");
const holdRoutes = require("./routes/holds");
const bookingRoutes = require("./routes/bookings");
const paymentRoutes = require("./routes/payments");

function createApp({ simulation = pool.runtime.simulation, streamOptions, simulationReady = process.env.NODE_ENV !== "production" } = {}) {
  if (simulation && !pool.runtime.simulation && process.env.NODE_ENV !== "test") throw new Error("Simulation requires dedicated profile");
  if (simulation && process.env.NODE_ENV === "production" && !pool.runtime.portfolioDemo) throw new Error("Simulation is forbidden in production");
  const app = express();
  app.locals.simulationReady = !simulation || simulationReady;
  if(simulation) {
    app.locals.operatorSessions=require('./simulation/operatorSession').createOperatorSessions();
    app.use((req,res,next)=>{if(req.url.startsWith('/api/'))req.url=req.url.slice(4);next();});
  }
  if (simulation) app.locals.simulationEngine = require("./simulation/engine").createEngine();
  if (simulation) app.locals.eventStream = require("./simulation/eventStream").createEventStream(streamOptions);
  app.use(async (req,res,next) => {
    req.requestId = require("node:crypto").randomUUID();
    res.set("x-request-id",req.requestId);
    const json = res.json.bind(res);
    res.json = body => json(body?.error ? { ...body, code:body.code || `http_${res.statusCode}`,request_id:req.requestId } : body);
    if (simulation || req.path !== "/health") await pool.verifyDatabase();
    next();
  });

  // The mock provider signs the exact raw JSON bytes. Preserve them before parsing JSON.
  app.use(express.json({
    limit: "100kb",
    verify: (req, res, buffer) => {
      req.rawBody = Buffer.from(buffer);
    },
  }));

  app.use((req,res,next) => { req.body ??= {}; next(); });
  if(simulation) {
    app.use(express.static(require('node:path').join(require('./config/paths').projectRoot,'frontend','dist')));
    app.use((req,res,next)=>{
      if(app.locals.simulationReady||req.path==="/health"||req.path==="/health/db")return next();
      return res.status(503).set("Retry-After","2").json({error:"Simulation instance is waiting for the database lock",code:"simulation_standby"});
    });
    app.use('/simulation/session',app.locals.operatorSessions.routes());
  }
  app.use(require("./simulation/requestContext").runScope(simulation));
  if (simulation) app.use("/simulation", require("./simulation/routes"));

  app.get("/health", (req, res) => {
    res.status(200).json({
      status: "ok",
      message: "Ticket booking API is running",
      ...(simulation?{simulation:app.locals.simulationReady?"active":"standby"}:{}),
    });
  });

  app.get("/events", async (req, res) => {
    try {
      const limit=Number(req.query.limit||100),afterId=Number(req.query.afterId||0);
      if(!Number.isInteger(limit)||limit<1||limit>500||!Number.isInteger(afterId)||afterId<0||afterId>2147483647)return res.status(400).json({error:'Invalid event pagination'});
      const result = await pool.query(
        `SELECT id, name, venue, starts_at, capacity, price_paise
         FROM events WHERE ($1::uuid IS NULL OR simulation_run_id=$1) AND id>$2 ORDER BY id LIMIT $3`,
        [req.simulationRun?.id || null,afterId,limit+1]
      );
      return res.status(200).json({
        status: "ok",
        count: Math.min(result.rows.length,limit),
        events: result.rows.slice(0,limit),
        nextCursor: result.rows.length>limit?result.rows[limit-1].id:null,
      });
    } catch (error) {
      console.error("Failed to fetch events:", error.message);
      return res.status(500).json({ error: "Could not fetch events" });
    }
  });

  app.get("/health/db", async (req, res) => {
    try {
      const result = await pool.query("SELECT current_database() AS database");
      return res.status(200).json({
        status: "ok",
        database: result.rows[0].database,
      });
    } catch (error) {
      console.error("Database health check failed:", error.message);
      return res.status(500).json({
        status: "error",
        message: "Database connection failed",
      });
    }
  });

  app.use("/events", eventRoutes);
  app.use("/seats", holdRoutes);
  app.use("/bookings", bookingRoutes);
  app.use("/payments", paymentRoutes);

  app.use((error,req,res,next) => {
    if (res.headersSent) return next(error);
    const status = error.status || (error.code === "23505" ? 409 : error.code === "23514" ? 409 : 500);
    res.status(status).json({error: status < 500 ? error.message : "Internal server error", code:error.type || (typeof error.code === "string" ? error.code : "internal_error")});
  });
  return app;
}
const app = createApp();
module.exports = app;
module.exports.createApp = createApp;
