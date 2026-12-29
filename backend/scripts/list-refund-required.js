const pool = require("../src/db");

async function main() {
  await pool.verifyDatabase();
  const result = await pool.query(
    `SELECT id, booking_id, provider_order_id, provider_payment_id,
            amount_paise, currency, failure_reason, updated_at
     FROM payments
     WHERE status = 'REFUND_REQUIRED'
     ORDER BY updated_at ASC, id ASC LIMIT 500`
  );

  if (!result.rowCount) {
    console.log("No payments currently require refund review.");
    return;
  }

  console.table(result.rows);
  console.log("Showing at most 500 oldest obligations; this is a read-only review queue.");
  console.log("These payments need manual review. Mock payments do not transfer or refund money.");
  console.log("This script does not issue refunds automatically.");
}

main()
  .catch((error) => {
    console.error("Could not read refund queue:", error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
