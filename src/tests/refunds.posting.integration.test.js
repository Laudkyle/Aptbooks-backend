const { bootstrapTenant, destroyTenant, auth, request, app, pool, suffix } = require('./helpers/accountingTestContext');

const API = '/modules/transactions';
let ctx;
let accounts;
let customerId;
let vendorId;

const post = (path, body = {}) => auth(request(app).post(`${API}${path}`), ctx).set('Idempotency-Key', suffix()).send(body);
const read = async (path) => (await auth(request(app).get(`${API}${path}`), ctx)).body;

async function addAccount(code, name, typeCode) {
  const { rows } = await pool.query(
    `INSERT INTO chart_of_accounts(organization_id, code, name, account_type_id)
     SELECT $1, $2, $3, id FROM account_types WHERE code=$4 RETURNING id`,
    [ctx.orgId, code, name, typeCode]
  );
  return rows[0].id;
}

async function addPartner(type, column, accountId) {
  const { rows } = await pool.query(
    `INSERT INTO business_partners(organization_id, type, name, ${column}) VALUES($1,$2,$3,$4) RETURNING id`,
    [ctx.orgId, type, `Refund ${type}`, accountId]
  );
  return rows[0].id;
}

/** Creates a document and takes it through approval to its final state. */
async function complete(path, body, action = 'post') {
  const created = await post(path, body);
  expect(created.status).toBe(201);
  const id = created.body.id ?? created.body.document?.id ?? created.body.data?.id;
  await post(`${path}/${id}/submit-for-approval`);
  await post(`${path}/${id}/approve`, { comment: 'ok' });
  // Refunds post themselves on final approval, and posting again is harmless.
  const finished = await post(`${path}/${id}/${action}`);
  return { id, finished };
}

async function journalOf(table, id) {
  const { rows } = await pool.query(
    `SELECT l.account_id, l.debit::text, l.credit::text FROM ${table} d
       JOIN journal_entry_lines l ON l.journal_entry_id = d.journal_entry_id WHERE d.id=$1`,
    [id]
  );
  return Object.fromEntries(rows.map((r) => [r.account_id, { debit: Number(r.debit), credit: Number(r.credit) }]));
}

const refundBody = (type, amount, primaryAccountId, source = {}) => ({
  date: ctx.entryDate,
  refundType: type,
  partnerId: type === 'vendor_refund' ? vendorId : customerId,
  cashAccountId: ctx.cashAccountId,
  primaryAccountId,
  amountTotal: amount,
  lines: [],
  ...source,
});

beforeAll(async () => {
  ctx = await bootstrapTenant();
  accounts = {
    receivable: await addAccount('T-AR', 'Test receivable', 'ASSET'),
    payable: await addAccount('T-AP', 'Test payable', 'LIABILITY'),
    unapplied: await addAccount('T-UN', 'Test unapplied receipts', 'LIABILITY'),
    prepaid: await addAccount('T-PP', 'Test vendor prepayments', 'ASSET'),
  };
  customerId = await addPartner('customer', 'default_receivable_account_id', accounts.receivable);
  vendorId = await addPartner('vendor', 'default_payable_account_id', accounts.payable);
  await pool.query(
    `INSERT INTO payment_settings(organization_id, ar_unapplied_account_id, ap_prepayments_account_id) VALUES($1,$2,$3)
     ON CONFLICT (organization_id) DO UPDATE SET ar_unapplied_account_id=$2, ap_prepayments_account_id=$3`,
    [ctx.orgId, accounts.unapplied, accounts.prepaid]
  );
  await pool.query(`INSERT INTO tax_settings(organization_id) VALUES($1) ON CONFLICT DO NOTHING`, [ctx.orgId]);
}, 120000);
afterAll(async () => { await destroyTenant(ctx); await pool.end(); });

test('a vendor refund brings cash in and a customer refund pays it out', async () => {
  const vendor = await complete('/refunds', refundBody('vendor_refund', '40.00', accounts.payable));
  expect(vendor.finished.status).toBe(200);
  expect(await journalOf('operational_documents', vendor.id)).toEqual({
    [ctx.cashAccountId]: { debit: 40, credit: 0 },
    [accounts.payable]: { debit: 0, credit: 40 },
  });

  const customer = await complete('/refunds', refundBody('customer_refund', '15.00', accounts.receivable));
  expect(await journalOf('operational_documents', customer.id)).toEqual({
    [ctx.cashAccountId]: { debit: 0, credit: 15 },
    [accounts.receivable]: { debit: 15, credit: 0 },
  });
});

test('a refund cannot name a partner of the other kind', async () => {
  const wrong = await post('/refunds', { ...refundBody('vendor_refund', '5.00', accounts.payable), partnerId: customerId });
  expect(wrong.status).toBe(400);
});

test('a receipt keeps only what has not been refunded, and gets it back when the refund is voided', async () => {
  const receipt = await complete('/customer-receipts', { customerId, receiptDate: ctx.entryDate, cashAccountId: ctx.cashAccountId, amountTotal: '100.00', allocations: [] });
  expect(receipt.finished.status).toBe(200);
  const source = { refundSourceType: 'customer_receipt', refundSourceId: receipt.id };
  const before = await read(`/customer-receipts/${receipt.id}`);
  expect(before.refund).toEqual({ refunded: '0.00', available: '100.00', settlementAccountId: accounts.unapplied });

  const refund = await complete('/refunds', refundBody('customer_refund', '60.00', accounts.unapplied, source));
  expect(refund.finished.status).toBe(200);
  const after = await read(`/customer-receipts/${receipt.id}`);
  expect(after.refund.available).toBe('40.00');
  expect(after.allocation_summary.unapplied_amount).toBe(40);

  expect((await post('/refunds', refundBody('customer_refund', '40.01', accounts.unapplied, source))).status).toBe(409);
  expect((await post(`/customer-receipts/${receipt.id}/void`, { reason: 'mistake' })).status).toBe(409);

  expect((await post(`/refunds/${refund.id}/void`, { reason: 'mistake' })).status).toBe(200);
  expect((await read(`/customer-receipts/${receipt.id}`)).refund.available).toBe('100.00');
  expect((await post(`/customer-receipts/${receipt.id}/void`, { reason: 'mistake' })).status).toBe(200);
});

test('two drafts cannot both refund the same balance', async () => {
  const payment = await complete('/vendor-payments', { vendorId, paymentDate: ctx.entryDate, cashAccountId: ctx.cashAccountId, amountTotal: '80.00', allocations: [] });
  expect(payment.finished.status).toBe(200);
  const body = refundBody('vendor_refund', '80.00', accounts.prepaid, { refundSourceType: 'vendor_payment', refundSourceId: payment.id });
  const drafts = [await post('/refunds', body), await post('/refunds', body)].map((r) => r.body.id ?? r.body.document?.id ?? r.body.data?.id);
  for (const id of drafts) await post(`/refunds/${id}/submit-for-approval`);
  // Final approval posts the refund, so the two post at the same time.
  await Promise.all(drafts.map((id) => post(`/refunds/${id}/approve`, { comment: 'ok' })));
  await Promise.all(drafts.map((id) => post(`/refunds/${id}/post`)));
  const { rows } = await pool.query(`SELECT status FROM operational_documents WHERE id = ANY($1::uuid[])`, [drafts]);
  expect(rows.filter((r) => r.status === 'posted')).toHaveLength(1);
  expect((await read(`/vendor-payments/${payment.id}`)).refund.available).toBe('0.00');
});

test('a refunded credit or debit note has nothing left to apply', async () => {
  const cases = [
    { path: 'credit-notes', partner: { customerId, creditNoteDate: ctx.entryDate }, line: { revenueAccountId: ctx.revenueAccountId }, type: 'customer_refund', source: 'credit_note', account: accounts.receivable },
    { path: 'debit-notes', partner: { vendorId, debitNoteDate: ctx.entryDate }, line: { expenseAccountId: ctx.expenseAccountId }, type: 'vendor_refund', source: 'debit_note', account: accounts.payable },
  ];
  for (const { path, partner, line, type, source, account } of cases) {
    const note = await complete(`/${path}`, { ...partner, lines: [{ description: 'Returned goods', quantity: '1', unitPrice: '30.00', ...line }] }, 'issue');
    expect(note.finished.status).toBe(200);
    const refund = await complete('/refunds', refundBody(type, '30.00', account, { refundSourceType: source, refundSourceId: note.id }));
    expect(refund.finished.status).toBe(200);
    const detail = await read(`/${path}/${note.id}`);
    expect(detail.refund).toEqual({ refunded: '30.00', available: '0.00', settlementAccountId: account });
    expect(detail.balance.remaining).toBe(0);
    expect(Number(detail.remaining_amount)).toBe(0);
    const open = await read(`/${path}?available_only=true`);
    expect((open.data ?? open).some((row) => row.id === note.id)).toBe(false);
    expect((await post(`/${path}/${note.id}/void`, { reason: 'mistake' })).status).toBe(409);
  }
});
