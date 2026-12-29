const { expireExpiredHolds } = require("../services/holdExpirationService");

function startHoldExpirationWorker({
  intervalMs = 15000,
  batchSize = 100,
} = {}) {
  let running = false;
  let stopped = false;
  let timer;

  async function runOnce() {
    if (running || stopped) return;
    running = true;

    try {
      const result = await expireExpiredHolds({ limit: batchSize });
      if (result.expired > 0) {
        console.log(
          `Hold expiration worker released ${result.expired} expired hold(s)`
        );
      }
    } catch (error) {
      console.error("Hold expiration worker failed:", error.message);
    } finally {
      running = false;
    }
  }

  // Run once immediately, then poll. Overlapping batches are prevented.
  void runOnce();
  timer = setInterval(() => void runOnce(), intervalMs);

  return async function stop() {
    stopped = true;
    clearInterval(timer);
    // runOnce is intentionally short-lived; the next tick will not start.
    while (running) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
}

module.exports = { startHoldExpirationWorker };
