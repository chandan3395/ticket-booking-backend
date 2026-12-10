require("dotenv").config({ quiet: true });
const pool = require("../db");

async function main() {
  const result = await pool.query(
    `SELECT id, booking_id, provider_order_id, provider_payment_id,
            amount_paise, currency, failure_reason, updated_at
     FROM payments
     WHERE status = 'REFUND_REQUIRED'
     ORDER BY updated_at ASC`
  );

  if (!result.rowCount) {
    console.log("No payments currently require refund review.");
    return;
  }

  console.table(result.rows);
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
