const Decimal = require('decimal.js');
const { AppError } = require('../../shared/errors/AppError');
const journalIF = require('../../interfaces/journalPosting.interface');
const periodIF = require('../../interfaces/periodManagement.interface');

const D = (v) => new Decimal(v == null || v === '' ? 0 : v);
const money = (v) => D(v).toDecimalPlaces(2).toFixed(2);
const sum = (rows, key) => rows.reduce((total, row) => total.plus(D(row[key])), D(0));

async function getPostingProfile(client, orgId) {
  const { rows } = await client.query(`SELECT * FROM pos_accounting_profiles WHERE organization_id=$1 AND is_default=true AND status='active' ORDER BY created_at LIMIT 1`, [orgId]);
  if (!rows.length) throw new AppError(409, 'Default POS accounting profile is not configured');
  return rows[0];
}

const salesReturnsAccount = (profile) => {
  const accountId = profile.sales_returns_account_id || profile.sales_revenue_account_id;
  if (!accountId) throw new AppError(409, 'POS accounting profile is missing a sales returns account');
  return accountId;
};

/** What each payment method really brought in: the amount tendered, less the change given back. */
async function netReceipts({ client, orgId, sale, profile }) {
  const { rows } = await client.query(
    `SELECT p.amount, pm.code, pmp.clearing_account_id
       FROM pos_sale_payments p
       JOIN payment_methods pm ON pm.id=p.payment_method_id
       LEFT JOIN pos_payment_method_profiles pmp ON pmp.organization_id=p.organization_id
         AND pmp.payment_method_id=pm.id AND pmp.pos_accounting_profile_id=$3
      WHERE p.organization_id=$1 AND p.sale_id=$2
      ORDER BY (UPPER(pm.code)='CASH') DESC, p.created_at, p.id`,
    [orgId, sale.id, profile.id]
  );
  // Change comes out of the till, so it is taken off cash first.
  let change = Decimal.max(sum(rows, 'amount').minus(D(sale.total_amount)), 0);
  return rows.map((payment) => {
    const accountId = payment.clearing_account_id || profile.default_cash_account_id;
    if (!accountId) throw new AppError(409, `No clearing/cash account mapped for payment method ${payment.code}`);
    const taken = Decimal.min(change, D(payment.amount));
    change = change.minus(taken);
    return { accountId, code: payment.code, amount: D(payment.amount).minus(taken) };
  }).filter((payment) => payment.amount.gt(0));
}

/** Splits a refund over the ways the sale was paid, in proportion. */
function splitRefund(receipts, amount) {
  const total = sum(receipts, 'amount');
  if (total.lte(0)) throw new AppError(409, 'This sale has no payment to refund');
  let left = D(amount);
  return receipts.map((receipt, index) => {
    const share = index === receipts.length - 1 ? left : Decimal.min(left, D(money(D(amount).mul(receipt.amount).div(total))));
    left = left.minus(share);
    return { ...receipt, amount: share };
  }).filter((receipt) => receipt.amount.gt(0));
}

async function lockSale({ client, orgId, saleId }) {
  const { rows } = await client.query(`SELECT * FROM pos_sales WHERE organization_id=$1 AND id=$2 FOR UPDATE`, [orgId, saleId]);
  if (!rows.length) throw new AppError(404, 'Sale not found');
  if (['draft', 'voided'].includes(rows[0].status)) throw new AppError(409, 'Only completed or posted sales can be refunded');
  return rows[0];
}

/** Amount of a sale that no refund has claimed yet. Rejected and voided refunds do not count. */
async function refundableAmount({ client, orgId, sale, exceptRefundId = null }) {
  const { rows } = await client.query(
    `SELECT COALESCE(SUM(amount),0) AS amount FROM pos_refunds
      WHERE organization_id=$1 AND sale_id=$2 AND status IN ('draft','approved','posted') AND ($3::uuid IS NULL OR id<>$3)`,
    [orgId, sale.id, exceptRefundId]
  );
  return D(sale.total_amount).minus(D(rows[0].amount));
}

async function assertRefundFitsSale({ client, orgId, sale, amount, exceptRefundId }) {
  if (D(amount).lte(0)) throw new AppError(400, 'Refund amount must be greater than zero');
  const available = await refundableAmount({ client, orgId, sale, exceptRefundId });
  if (D(amount).gt(available)) throw new AppError(409, `The refund is more than the ${money(available)} left to refund on sale ${sale.sale_no}`);
}

async function insertRefund({ client, orgId, actorUserId, saleId, amount, reason, status }) {
  const sale = await lockSale({ client, orgId, saleId });
  await assertRefundFitsSale({ client, orgId, sale, amount });
  const { rows } = await client.query(
    `INSERT INTO pos_refunds(organization_id, sale_id, amount, reason, status, created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
    [orgId, saleId, money(amount), reason || null, status, actorUserId || null]
  );
  return rows[0];
}

/** Ledger entry for a refund: money leaves the accounts that received it. */
async function postRefundJournal({ client, orgId, actorUserId, sale, refund, memo }) {
  const profile = await getPostingProfile(client, orgId);
  const receipts = await netReceipts({ client, orgId, sale, profile });
  const { rows } = await client.query(`SELECT CURRENT_DATE::text AS today`);
  const entryDate = rows[0].today;
  const period = await periodIF.findOpenPeriodForDate({ orgId, date: entryDate, client });
  const posted = await journalIF.postJournal({ orgId, actorUserId, client, withoutJournalApproval: true, creatorMayPost: true, payload: {
    periodId: period.id, entryDate, memo: memo || `POS refund for ${sale.sale_no}`, idempotencyKey: `POS:REFUND:${refund.id}:POST`,
    lines: [
      { accountId: salesReturnsAccount(profile), debit: money(refund.amount), credit: '0.00', description: `POS refund ${sale.sale_no}` },
      ...splitRefund(receipts, refund.amount).map((share) => ({ accountId: share.accountId, debit: '0.00', credit: money(share.amount), description: `POS refund ${sale.sale_no} - ${share.code}` })),
    ],
  } });
  await client.query(`UPDATE pos_refunds SET refund_journal_entry_id=$3 WHERE organization_id=$1 AND id=$2`, [orgId, refund.id, posted.journalId]);
  return posted.journalId;
}

/** Pays an approved refund. If its sale is not in the ledger yet, the entry follows when the sale is posted. */
async function payRefund({ client, orgId, actorUserId, refundId, memo }) {
  const { rows } = await client.query(`SELECT * FROM pos_refunds WHERE organization_id=$1 AND id=$2 FOR UPDATE`, [orgId, refundId]);
  const refund = rows[0];
  if (!refund || refund.status !== 'approved') throw new AppError(404, 'Refund not found or cannot be posted');
  const sale = await lockSale({ client, orgId, saleId: refund.sale_id });
  await assertRefundFitsSale({ client, orgId, sale, amount: refund.amount, exceptRefundId: refund.id });
  const journalId = sale.posted_journal_entry_id ? await postRefundJournal({ client, orgId, actorUserId, sale, refund, memo }) : null;

  const { rows: updated } = await client.query(`UPDATE pos_refunds SET status='posted', updated_at=now() WHERE organization_id=$1 AND id=$2 RETURNING *`, [orgId, refund.id]);
  await client.query(
    `UPDATE pos_sales s
        SET status=CASE WHEN r.amount >= s.total_amount THEN 'refunded' WHEN s.status IN ('returned','refunded') THEN s.status ELSE 'partially_refunded' END, updated_at=now()
       FROM (SELECT COALESCE(SUM(amount),0) AS amount FROM pos_refunds WHERE organization_id=$1 AND sale_id=$2 AND status='posted') r
      WHERE s.organization_id=$1 AND s.id=$2`,
    [orgId, sale.id]
  );
  return { ...updated[0], posted: true, journalId };
}

/**
 * Puts restocked goods back at the cost they were sold at, and takes the tax on
 * returned goods off output tax. The tax goes through sales returns, where the
 * refund is charged in full, so that account ends up net of tax in either order.
 */
async function postReturnJournal({ client, orgId, actorUserId, returnId, returnNo }) {
  const { rows } = await client.query(
    `SELECT COALESCE((SELECT SUM(tax_amount) FROM pos_return_line_taxes WHERE organization_id=$1 AND return_id=$2 AND COALESCE(tax_type,'')<>'WITHHOLDING'),0) AS tax,
            COALESCE((SELECT SUM(ROUND(rl.quantity * sl.cogs_amount / sl.quantity, 2)) FROM pos_return_lines rl JOIN pos_sale_lines sl ON sl.id=rl.sale_line_id
                       WHERE rl.organization_id=$1 AND rl.return_id=$2 AND rl.restock_action='restock'),0) AS cost,
            CURRENT_DATE::text AS today`,
    [orgId, returnId]
  );
  const { tax, cost, today } = rows[0];
  if (D(tax).lte(0) && D(cost).lte(0)) return null;

  const profile = await getPostingProfile(client, orgId);
  const lines = [];
  if (D(tax).gt(0)) {
    const { rows: settings } = await client.query(`SELECT output_tax_account_id FROM tax_settings WHERE organization_id=$1`, [orgId]);
    if (!settings[0]?.output_tax_account_id) throw new AppError(409, 'Output tax account is not configured');
    lines.push({ accountId: settings[0].output_tax_account_id, debit: money(tax), credit: '0.00', description: `POS return tax ${returnNo}` });
    lines.push({ accountId: salesReturnsAccount(profile), debit: '0.00', credit: money(tax), description: `POS return tax ${returnNo}` });
  }
  if (D(cost).gt(0)) {
    if (!profile.inventory_account_id || !profile.cogs_account_id) throw new AppError(409, 'POS accounting profile missing COGS/inventory accounts');
    lines.push({ accountId: profile.inventory_account_id, debit: money(cost), credit: '0.00', description: `POS return to stock ${returnNo}` });
    lines.push({ accountId: profile.cogs_account_id, debit: '0.00', credit: money(cost), description: `POS return COGS ${returnNo}` });
  }
  const period = await periodIF.findOpenPeriodForDate({ orgId, date: today, client });
  const posted = await journalIF.postJournal({ orgId, actorUserId, client, withoutJournalApproval: true, creatorMayPost: true, payload: { periodId: period.id, entryDate: today, memo: `POS return ${returnNo}`, idempotencyKey: `POS:RETURN:${returnId}:RECEIVE`, lines } });
  await client.query(`UPDATE pos_return_authorizations SET metadata=metadata || jsonb_build_object('journalEntryId', $3::text) WHERE organization_id=$1 AND id=$2`, [orgId, returnId, posted.journalId]);
  return posted.journalId;
}

/** Once a sale is in the ledger, records the returns and refunds that were waiting for it. */
async function postWaitingEntries({ client, orgId, actorUserId, sale }) {
  const { rows: returns } = await client.query(
    `SELECT id, return_no FROM pos_return_authorizations WHERE organization_id=$1 AND sale_id=$2 AND status='received' AND metadata->>'journalEntryId' IS NULL ORDER BY received_at`,
    [orgId, sale.id]
  );
  for (const row of returns) await postReturnJournal({ client, orgId, actorUserId, returnId: row.id, returnNo: row.return_no });
  const { rows: refunds } = await client.query(
    `SELECT * FROM pos_refunds WHERE organization_id=$1 AND sale_id=$2 AND status='posted' AND refund_journal_entry_id IS NULL ORDER BY created_at`,
    [orgId, sale.id]
  );
  for (const refund of refunds) await postRefundJournal({ client, orgId, actorUserId, sale, refund });
}

module.exports = { getPostingProfile, netReceipts, refundableAmount, lockSale, insertRefund, payRefund, postReturnJournal, postWaitingEntries };
