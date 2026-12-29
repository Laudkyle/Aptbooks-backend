const { bootstrapTenant, destroyTenant, send, createBalancedJournal, pool } = require('./helpers/journalRequests');
let ctx;

beforeAll(async () => { ctx = await bootstrapTenant(); }, 120000);
afterAll(async () => { await destroyTenant(ctx); await pool.end(); });

test('draft may be temporarily unbalanced, but submit is blocked until balance is restored', async () => {
  const created = await createBalancedJournal(ctx, { amount: '100.00', memo: 'Temporary imbalance test' });
  expect(created.status).toBe(201);
  const journalId = created.body.journalId;

  const unbalance = await send(ctx, 'patch', `/core/accounting/journals/${journalId}/lines/1`, { debit: '120.00' });
  expect(unbalance.status).toBe(200);

  const rejectedSubmit = await send(ctx, 'post', `/core/accounting/journals/${journalId}/submit`);
  expect(rejectedSubmit.status).toBe(400);
  expect(String(rejectedSubmit.body?.message || '')).toMatch(/balanc/i);

  const rebalance = await send(ctx, 'patch', `/core/accounting/journals/${journalId}/lines/2`, { credit: '120.00' });
  expect(rebalance.status).toBe(200);

  const submitted = await send(ctx, 'post', `/core/accounting/journals/${journalId}/submit`);
  expect(submitted.status).toBe(200);
  expect(submitted.body.status).toBe('submitted');
});

test('a one-line draft is editable but cannot be submitted', async () => {
  const created = await createBalancedJournal(ctx, { amount: '25.00', memo: 'Minimum lines test' });
  const journalId = created.body.journalId;

  const deleted = await send(ctx, 'delete', `/core/accounting/journals/${journalId}/lines/2`);
  expect(deleted.status).toBe(200);

  const { rows } = await pool.query(`SELECT line_no FROM journal_entry_lines WHERE journal_entry_id=$1`, [journalId]);
  expect(rows).toEqual([{ line_no: 1 }]);

  const submit = await send(ctx, 'post', `/core/accounting/journals/${journalId}/submit`);
  expect(submit.status).toBe(400);
  expect(String(submit.body?.message || '')).toMatch(/at least two lines/i);
});

test('PATCH line does not require description when changing an amount', async () => {
  const created = await createBalancedJournal(ctx, { amount: '40.00', memo: 'Partial patch test' });
  const journalId = created.body.journalId;
  const patch = await send(ctx, 'patch', `/core/accounting/journals/${journalId}/lines/1`, { debit: '41.00' });
  expect(patch.status).toBe(200);
});
