const app = require("./server");
const pool = require("./db");
const { startHoldExpirationWorker } = require("./workers/holdExpirationWorker");

const PORT = Number(process.env.PORT || 3000);
const startupAbort = new AbortController();
let server;
let releaseInstance = async () => {};
let stopHoldExpirationWorker = async () => {};
let startupTask;
let shutdownTask;
let shuttingDown = false;

if (pool.runtime.simulation) app.locals.simulationReady = false;

function setting(name, fallback, minimum, maximum) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

async function start() {
  if (!pool.runtime.simulation) await pool.verifyDatabase();
  const host = pool.runtime.portfolioDemo ? "0.0.0.0" : pool.runtime.simulation ? "127.0.0.1" : undefined;
  await new Promise((resolve, reject) => {
    server = app.listen(PORT, host, resolve);
    server.once("error", reject);
  });
  console.log(`Server running on port ${PORT}`);

  if (pool.runtime.simulation) {
    const lifecycle = require("./simulation/lifecycle");
    releaseInstance = await lifecycle.acquireInstanceWithRetry({
      retryIntervalMs: setting("SIMULATION_LOCK_RETRY_INTERVAL_MS", 1000, 10, 30000),
      timeoutMs: setting("SIMULATION_LOCK_ACQUIRE_TIMEOUT_MS", 300000, 1000, 900000),
      signal: startupAbort.signal,
      onWaiting: ({ elapsedMs, lastError }) => {
        const reason = lastError ? `database retry: ${lastError.message}` : "another instance holds the session lock";
        console.log(`Simulation standby (${Math.round(elapsedMs / 1000)}s): ${reason}`);
      },
    });
    if (!releaseInstance || shuttingDown || startupAbort.signal.aborted) {
      if (releaseInstance) {
        await releaseInstance();
        releaseInstance = async () => {};
      }
      return;
    }
    app.locals.simulationReady = true;
    console.log("Simulation advisory lock acquired; simulation APIs are ready");
  }

  if (shuttingDown || startupAbort.signal.aborted) return;
  stopHoldExpirationWorker = startHoldExpirationWorker({
    intervalMs: setting("HOLD_EXPIRATION_INTERVAL_MS", 15000, 10, 3600000),
    batchSize: setting("HOLD_EXPIRATION_BATCH_SIZE", 100, 1, 1000),
  });
}

async function shutdown(signal, requestedExitCode = 0) {
  if (shutdownTask) return shutdownTask;
  shuttingDown = true;
  startupAbort.abort();
  if (pool.runtime.simulation) app.locals.simulationReady = false;
  if (signal) console.log(`Received ${signal}; shutting down...`);

  shutdownTask = (async () => {
    let exitCode = requestedExitCode;
    const safely = async (label, action) => {
      try { await action(); }
      catch (error) {
        exitCode = 1;
        console.error(`${label}:`, error.message);
      }
    };

    if (startupTask) await safely("Startup shutdown failed", () => startupTask);
    if (app.locals.simulationEngine) await safely("Simulation engine shutdown failed", () => app.locals.simulationEngine.shutdown());
    if (app.locals.eventStream) await safely("Event stream shutdown failed", () => app.locals.eventStream.shutdown());
    await safely("Hold expiration worker shutdown failed", () => stopHoldExpirationWorker());

    if (server?.listening) {
      await safely("HTTP server shutdown failed", () => new Promise((resolve,reject) => server.close(error => {
        if (error) reject(error);
        else resolve();
      })));
    }
    await safely("Simulation advisory lock release failed", () => releaseInstance());
    await safely("Database pool shutdown failed", () => pool.end());
    process.exitCode = exitCode;
  })();
  return shutdownTask;
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

startupTask = start();
startupTask.catch(error => {
  console.error("Startup refused:", error.message);
  void shutdown("startup failure", 1);
});
