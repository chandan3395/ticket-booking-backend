const pool = require("../src/db");
const { recoverPayment } = require("../src/services/paymentRecoveryService");
async function main() {
  await pool.verifyDatabase();
  const paymentId = Number(process.argv[2]);
  const runId = process.argv[3] || null;
  if (!Number.isInteger(paymentId) || paymentId < 1 || paymentId > 2147483647) throw new Error("Usage: node scripts/recover-payment.js PAYMENT_ID [RUN_UUID]");
  console.log(JSON.stringify(await recoverPayment(paymentId,{runId}),null,2));
}
main().catch(error => { console.error(error.message); process.exitCode=1; }).finally(() => pool.end());
