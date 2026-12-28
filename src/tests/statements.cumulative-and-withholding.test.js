const test = require('node:test');
const assert = require('node:assert/strict');

const { computeLineAmounts } = require('../reporting/financial-statements/statementMath');
const { summarizeLineTaxDetails } = require('../shared/tax/posting');
const { suggestCategory } = require('../reporting/config/cashFlowRules');
const { getDocumentable } = require('../workflow/documents/documentable.registry');

const withheld = [{
  id: 'line-1',
  taxDetails: [{ taxAmount: '75.00', taxType: 'WITHHOLDING', direction: 'withholding' }]
}];

test('withholding on a purchase is owed to the tax authority, never recoverable', () => {
  const summary = summarizeLineTaxDetails(withheld, { side: 'purchase' });
  assert.equal(summary.exact.withholdingPayable, '75.00');
  assert.equal(summary.exact.withholdingReceivable, '0.00');
  assert.equal(summary.exact.recoverableInputTax, '0.00');
});

test('withholding on a sale is receivable from the customer', () => {
  const summary = summarizeLineTaxDetails(withheld, { side: 'sale' });
  assert.equal(summary.exact.withholdingReceivable, '75.00');
  assert.equal(summary.exact.withholdingPayable, '0.00');
});

test('a balance sheet account line uses the balances it is given', () => {
  const ctx = {};
  const { amount } = computeLineAmounts({
    line: { id: 'cash', line_no: 10, line_type: 'account', is_visible: true },
    lineAccounts: new Map([['cash', [{ account_id: 'a1', normal_balance: 'debit' }]]]),
    tbMap: new Map([['a1', { debit_total: '5000.00', credit_total: '333.31', normal_balance: 'debit' }]]),
    ctx
  });
  assert.equal(amount, '4666.69');
});

test('an unmapped account is placed in a cash flow category by type and name', () => {
  const code = (type, name) => suggestCategory({ type, name }).code;
  assert.equal(code('ASSET', 'Office Equipment'), 'FIXED_ASSETS');
  assert.equal(code('LIABILITY', 'Bank Loan'), 'LOANS');
  assert.equal(code('EXPENSE', 'Salaries and Wages'), 'EMPLOYEES');
  assert.equal(code('LIABILITY', 'VAT Payable'), 'TAXES');
  assert.equal(code('REVENUE', 'Sales'), 'CUSTOMERS');
  assert.equal(code('EXPENSE', 'Rent'), 'SUPPLIERS');
});

test('a payroll run is titled by its pay date, not its record id', () => {
  const title = getDocumentable('payroll_run').title({ id: 'b363e515', pay_date: '2026-11-30' });
  assert.equal(title, 'Payroll Run 2026-11-30');
});
