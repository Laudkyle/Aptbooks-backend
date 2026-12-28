const { AppError } = require("../../../shared/errors/AppError");
const partnerIF = require("../../../interfaces/partnerManagement.interface");
const paymentIF = require("../../../interfaces/paymentConfig.interface");
const { moneyUnits, moneyStringFromUnits } = require("../../../shared/utils/financialMath");

/**
 * What a posted refund has already returned from one source document, as a
 * correlated subquery. Only posted refunds count, so voiding a refund makes the
 * balance available again. `alias` is the source table's alias in the query.
 */
function refundedAmountSql(sourceType, alias) {
  if (!SOURCES[sourceType]) throw new Error(`Unknown refund source: ${sourceType}`);
  return `COALESCE((SELECT SUM(rfd.amount_total) FROM operational_documents rfd
             WHERE rfd.organization_id = ${alias}.organization_id
               AND rfd.module_code = 'refund' AND rfd.status = 'posted'
               AND rfd.meta->>'refundSourceType' = '${sourceType}'
               AND rfd.meta->>'refundSourceId' = ${alias}.id::text), 0)`;
}

function noteBalanceSql(kind) {
  return `(s.total
    - COALESCE((SELECT SUM(td.tax_amount) FROM ${kind}_note_line_tax_details td JOIN ${kind}_note_lines tl ON tl.id = td.line_id
                 WHERE tl.${kind}_note_id = s.id AND UPPER(td.tax_type) = 'WITHHOLDING'), 0)
    - COALESCE((SELECT SUM(a.amount_applied) FROM ${kind}_note_applications a
                 WHERE a.organization_id = s.organization_id AND a.${kind}_note_id = s.id), 0))`;
}

// Where each kind of refundable balance sits: the document that holds it, and
// the ledger account that posting that document left it in.
const SOURCES = {
  customer_receipt: {
    label: "customer receipt", table: "customer_receipts", numberColumn: "receipt_no", partnerColumn: "customer_id",
    openStatus: "posted", refundType: "customer_refund", balanceSql: "s.unapplied_amount",
    settlementAccountId: ({ settings }) => settings?.ar_unapplied_account_id
  },
  vendor_payment: {
    label: "vendor payment", table: "vendor_payments", numberColumn: "payment_no", partnerColumn: "vendor_id",
    openStatus: "posted", refundType: "vendor_refund", balanceSql: "s.unapplied_amount",
    settlementAccountId: ({ settings }) => settings?.ap_prepayments_account_id
  },
  credit_note: {
    label: "credit note", table: "credit_notes", numberColumn: "credit_note_no", partnerColumn: "customer_id",
    openStatus: "issued", refundType: "customer_refund", balanceSql: noteBalanceSql("credit"),
    settlementAccountId: ({ partner }) => partner?.default_receivable_account_id
  },
  debit_note: {
    label: "debit note", table: "debit_notes", numberColumn: "debit_note_no", partnerColumn: "vendor_id",
    openStatus: "issued", refundType: "vendor_refund", balanceSql: noteBalanceSql("debit"),
    settlementAccountId: ({ partner }) => partner?.default_payable_account_id
  }
};

const REFUND_SOURCE_TYPES = Object.keys(SOURCES);

async function loadRefundSource({ client, orgId, sourceType, sourceId, lock = false }) {
  const source = SOURCES[sourceType];
  if (!source) throw new AppError(400, `Unsupported refund source: ${sourceType}`);
  // Lock first and read the balance in a second statement, so that it includes
  // whatever a transaction we waited for has just committed.
  if (lock) {
    await client.query(`SELECT id FROM ${source.table} WHERE organization_id=$1 AND id=$2 FOR UPDATE`, [orgId, sourceId]);
  }
  const { rows } = await client.query(
    `SELECT s.id, s.status, s.${source.numberColumn} AS document_no, s.${source.partnerColumn} AS partner_id, s.currency_code,
            ${source.balanceSql} AS balance, ${refundedAmountSql(sourceType, "s")} AS refunded
       FROM ${source.table} s
      WHERE s.organization_id=$1 AND s.id=$2`,
    [orgId, sourceId]
  );
  if (!rows.length) throw new AppError(404, `The ${source.label} to refund was not found`);
  const [row] = rows;
  const left = row.status === source.openStatus ? moneyUnits(row.balance || "0") - moneyUnits(row.refunded) : 0n;
  return { ...row, label: source.label, refundType: source.refundType, openStatus: source.openStatus, availableUnits: left > 0n ? left : 0n };
}

/** The refund figures shown on a receipt, payment, credit note or debit note. */
async function getRefundSummary({ client, orgId, sourceType, sourceId }) {
  const row = await loadRefundSource({ client, orgId, sourceType, sourceId });
  const [settings, partner] = await Promise.all([
    paymentIF.getPaymentSettings({ orgId }),
    partnerIF.getPartnerForOrg({ orgId, partnerId: row.partner_id })
  ]);
  return {
    refunded: moneyStringFromUnits(moneyUnits(row.refunded)),
    available: moneyStringFromUnits(row.availableUnits),
    settlementAccountId: SOURCES[sourceType].settlementAccountId({ settings, partner }) || null
  };
}

/** Checks that a refund fits the document it returns money from. */
async function assertRefundFitsSource({ client, orgId, sourceType, sourceId, refundType, partnerId, amountTotal, currencyCode, lock = false }) {
  if (!sourceType && !sourceId) return;
  const row = await loadRefundSource({ client, orgId, sourceType, sourceId, lock });
  if (row.refundType !== refundType) throw new AppError(400, `A ${row.label} cannot be the source of this type of refund`);
  if (row.partner_id !== partnerId) throw new AppError(400, `The ${row.label} belongs to a different customer or vendor`);
  if (row.status !== row.openStatus) throw new AppError(409, `Only a ${row.openStatus} ${row.label} can be refunded`);
  if (currencyCode && row.currency_code && currencyCode !== row.currency_code) {
    throw new AppError(400, `The refund must be in ${row.currency_code}, the currency of the ${row.label}`);
  }
  if (moneyUnits(amountTotal || "0") > row.availableUnits) {
    throw new AppError(409, `The refund is more than the ${moneyStringFromUnits(row.availableUnits)} left on ${row.label} ${row.document_no}`);
  }
}

/** Stops a document from being voided while money refunded from it is still posted. Call with the document locked. */
async function assertNoPostedRefunds({ client, orgId, sourceType, sourceId }) {
  const row = await loadRefundSource({ client, orgId, sourceType, sourceId, lock: true });
  if (moneyUnits(row.refunded) > 0n) {
    throw new AppError(409, `This ${row.label} has been refunded. Void the refund first.`);
  }
}

module.exports = { REFUND_SOURCE_TYPES, refundedAmountSql, getRefundSummary, assertRefundFitsSource, assertNoPostedRefunds };
