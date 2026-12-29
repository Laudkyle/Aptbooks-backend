const { bootstrapTenant, destroyTenant, send, pool } = require('./helpers/journalRequests');
const { ledgerTotalsSource, forgetLedgerTotalsCheck } = require('../core/accounting/ledger/ledgerTotals');

const T = '/modules/transactions';
const TAX = '/core/accounting/tax';
const PAGED_LISTS = [
  ...['invoices', 'bills', 'vendor-payments', 'customer-receipts', 'credit-notes', 'debit-notes', 'quotations', 'sales-orders',
    'purchase-requisitions', 'purchase-orders', 'goods-receipts', 'expenses', 'petty-cash', 'advances', 'returns', 'refunds'].map((name) => `${T}/${name}`),
  '/modules/business/partners', '/workflow/documents', '/core/accounting/journals', '/core/accounting/accruals/runs', '/core/accounting/fx/rates',
  '/compliance/ifrs15/contracts', '/compliance/ifrs16/leases',
  '/reporting/projects', '/reporting/forecasts', '/reporting/saved-reports', '/reporting/kpis/definitions', '/reporting/kpis/values',
  '/modules/commerce/pos/sales', '/modules/commerce/orders', '/modules/commerce/returns', '/modules/commerce/refunds',
  ...['documents', 'queue', 'logs'].map((name) => `/modules/integrations/fiscalization/${name}`),
  '/modules/ar/collections/queue', '/modules/ar/collections/cases', '/modules/ar/disputes', '/modules/ar/payment-plans', '/modules/ar/writeoffs',
  ...['statements', 'reconciliations', 'bank-transfers', 'cheques', 'payment-runs', 'approval-batches'].map((name) => `/modules/banking/${name}`),
  `${TAX}/ledger`, `${TAX}/returns`, `${TAX}/partner-profiles`, `${TAX}/withholding/certificates`, `${TAX}/withholding/remittances`,
  `${TAX}/ghana/imported-services`,
  ...['events', 'certificates', 'returns', 'remittances'].map((name) => `${TAX}/ghana/withholding/${name}`),
  '/modules/hr/employees', '/modules/hr/payroll/runs', '/modules/hr/leave/requests',
  ...['items', 'transactions', 'transfers', 'stock-counts', 'reservations', 'traceability/batches', 'traceability/serials'].map((name) => `/modules/inventory/${name}`),
  '/modules/assets/fixed-assets', '/modules/assets/depreciation/schedules',
];

let ctx;
const get = async (path) => {
  const reply = await send(ctx, 'get', path);
  const rows = Array.isArray(reply.body) ? reply.body : ['data', 'items', 'rows'].map((key) => reply.body[key]).find(Array.isArray);
  return { status: reply.status, rows, paging: reply.headers['x-paging'] && JSON.parse(reply.headers['x-paging']) };
};

beforeAll(async () => {
  ctx = await bootstrapTenant();
  const { rows: [customer] } = await pool.query(
    `INSERT INTO business_partners(organization_id, type, name, code, status) VALUES ($1,'customer','Paging Customer','PG-1','active') RETURNING id`, [ctx.orgId]);
  // One date and one creation time for all, so only the unique key can keep the pages apart.
  await pool.query(
    `INSERT INTO invoices(organization_id, customer_id, invoice_no, invoice_date, due_date, status, subtotal, tax_total, total, created_at)
     SELECT $1, $2, 'PGINV-' || lpad(n::text,3,'0'), DATE '2026-01-15', DATE '2026-02-15', CASE WHEN n <= 5 THEN 'issued' ELSE 'draft' END, n, 0, n, TIMESTAMPTZ '2026-01-15'
       FROM generate_series(1,23) n`, [ctx.orgId, customer.id]);
}, 120000);
afterAll(async () => { await destroyTenant(ctx); await pool.end(); });

test.each(PAGED_LISTS)('%s keeps its shape for a page, gives a total, and accepts a search and a status', async (path) => {
  const plain = await get(path);
  expect(plain.status).toBe(200);
  const page = await get(`${path}?page_size=2`);
  expect(page.status).toBe(200);
  expect(Array.isArray(page.rows)).toBe(true);
  expect(page.paging).toMatchObject({ limit: 2, offset: 0 });
  const filtered = await get(`${path}?page_size=2&page_search=no%25such_record&page_status=draft`);
  expect(filtered.status).toBe(200);
  expect(filtered.paging).toMatchObject({ total: 0 });
});

test('pages of a list with equal dates cover every record once', async () => {
  const seen = [];
  for (let offset = 0; offset < 30; offset += 5) {
    const page = await get(`${T}/invoices?page_size=5&page_offset=${offset}`);
    expect(page.paging.total).toBe(23);
    seen.push(...page.rows.map((row) => row.invoice_no));
  }
  expect(seen).toHaveLength(23);
  expect(new Set(seen).size).toBe(23);
});

test('search and status narrow the total, and the counts stay for the whole list', async () => {
  const drafts = await get(`${T}/invoices?page_size=5&page_status=draft`);
  expect(drafts.paging.total).toBe(18);
  expect(drafts.paging.counts).toEqual({ all: 23, draft: 18, issued: 5 });
  const one = await get(`${T}/invoices?page_size=5&page_search=pginv-007`);
  expect(one.rows.map((row) => row.invoice_no)).toEqual(['PGINV-007']);
  // A search is text, not a pattern.
  const wildcard = await get(`${T}/invoices?page_size=5&page_search=PGINV_007`);
  expect(wildcard.paging.total).toBe(0);
});

test('a request without page_size keeps its normal reply, with the open balance of the report', async () => {
  const { rows, paging } = await get(`${T}/invoices`);
  expect(rows).toHaveLength(23);
  expect(paging).toBeUndefined();
  const { rows: open } = await pool.query(`SELECT invoice_id, outstanding FROM reporting_ar_open_items WHERE organization_id=$1`, [ctx.orgId]);
  expect(open).toHaveLength(5);
  for (const item of open) expect(Number(rows.find((row) => row.id === item.invoice_id).outstanding)).toBe(Number(item.outstanding));
  expect(rows.find((row) => row.status === 'draft').outstanding).toBeNull();
});

test('reports use the running totals only while they match the journals', async () => {
  forgetLedgerTotalsCheck(ctx.orgId);
  expect(await ledgerTotalsSource({ orgId: ctx.orgId })).toBe('general_ledger_balances');
  const { rows: [account] } = await pool.query(`SELECT id FROM chart_of_accounts WHERE organization_id=$1 LIMIT 1`, [ctx.orgId]);
  const { rows: [period] } = await pool.query(`SELECT id FROM accounting_periods WHERE organization_id=$1 LIMIT 1`, [ctx.orgId]);
  await pool.query(`INSERT INTO general_ledger_balances(organization_id, period_id, account_id, debit_total, credit_total) VALUES ($1,$2,$3,5,0)`,
    [ctx.orgId, period.id, account.id]);
  forgetLedgerTotalsCheck(ctx.orgId);
  expect(await ledgerTotalsSource({ orgId: ctx.orgId })).toBe('accounting_posted_ledger_totals');
});
