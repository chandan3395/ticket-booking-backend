const app = require("./server");
const pool = require("./db");
const { startHoldExpirationWorker } = require("./workers/holdExpirationWorker");

const PORT = Number(process.env.PORT || 3000);
let server;
let releaseInstance = async () => {};
let stopHoldExpirationWorker = async () => {};
async function start() {
  await pool.verifyDatabase();
  if (pool.runtime.simulation) releaseInstance = await require("./simulation/lifecycle").acquireInstance();
  await new Promise((resolve, reject) => {
    const host = pool.runtime.portfolioDemo ? "0.0.0.0" : pool.runtime.simulation ? "127.0.0.1" : undefined;
    server = app.listen(PORT, host, resolve);
    server.once("error", reject);
  });
  console.log(`Server running on port ${PORT}`);
  stopHoldExpirationWorker = startHoldExpirationWorker({
    intervalMs: Number(process.env.HOLD_EXPIRATION_INTERVAL_MS || 15000),
    batchSize: Number(process.env.HOLD_EXPIRATION_BATCH_SIZE || 100),
  });
}
start().catch(async error => {
  console.error("Startup refused:", error.message);
  await releaseInstance();
  await pool.end();
  process.exitCode = 1;
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; shutting down...`);

  if (app.locals.simulationEngine) await app.locals.simulationEngine.shutdown();
  if (app.locals.eventStream) await app.locals.eventStream.shutdown();
  await stopHoldExpirationWorker();

  if (!server) return;
  server.close(async (error) => {
    if (error) console.error("HTTP server shutdown failed:", error.message);
    try {
      await releaseInstance();
      await pool.end();
      process.exit(error ? 1 : 0);
    } catch (poolError) {
      console.error("Database pool shutdown failed:", poolError.message);
      process.exit(1);
    }
  });
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
