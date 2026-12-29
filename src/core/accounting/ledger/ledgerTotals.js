const { pool } = require("../../../db/pool");
const logger = require("../../../config/logger");

const CHECK_EVERY_MS = 5 * 60 * 1000;
const checks = new Map();

async function runningTotalsMatchJournals(orgId) {
  const { rows } = await pool.query(
    `
    SELECT 1
      FROM (SELECT period_id, account_id, debit_total, credit_total
              FROM accounting_posted_ledger_totals WHERE organization_id=$1) books
      FULL JOIN (SELECT period_id, account_id, debit_total, credit_total
                   FROM general_ledger_balances WHERE organization_id=$1) running
        USING (period_id, account_id)
     WHERE COALESCE(books.debit_total,0) <> COALESCE(running.debit_total,0)
        OR COALESCE(books.credit_total,0) <> COALESCE(running.credit_total,0)
     LIMIT 1
    `,
    [orgId]
  );
  return rows.length === 0;
}

/**
 * Where a report over many periods reads its totals per period and account.
 *
 * Every posting updates general_ledger_balances in the same transaction as the
 * journal, so reading it gives the same figures without adding up every line ever
 * posted. The journals stay the books: the two are compared every few minutes,
 * and after any difference the report reads the journals.
 */
async function ledgerTotalsSource({ orgId }) {
  const known = checks.get(orgId);
  if (!known || Date.now() - known.at > CHECK_EVERY_MS) {
    const matches = await runningTotalsMatchJournals(orgId);
    if (!matches) logger.warn({ organizationId: orgId }, "Running ledger totals differ from the journals; reports read the journals");
    checks.set(orgId, { at: Date.now(), matches });
  }
  return checks.get(orgId).matches ? "general_ledger_balances" : "accounting_posted_ledger_totals";
}

/** After a repair, or in a test, look again at once. */
function forgetLedgerTotalsCheck(orgId) {
  checks.delete(orgId);
}

module.exports = { ledgerTotalsSource, forgetLedgerTotalsCheck };
