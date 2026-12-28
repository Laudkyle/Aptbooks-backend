const { AppError } = require("../../../shared/errors/AppError");
const { moneyUnits, moneyStringFromUnits } = require("../../../shared/utils/financialMath");

const DOCUMENTS = {
  invoice: { table: "invoices", view: "reporting_ar_open_items", idColumn: "invoice_id" },
  bill: { table: "bills", view: "reporting_ap_open_items", idColumn: "bill_id" }
};

const sum = (rows, ...keys) => (rows || []).reduce((total, row) => total + keys.reduce((part, key) => part + moneyUnits(row[key] || "0"), 0n), 0n);

/**
 * What an invoice or bill can take from this receipt or payment. Once posted, its
 * own allocations are already part of the outstanding amount, so they are added back.
 */
function outstandingBefore({ payment, current, outstanding, kind, documentId }) {
  if (outstanding === null || payment.status !== "posted") return outstanding;
  const own = (current || []).filter((row) => row[DOCUMENTS[kind].idColumn] === documentId);
  return moneyStringFromUnits(moneyUnits(outstanding) + sum(own, "amount_applied", "discount_taken", "vat_withholding_applied"));
}

/** The journal is already posted, so moving money between documents may not change its totals. */
function assertJournalStillHolds({ payment, current, proposed }) {
  if (payment.status !== "posted") return;
  if (sum(current, "vat_withholding_applied") > 0n) {
    throw new AppError(409, "This payment has VAT withholding on its bills. Void it and record it again to change the allocation");
  }
  if (sum(proposed, "amountApplied") !== sum(current, "amount_applied")) {
    throw new AppError(409, "Posted reallocation must preserve the applied cash amount");
  }
  if (sum(proposed, "discountTaken") !== sum(current, "discount_taken")) {
    throw new AppError(409, "Posted reallocation must preserve the early payment discount. Void it and record it again to change the discount");
  }
}

/** Marks every invoice or bill that gained or lost money as paid or open again. */
async function refreshPaidStatus({ client, orgId, kind, documentIds }) {
  const { table, view, idColumn } = DOCUMENTS[kind];
  await client.query(
    `UPDATE ${table} d SET status=CASE WHEN o.outstanding <= 0 THEN 'paid' ELSE 'issued' END, updated_at=NOW()
       FROM ${view} o
      WHERE o.${idColumn}=d.id AND d.organization_id=$1 AND d.id=ANY($2::uuid[]) AND d.status IN ('issued','paid')`,
    [orgId, [...new Set(documentIds)]]
  );
}

module.exports = { outstandingBefore, assertJournalStillHolds, refreshPaidStatus };
