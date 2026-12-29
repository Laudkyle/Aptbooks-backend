const { bootstrapTenant, destroyTenant, auth, request, app, send, createBalancedJournal, approveJournal, pool } = require('./helpers/journalRequests');
let ctx;

beforeAll(async () => { ctx = await bootstrapTenant(); }, 120000);
afterAll(async () => { await destroyTenant(ctx); await pool.end(); });

test('canonical ledger totals reconcile with projection and survive reversal semantics', async () => {
  const before = await auth(request(app).get(`/core/accounting/balances/trial-balance?periodId=${ctx.periodId}`), ctx);
  expect(before.status).toBe(200);

  const created = await createBalancedJournal(ctx, { amount: '500.00', memo: 'Reconciliation lifecycle test' });
  const journalId = created.body.journalId;
  await approveJournal(ctx, journalId);
  const posted = await send(ctx, 'post', `/core/accounting/journals/${journalId}/post`);
  expect(posted.status).toBe(200);

  const rec1 = await auth(request(app).get(`/core/accounting/reconciliation/period?periodId=${ctx.periodId}`), ctx);
  expect(rec1.status).toBe(200);
  expect(rec1.body.data.summary.exactMismatches).toBe(0);

  const voided = await send(ctx, 'post', `/core/accounting/journals/${journalId}/void`, { reason: 'Step 3 reversal test' });
  expect(voided.status).toBe(200);

  const canonical = await pool.query(
    `SELECT account_id, debit_total, credit_total FROM accounting_posted_ledger_totals WHERE organization_id=$1 AND period_id=$2 AND account_id = ANY($3::uuid[]) ORDER BY account_id`,
    [ctx.orgId, ctx.periodId, [ctx.cashAccountId, ctx.revenueAccountId]]
  );
  const projection = await pool.query(
    `SELECT account_id, debit_total, credit_total FROM general_ledger_balances WHERE organization_id=$1 AND period_id=$2 AND account_id = ANY($3::uuid[]) ORDER BY account_id`,
    [ctx.orgId, ctx.periodId, [ctx.cashAccountId, ctx.revenueAccountId]]
  );
  expect(canonical.rows).toEqual(projection.rows);

  const rec2 = await auth(request(app).get(`/core/accounting/reconciliation/period?periodId=${ctx.periodId}`), ctx);
  expect(rec2.status).toBe(200);
  expect(rec2.body.data.summary.exactMismatches).toBe(0);
});

test('rebuild of GL projection reproduces canonical journal-derived totals', async () => {
  const created = await createBalancedJournal(ctx, { amount: '19.00', memo: 'Rebuild projection test' });
  await approveJournal(ctx, created.body.journalId);
  const posted = await send(ctx, 'post', `/core/accounting/journals/${created.body.journalId}/post`);
  expect(posted.status).toBe(200);

  await pool.query(`UPDATE general_ledger_balances SET debit_total=debit_total+1 WHERE organization_id=$1 AND period_id=$2 AND account_id=$3`, [ctx.orgId, ctx.periodId, ctx.cashAccountId]);
  const bad = await auth(request(app).get(`/core/accounting/reconciliation/period?periodId=${ctx.periodId}`), ctx);
  expect(bad.body.data.summary.exactMismatches).toBeGreaterThan(0);

  const rebuilt = await send(ctx, 'post', '/core/accounting/reconciliation/rebuild-balances', { periodId: ctx.periodId, dryRun: false });
  expect(rebuilt.status).toBe(200);

  const good = await auth(request(app).get(`/core/accounting/reconciliation/period?periodId=${ctx.periodId}`), ctx);
  expect(good.body.data.summary.exactMismatches).toBe(0);
});
