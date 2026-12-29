/**
 * Date columns come back from the database as Date objects. These records compare or
 * count days with them, and each of these used to go wrong because of it.
 */
const { computeBaseSalaryForPeriod } = require('../modules/hr/payroll/ghana/ghanaPayroll');
const { bootstrapTenant, destroyTenant, pool, send } = require('./helpers/journalRequests');

let ctx;
beforeAll(async () => { ctx = await bootstrapTenant(); });
afterAll(async () => { await destroyTenant(ctx); await pool.end(); });

function ok(reply) {
  if (reply.status >= 300) throw new Error(`${reply.status}: ${JSON.stringify(reply.body)}`);
  return reply.body;
}

test('a cheque clears on or after its issue date, not before', async () => {
  const { rows: [bank] } = await pool.query(
    `INSERT INTO bank_accounts(organization_id, code, name, currency_code, gl_account_id)
     VALUES($1,'B1','Bank','GHS',$2) RETURNING id`, [ctx.orgId, ctx.cashAccountId]);
  const cheque = ok(await send(ctx, 'post', '/modules/banking/treasury/cheques', {
    bankAccountId: bank.id, chequeNo: '000001', payeeName: 'Payee', amount: '50.00', currencyCode: 'GHS', issueDate: ctx.entryDate,
  }));
  const id = cheque.id || cheque.data.id;
  // Someone else has to issue a cheque than the person who recorded it.
  await pool.query('UPDATE cheques SET created_by_user_id=NULL WHERE id=$1', [id]);
  ok(await send(ctx, 'post', `/modules/banking/treasury/cheques/${id}/issue`, {
    issueDate: ctx.entryDate, postOnIssue: true, offsetAccountId: ctx.expenseAccountId,
  }));
  const early = await send(ctx, 'post', `/modules/banking/treasury/cheques/${id}/clear`, { clearedDate: '2000-01-01' });
  expect(early.status).toBe(422);
  const cleared = ok(await send(ctx, 'post', `/modules/banking/treasury/cheques/${id}/clear`, { clearedDate: ctx.entryDate }));
  expect((cleared.data || cleared).status).toBe('cleared');
});

test('an asset first used during the year gets a capital allowance', async () => {
  const { rows: [assetClass] } = await pool.query(
    `SELECT id FROM ghana_tax_asset_classes WHERE status='active' AND NOT useful_life_required AND rate > 0 ORDER BY code LIMIT 1`);
  ok(await send(ctx, 'post', '/core/accounting/tax/ghana/capital-allowances/assets', {
    assetClassId: assetClass.id, taxAssetCode: 'T1', description: 'Laptop', firstUseDate: '2026-07-01', taxCost: '1000.00',
  }));
  const run = ok(await send(ctx, 'post', '/core/accounting/tax/ghana/capital-allowances/runs', {
    taxYear: 2026, basisPeriodStart: '2026-01-01', basisPeriodEnd: '2026-12-31',
  }));
  const totals = run.data || run;
  expect(Number(totals.total_additions)).toBe(1000);
  expect(Number(totals.total_capital_allowance)).toBeGreaterThan(0);
  const { rows: [line] } = await pool.query('SELECT days_in_basis_period FROM ghana_capital_allowance_run_lines WHERE run_id=$1', [totals.id]);
  expect(line.days_in_basis_period).toBe(184);
});

test('a later accounting policy version can be published', async () => {
  const current = ok(await send(ctx, 'get', '/core/accounting/policy/effective')).data;
  const { moneyScale, exchangeRateScale, inventoryValueScale, roundingMode, taxRoundingScope } = current;
  const reply = await send(ctx, 'post', '/core/accounting/policy/versions', {
    effectiveFrom: '2099-01-01', moneyScale, exchangeRateScale, inventoryValueScale, roundingMode, taxRoundingScope,
  });
  expect(ok(reply).data.version).toBe(2);
});

test('daily pay counts the days of a period read from the database', () => {
  const period = { startDate: new Date(2026, 0, 1), endDate: new Date(2026, 0, 31) };
  expect(computeBaseSalaryForPeriod({ amount: 10, frequency: 'daily', ...period })).toBe('310.00');
});
