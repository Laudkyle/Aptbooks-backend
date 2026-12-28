const { bootstrapTenant, destroyTenant, auth, request, app, pool, suffix } = require('./helpers/accountingTestContext');
const commerce = require('../modules/commerce/commerce.service');

const API = '/modules/transactions';
let ctx;
const accounts = {};
const tax = {};
let customerId;
let vendorId;

const post = (path, body = {}) => auth(request(app).post(`${API}${path}`), ctx).set('Idempotency-Key', suffix()).send(body);

async function insert(table, values) {
  const keys = Object.keys(values);
  const { rows } = await pool.query(
    `INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`,
    Object.values(values)
  );
  return rows[0];
}

async function addAccount(name, typeCode) {
  const { rows } = await pool.query(
    `INSERT INTO chart_of_accounts(organization_id, code, name, account_type_id)
     SELECT $1, $2, $2, id FROM account_types WHERE code=$3 RETURNING id`,
    [ctx.orgId, `T-${name}`, typeCode]
  );
  accounts[name] = rows[0].id;
}

/** Creates a document and takes it through approval to its final state. */
async function complete(path, body, action = 'post') {
  const created = await post(path, body);
  if (created.status !== 201) throw new Error(`${path}: ${created.status} ${JSON.stringify(created.body)}`);
  const id = created.body.id ?? created.body.document?.id ?? created.body.data?.id;
  await post(`${path}/${id}/submit-for-approval`);
  await post(`${path}/${id}/approve`, { comment: 'ok' });
  const finished = await post(`${path}/${id}/${action}`);
  if (finished.status !== 200) throw new Error(`${path} ${action}: ${finished.status} ${JSON.stringify(finished.body)}`);
  return id;
}

/** Net effect of a journal per account name: debits are positive, credits negative. */
async function effect(journalId) {
  const names = Object.fromEntries(Object.entries({ ...accounts, cash: ctx.cashAccountId }).map(([name, id]) => [id, name]));
  const { rows } = await pool.query(`SELECT account_id, SUM(debit-credit)::float AS net FROM journal_entry_lines WHERE journal_entry_id=$1 GROUP BY account_id`, [journalId]);
  return Object.fromEntries(rows.map((row) => [names[row.account_id], row.net]));
}
async function effectOf(id) {
  const { rows } = await pool.query(`SELECT journal_entry_id FROM operational_documents WHERE id=$1`, [id]);
  return effect(rows[0].journal_entry_id);
}

const line = (account, taxCodeId) => ({ description: 'Paper', quantity: '1', unitPrice: '100.00', accountId: accounts[account], taxCodeId });

beforeAll(async () => {
  ctx = await bootstrapTenant();
  for (const [name, type] of [['receivable', 'ASSET'], ['payable', 'LIABILITY'], ['advance', 'LIABILITY'], ['clearing', 'LIABILITY'], ['inputTax', 'ASSET'], ['outputTax', 'LIABILITY'],
    ['whtPayable', 'LIABILITY'], ['whtReceivable', 'ASSET'], ['cost', 'EXPENSE'], ['sales', 'REVENUE'], ['salesReturns', 'REVENUE'], ['discounts', 'EXPENSE'], ['cogs', 'EXPENSE'], ['stock', 'ASSET']]) {
    await addAccount(name, type);
  }
  customerId = (await insert('business_partners', { organization_id: ctx.orgId, type: 'customer', name: 'Buyer', default_receivable_account_id: accounts.receivable })).id;
  vendorId = (await insert('business_partners', { organization_id: ctx.orgId, type: 'vendor', name: 'Supplier', default_payable_account_id: accounts.payable })).id;
  await pool.query(
    `INSERT INTO tax_settings(organization_id, input_tax_account_id, output_tax_account_id, withholding_tax_payable_account_id, withholding_tax_receivable_account_id) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT (organization_id) DO UPDATE SET input_tax_account_id=$2, output_tax_account_id=$3, withholding_tax_payable_account_id=$4, withholding_tax_receivable_account_id=$5`,
    [ctx.orgId, accounts.inputTax, accounts.outputTax, accounts.whtPayable, accounts.whtReceivable]
  );
  const code = (name, extra) => insert('tax_codes', { organization_id: ctx.orgId, code: name, name, tax_type: 'VAT', rate: '15', direction: 'both', status: 'active', ...extra });
  tax.vat = (await code('T-VAT')).id;
  tax.halfVat = (await code('T-HALF', { recoverable_percent: '0.5' })).id;
  tax.wht = (await code('T-WHT', { tax_type: 'WITHHOLDING', rate: '5', direction: 'withholding' })).id;
}, 120000);
afterAll(async () => { await destroyTenant(ctx); await pool.end(); });

test('a customer advance brings cash in; vendor and staff advances pay it out', async () => {
  const body = (advanceType, partner) => ({ date: ctx.entryDate, advanceType, ...partner, cashAccountId: ctx.cashAccountId, primaryAccountId: accounts.advance, amountTotal: '80.00', lines: [] });
  expect(await effectOf(await complete('/advances', body('customer', { partnerId: customerId })))).toEqual({ cash: 80, advance: -80 });
  expect(await effectOf(await complete('/advances', body('vendor', { partnerId: vendorId })))).toEqual({ cash: -80, advance: 80 });
  const employee = await insert('hr_employees', { organization_id: ctx.orgId, employee_no: 'E1', first_name: 'Ama', last_name: 'Mensah', hire_date: ctx.entryDate, status: 'active' });
  const options = await auth(request(app).get('/modules/hr/employees/options'), ctx);
  expect(options.body).toEqual([{ id: employee.id, employee_no: 'E1', first_name: 'Ama', last_name: 'Mensah' }]);
  expect(await effectOf(await complete('/advances', body('staff', { employeeId: employee.id })))).toEqual({ cash: -80, advance: 80 });
  expect((await post('/advances', body('customer', { partnerId: vendorId }))).status).toBe(400);
});

test('expenses and petty cash split tax the way bills do', async () => {
  const body = (taxCodeId) => ({ date: ctx.entryDate, cashAccountId: ctx.cashAccountId, primaryAccountId: ctx.cashAccountId, lines: [line('cost', taxCodeId)] });
  expect(await effectOf(await complete('/expenses', body(tax.vat)))).toEqual({ cost: 100, inputTax: 15, cash: -115 });
  expect(await effectOf(await complete('/expenses', body(tax.halfVat)))).toEqual({ cost: 107.5, inputTax: 7.5, cash: -115 });
  expect(await effectOf(await complete('/petty-cash', body(tax.wht)))).toEqual({ cost: 100, whtPayable: -5, cash: -95 });
});

test('returns reverse the sale or purchase, on the right side of tax', async () => {
  const body = (returnType, partnerId, account, taxCodeId = tax.vat) => ({ date: ctx.entryDate, returnType, partnerId, lines: [line(account, taxCodeId)] });
  const sale = await complete('/returns', body('sales_return', customerId, 'sales'));
  expect(await effectOf(sale)).toEqual({ sales: 100, outputTax: 15, receivable: -115 });
  const { rows } = await pool.query(`SELECT direction, sign_factor::int FROM tax_ledger_entries WHERE source_id=$1`, [sale]);
  expect(rows).toEqual([{ direction: 'output', sign_factor: -1 }]);
  expect(await effectOf(await complete('/returns', body('sales_return', customerId, 'sales', tax.wht)))).toEqual({ sales: 100, whtReceivable: -5, receivable: -95 });
  expect(await effectOf(await complete('/returns', body('purchase_return', vendorId, 'cost')))).toEqual({ payable: 115, inputTax: -15, cost: -100 });
});

test('a taxed goods receipt posts at cost before tax', async () => {
  const id = await complete('/goods-receipts', { date: ctx.entryDate, partnerId: vendorId, primaryAccountId: accounts.clearing, lines: [line('stock', tax.vat)] });
  expect(await effectOf(id)).toEqual({ stock: 100, clearing: -100 });
});

test('a posted receipt can move between invoices, but not change its discount or total', async () => {
  const invoice = () => complete('/invoices', { customerId, invoiceDate: ctx.entryDate, dueDate: ctx.entryDate, lines: [{ description: 'Paper', quantity: '1', unitPrice: '60.00', revenueAccountId: accounts.sales }] }, 'issue');
  const [first, second] = [await invoice(), await invoice()];
  const receipt = await complete('/customer-receipts', { customerId, receiptDate: ctx.entryDate, cashAccountId: ctx.cashAccountId, amountTotal: '60.00', allocations: [{ invoiceId: first, amountApplied: '60.00' }] });
  const statuses = async () => (await pool.query(`SELECT status FROM invoices WHERE id=ANY($1::uuid[]) ORDER BY id=$2 DESC`, [[first, second], first])).rows.map((r) => r.status);
  expect(await statuses()).toEqual(['paid', 'issued']);

  const move = (allocations) => post(`/customer-receipts/${receipt}/reallocate`, { allocations });
  expect((await move([{ invoiceId: first, amountApplied: '20.00' }, { invoiceId: second, amountApplied: '40.00' }])).status).toBe(200);
  expect(await statuses()).toEqual(['issued', 'issued']);
  expect((await move([{ invoiceId: second, amountApplied: '60.00' }])).status).toBe(200);
  expect(await statuses()).toEqual(['issued', 'paid']);
  expect((await move([{ invoiceId: second, amountApplied: '50.00' }])).status).toBe(409);
});

describe('point of sale', () => {
  let itemId;
  let shiftId;
  let warehouseId;
  let methodId;
  const refundJournal = async (id) => (await pool.query(`SELECT refund_journal_entry_id AS id FROM pos_refunds WHERE id=$1`, [id])).rows[0].id;
  const sell = (extra = {}, paid = '115.00') => commerce.createSale({
    orgId: ctx.orgId, actorUserId: ctx.userId,
    payload: { shiftId, saleDate: ctx.entryDate, lines: [{ itemId, quantity: '2', unitPrice: '50.00', taxCodeId: tax.vat, ...extra }], payments: [{ paymentMethodId: methodId, amount: paid }] },
  });
  const run = (fn, args) => commerce[fn]({ orgId: ctx.orgId, actorUserId: ctx.userId, payload: {}, ...args });

  beforeAll(async () => {
    const org = { organization_id: ctx.orgId };
    warehouseId = (await insert('warehouses', { ...org, code: 'W1', name: 'Main' })).id;
    const category = await insert('item_categories', { ...org, code: 'C1', name: 'Goods', inventory_account_id: accounts.stock, cogs_account_id: accounts.cogs, adjustment_account_id: accounts.cost, clearing_account_id: accounts.clearing });
    const { rows: units } = await pool.query(`SELECT id FROM item_units WHERE organization_id=$1 LIMIT 1`, [ctx.orgId]);
    const unitId = units[0]?.id ?? (await insert('item_units', { ...org, code: 'EA', name: 'Each' })).id;
    itemId = (await insert('inventory_items', { ...org, sku: 'S1', name: 'Pen', category_id: category.id, unit_id: unitId })).id;
    await insert('inventory_balances', { ...org, warehouse_id: warehouseId, item_id: itemId, qty_on_hand: '100', avg_unit_cost: '10' });
    const { rows: methods } = await pool.query(`SELECT id FROM payment_methods WHERE organization_id=$1 AND UPPER(code)='CASH'`, [ctx.orgId]);
    methodId = methods[0]?.id ?? (await insert('payment_methods', { ...org, code: 'CASH', name: 'Cash' })).id;
    await insert('pos_accounting_profiles', { ...org, name: 'Default', is_default: true, default_cash_account_id: ctx.cashAccountId, sales_revenue_account_id: accounts.sales, discount_account_id: accounts.discounts,
      sales_returns_account_id: accounts.salesReturns, cogs_account_id: accounts.cogs, inventory_account_id: accounts.stock });
    const store = await insert('pos_stores', { ...org, code: 'S1', name: 'Shop', warehouse_id: warehouseId });
    const register = await insert('pos_registers', { ...org, store_id: store.id, code: 'R1', name: 'Till' });
    shiftId = (await insert('pos_shifts', { ...org, store_id: store.id, register_id: register.id, status: 'open', opening_cash_amount: '0' })).id;
  });

  test('sales with a discount or change given post what was really received', async () => {
    const discounted = await sell({ discountAmount: '20.00' }, '92.00');
    expect(await effect((await run('postSale', { saleId: discounted.id })).journalId)).toEqual({ cash: 92, discounts: 20, sales: -100, outputTax: -12, cogs: 20, stock: -20 });
    const withChange = await sell({}, '120.00');
    expect(await effect((await run('postSale', { saleId: withChange.id })).journalId)).toEqual({ cash: 115, sales: -100, outputTax: -15, cogs: 20, stock: -20 });
    expect(Number((await run('shiftSummary', { shiftId })).cashSales)).toBe(207);
  });

  test('a return and its refund undo the sale in the ledger', async () => {
    const sale = await sell();
    await run('postSale', { saleId: sale.id });
    const ret = await run('createReturn', { payload: { saleId: sale.id, lines: [{ itemId, quantity: '1', refundAmount: '57.50' }] } });
    await run('approveReturn', { returnId: ret.id });
    await run('receiveReturn', { returnId: ret.id });
    const { rows } = await pool.query(`SELECT metadata->>'journalEntryId' AS id FROM pos_return_authorizations WHERE id=$1`, [ret.id]);
    expect(await effect(rows[0].id)).toEqual({ outputTax: 7.5, salesReturns: -7.5, stock: 10, cogs: -10 });

    const refund = await run('createRefund', { payload: { saleId: sale.id, amount: '57.50' } });
    await run('approveRefund', { refundId: refund.id });
    expect((await run('postRefund', { refundId: refund.id })).status).toBe('posted');
    expect(await effect(await refundJournal(refund.id))).toEqual({ cash: -57.5, salesReturns: 57.5 });
    await expect(run('createRefund', { payload: { saleId: sale.id, amount: '57.51' } })).rejects.toMatchObject({ status: 409 });
  });

  test('a sale refunded before it was posted can still be posted', async () => {
    const sale = await sell();
    const refund = await run('refundSale', { saleId: sale.id });
    expect(await refundJournal(refund.id)).toBeNull();
    expect((await run('postSale', { saleId: sale.id })).journalId).toBeTruthy();
    expect(await effect(await refundJournal(refund.id))).toEqual({ cash: -115, salesReturns: 115 });
    const { rows } = await pool.query(`SELECT status FROM pos_sales WHERE id=$1`, [sale.id]);
    expect(rows[0].status).toBe('refunded');
  });

  test('refunding a fulfilled order pays back what is left of its sale', async () => {
    const order = await run('createOrder', { payload: { orderDate: ctx.entryDate, lines: [{ itemId, quantity: '2', unitPrice: '50.00', taxCodeId: tax.vat }] } });
    await run('markOrderPaid', { orderId: order.id });
    const { saleId } = await run('fulfillOrderToSale', { orderId: order.id, payload: { shiftId, payments: [{ paymentMethodId: methodId, amount: '115.00' }] } });
    await run('postSale', { saleId });
    const partial = await run('createRefund', { payload: { saleId, amount: '15.00' } });
    await run('approveRefund', { refundId: partial.id });
    await run('postRefund', { refundId: partial.id });

    expect((await run('refundOrder', { orderId: order.id })).status).toBe('refunded');
    const { rows } = await pool.query(`SELECT id, amount::float AS amount, status FROM pos_refunds WHERE sale_id=$1 AND id<>$2`, [saleId, partial.id]);
    expect(rows).toMatchObject([{ amount: 100, status: 'posted' }]);
    expect(await effect(await refundJournal(rows[0].id))).toEqual({ cash: -100, salesReturns: 100 });
    await expect(run('refundOrder', { orderId: order.id })).rejects.toMatchObject({ status: 404 });
  });
});

describe('entries the app makes itself, with journal approval on', () => {
  const transfers = require('../modules/banking/treasury/bank-transfers/bankTransfers.service');
  const paymentRuns = require('../modules/banking/treasury/payment-runs/paymentRuns.service');
  const cheques = require('../modules/banking/treasury/cheques/cheques.service');
  const assets = require('../modules/assets/fixed-assets/fixedAssets.service');
  const depreciation = require('../modules/assets/depreciation/depreciation.service');
  const journalIF = require('../interfaces/journalPosting.interface');
  let bank;
  let otherBank;

  beforeAll(async () => {
    const org = { organization_id: ctx.orgId };
    await addAccount('otherBank', 'ASSET');
    bank = await insert('bank_accounts', { ...org, code: 'B1', name: 'Main bank', currency_code: 'GHS', gl_account_id: ctx.cashAccountId });
    otherBank = await insert('bank_accounts', { ...org, code: 'B2', name: 'Second bank', currency_code: 'GHS', gl_account_id: accounts.otherBank });
    // One test user plays every role; the treasury controls themselves are not under test.
    await insert('treasury_controls', { ...org, enforce_maker_checker: false, require_execution_by_different_user: false });
  });

  test('a bank transfer posts', async () => {
    const row = await transfers.create(ctx.orgId, ctx.userId, { fromBankAccountId: bank.id, toBankAccountId: otherBank.id, transferDate: ctx.entryDate, amount: '40.00' });
    await transfers.submit(ctx.orgId, row.id, ctx.userId);
    await expect(transfers.post(ctx.orgId, row.id, ctx.userId)).rejects.toMatchObject({ status: 409 });
    await transfers.approve(ctx.orgId, row.id, ctx.userId);
    expect(await effect((await transfers.post(ctx.orgId, row.id, ctx.userId)).journal_entry_id)).toEqual({ cash: -40, otherBank: 40 });
  });

  test('a payment run posts', async () => {
    const row = await paymentRuns.create(ctx.orgId, ctx.userId, { bankAccountId: bank.id, executionDate: ctx.entryDate });
    await paymentRuns.addLines(ctx.orgId, row.id, { lines: [{ offsetAccountId: accounts.cost, amount: '25.00' }] });
    await paymentRuns.submit(ctx.orgId, row.id, ctx.userId);
    await paymentRuns.approve(ctx.orgId, row.id, ctx.userId);
    expect(await effect((await paymentRuns.execute(ctx.orgId, row.id, ctx.userId)).journal_entry_id)).toEqual({ cash: -25, cost: 25 });
  });

  test('a cheque posts when issued', async () => {
    const row = await cheques.createLeaf(ctx.orgId, ctx.userId, { bankAccountId: bank.id, chequeNo: '0001', amount: '30.00' });
    const issued = await cheques.issue(ctx.orgId, row.id, ctx.userId, { issueDate: ctx.entryDate, payeeName: 'Payee', amount: '30.00', postOnIssue: true, offsetAccountId: accounts.cost });
    expect(await effect(issued.journal_entry_id)).toEqual({ cash: -30, cost: 30 });
  });

  test('buying an asset and depreciating it both post', async () => {
    const org = { organization_id: ctx.orgId };
    for (const [name, type] of [['equipment', 'ASSET'], ['depreciated', 'ASSET'], ['depreciation', 'EXPENSE']]) await addAccount(name, type);
    const category = await insert('asset_categories', { ...org, code: 'A1', name: 'Equipment', asset_account_id: accounts.equipment, accum_depr_account_id: accounts.depreciated, depr_expense_account_id: accounts.depreciation });
    const asset = await insert('fixed_assets', { ...org, category_id: category.id, code: 'FA1', name: 'Printer', status: 'draft', acquisition_date: ctx.entryDate, cost: '500' });
    const { journalId } = await assets.acquireAsset({ orgId: ctx.orgId, actorUserId: ctx.userId, assetId: asset.id, payload: { periodId: ctx.periodId, entryDate: ctx.entryDate, fundingAccountId: ctx.cashAccountId } });
    expect(await effect(journalId)).toEqual({ cash: -500, equipment: 500 });

    await insert('asset_depreciation_schedules', { ...org, asset_id: asset.id, useful_life_months: 10, depreciation_start_date: ctx.entryDate, effective_start_date: ctx.entryDate, basis_amount: '500', residual_value: '0' });
    // The asset's ten months end inside this period, so all of its cost is written off.
    const run = await depreciation.runPeriodEndDepreciation({ orgId: ctx.orgId, actorUserId: ctx.userId, periodId: ctx.periodId });
    expect(await effect(run.journalId)).toEqual({ depreciation: 500, depreciated: -500 });
  });

  test('a journal typed in by hand still needs approval, whatever the request says', async () => {
    const lines = [{ accountId: ctx.cashAccountId, debit: '10.00' }, { accountId: accounts.sales, credit: '10.00' }];
    const payload = { periodId: ctx.periodId, entryDate: ctx.entryDate, memo: 'By hand', typeCode: 'GENERAL', lines, withoutJournalApproval: true };
    await expect(journalIF.postJournal({ orgId: ctx.orgId, actorUserId: ctx.userId, payload })).rejects.toMatchObject({ status: 409 });
    const draft = await journalIF.createDraftJournal({ orgId: ctx.orgId, actorUserId: ctx.userId, payload });
    const refused = await auth(request(app).post(`/core/accounting/journals/${draft.journalId}/post`), ctx).set('Idempotency-Key', suffix()).send({});
    expect({ status: refused.status, body: JSON.stringify(refused.body) }).toMatchObject({ status: 409, body: expect.stringContaining('requires approval') });
  });

  test('revaluing and impairing an asset follows IAS 16 and IAS 36', async () => {
    const org = { organization_id: ctx.orgId };
    for (const [name, type] of [['land', 'ASSET'], ['surplus', 'EQUITY'], ['valueLoss', 'EXPENSE'], ['impairment', 'EXPENSE']]) await addAccount(name, type);
    const category = await insert('asset_categories', { ...org, code: 'A2', name: 'Land', asset_account_id: accounts.land, accum_depr_account_id: accounts.land, depr_expense_account_id: accounts.cost });
    const asset = await insert('fixed_assets', { ...org, category_id: category.id, code: 'FA2', name: 'Plot', status: 'active', acquisition_date: ctx.entryDate, cost: '1000' });
    let day = 1;
    const base = () => ({ orgId: ctx.orgId, actorUserId: ctx.userId, assetId: asset.id, payload: { periodId: ctx.periodId, entryDate: `${ctx.entryDate.slice(0, 8)}${String(day++).padStart(2, '0')}` } });
    const revalue = async (newValue, extra = { revaluationProfitLossAccountId: accounts.valueLoss }) => {
      const args = base();
      Object.assign(args.payload, { newValue, revaluationReserveAccountId: accounts.surplus, ...extra });
      return effect((await assets.revalueAsset(args)).journalId);
    };
    const impair = async (impairmentAmount) => {
      const args = base();
      Object.assign(args.payload, { impairmentAmount, impairmentLossAccountId: accounts.impairment });
      return effect((await assets.impairAsset(args)).journalId);
    };
    expect(await revalue('1200.00')).toEqual({ land: 200, surplus: -200 });
    await expect(revalue('900.00', {})).rejects.toMatchObject({ status: 422 });
    expect(await revalue('900.00')).toEqual({ land: -300, surplus: 200, valueLoss: 100 });
    expect(await revalue('1150.00')).toEqual({ land: 250, valueLoss: -100, surplus: -150 });
    expect(await impair('200.00')).toEqual({ land: -200, surplus: 150, impairment: 50 });
  });

  test('a tax adjustment is sent for approval, then posts once approved', async () => {
    const taxService = require('../core/accounting/tax/tax.service');
    const { rows: [column] } = await pool.query(`SELECT COUNT(*)::int AS n FROM tax_settings WHERE organization_id=$1`, [ctx.orgId]);
    if (!column.n) await insert('tax_settings', { organization_id: ctx.orgId, output_tax_account_id: accounts.outputTax });
    const adjustment = await insert('tax_adjustments', { organization_id: ctx.orgId, adjustment_date: ctx.entryDate, direction: 'output', tax_type: 'VAT', description: 'Correction', amount: '12.00', counter_account_id: accounts.cost, status: 'draft' });
    const submit = () => taxService.postTaxAdjustment({ orgId: ctx.orgId, actorUserId: ctx.userId, adjustmentId: adjustment.id });
    const refusal = await submit().catch((error) => error);
    expect(refusal).toMatchObject({ status: 409, code: 'journal_approval_pending' });
    await expect(submit()).rejects.toMatchObject({ code: 'journal_approval_pending' });
    const { rows: [waiting] } = await pool.query(`SELECT id, status FROM journal_entries WHERE organization_id=$1 AND idempotency_key=$2`, [ctx.orgId, `tax-adjustment:${adjustment.id}:post`]);
    expect(waiting.status).toBe('submitted');
    await journalIF.approveSubmittedJournal({ orgId: ctx.orgId, journalId: waiting.id, actorUserId: ctx.userId });
    await submit();
    const { rows: [posted] } = await pool.query(`SELECT status, journal_entry_id FROM tax_adjustments WHERE id=$1`, [adjustment.id]);
    expect(posted).toEqual({ status: 'posted', journal_entry_id: waiting.id });
    expect(await effect(waiting.id)).toEqual({ cost: 12, outputTax: -12 });
  });

  test('a recurring journal is sent for approval in the name of whoever set it up', async () => {
    const recurring = require('../modules/automation/recurring-transactions/recurringTransactions.service');
    const lines = [{ accountId: accounts.cost, debit: '9.00', description: 'Rent' }, { accountId: ctx.cashAccountId, credit: '9.00', description: 'Rent' }];
    const { data: def } = await recurring.create(ctx.orgId, ctx.userId, { code: 'R1', name: 'Rent', scheduleType: 'monthly', startDate: ctx.entryDate, autoPost: true, journalPayload: { memo: 'Rent', lines } });
    const { data } = await recurring.runNow(ctx.orgId, null, def.id, { runDate: ctx.entryDate });
    expect(data.run.status).toBe('drafted');
    const { rows: [journal] } = await pool.query(`SELECT status, created_by FROM journal_entries WHERE id=$1`, [data.run.journal_entry_id]);
    expect(journal).toEqual({ status: 'submitted', created_by: ctx.userId });
  });

  test('an allocation posts once someone other than its preparer approves it', async () => {
    const allocations = require('../reporting/allocations/allocations.service');
    const org = { organization_id: ctx.orgId };
    const clerk = (await pool.query(`INSERT INTO users(organization_id, email, password_hash, full_name) VALUES($1,$2,'x','Clerk') RETURNING id`, [ctx.orgId, `clerk-${suffix()}@aptbooks.local`])).rows[0].id;
    await pool.query(`UPDATE document_workflow_statics SET allow_self_approval=FALSE, creator_can_approve=FALSE WHERE organization_id=$1`, [ctx.orgId]);
    const base = await insert('allocation_bases', { ...org, code: 'AB1', name: 'Base', basis_type: 'custom' });
    const rule = await insert('allocation_rules', { ...org, code: 'AR1', name: 'Rule', allocation_base_id: base.id, source_account_id: accounts.cost, target_dimension: 'custom' });
    const row = await insert('cost_allocations', { ...org, rule_id: rule.id, period_id: ctx.periodId, payload_json: { base_amount: '20.00', computed_by: clerk } });
    await insert('cost_allocation_lines', { ...org, allocation_id: row.id, rule_id: rule.id, period_id: ctx.periodId, line_no: 1, to_account_id: accounts.valueLoss, amount: '20.00', weight: '1' });
    const args = { orgId: ctx.orgId, allocationId: row.id, entryDate: ctx.entryDate };
    await expect(allocations.approveAllocation({ ...args, actorUserId: clerk })).rejects.toMatchObject({ status: 403 });
    await allocations.approveAllocation({ ...args, actorUserId: ctx.userId });
    const { journalEntryId } = await allocations.postAllocation({ ...args, actorUserId: clerk });
    expect((await allocations.postAllocation({ ...args, actorUserId: clerk })).journalEntryId).toBe(journalEntryId);
    expect(await effect(journalEntryId)).toEqual({ valueLoss: 20, cost: -20 });
  });

  test('a cashier who is not an admin can post a transfer, but not a journal of their own', async () => {
    await pool.query(`UPDATE document_workflow_statics SET creator_can_post=FALSE WHERE organization_id=$1`, [ctx.orgId]);
    const clerk = (await pool.query(`INSERT INTO users(organization_id, email, password_hash, full_name) VALUES($1,$2,'x','Clerk') RETURNING id`, [ctx.orgId, `clerk-${suffix()}@aptbooks.local`])).rows[0].id;
    const row = await transfers.create(ctx.orgId, clerk, { fromBankAccountId: bank.id, toBankAccountId: otherBank.id, transferDate: ctx.entryDate, amount: '5.00' });
    await transfers.submit(ctx.orgId, row.id, clerk);
    await transfers.approve(ctx.orgId, row.id, ctx.userId);
    expect((await transfers.post(ctx.orgId, row.id, clerk)).status).toBe('posted');

    const lines = [{ accountId: accounts.cost, debit: '3.00', description: 'x' }, { accountId: ctx.cashAccountId, credit: '3.00', description: 'x' }];
    const own = await journalIF.createDraftJournal({ orgId: ctx.orgId, actorUserId: clerk, payload: { periodId: ctx.periodId, entryDate: ctx.entryDate, memo: 'Own', lines } });
    await journalIF.submitDraftJournal({ orgId: ctx.orgId, journalId: own.journalId, actorUserId: clerk });
    await journalIF.approveSubmittedJournal({ orgId: ctx.orgId, journalId: own.journalId, actorUserId: ctx.userId });
    await expect(journalIF.postDraftJournal({ orgId: ctx.orgId, journalId: own.journalId, actorUserId: clerk })).rejects.toMatchObject({ status: 403 });
    expect((await journalIF.postDraftJournal({ orgId: ctx.orgId, journalId: own.journalId, actorUserId: ctx.userId })).journalId).toBeTruthy();
  });
});
