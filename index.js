const app = require("./server");
const pool = require("./db");
const { startHoldExpirationWorker } = require("./workers/holdExpirationWorker");

const PORT = Number(process.env.PORT || 3000);
const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

const stopHoldExpirationWorker = startHoldExpirationWorker({
  intervalMs: Number(process.env.HOLD_EXPIRATION_INTERVAL_MS || 15000),
  batchSize: Number(process.env.HOLD_EXPIRATION_BATCH_SIZE || 100),
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; shutting down...`);

  await stopHoldExpirationWorker();

  server.close(async (error) => {
    if (error) console.error("HTTP server shutdown failed:", error.message);
    try {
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
