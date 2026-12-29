const { bootstrapTenant, destroyTenant, auth, request, app, send, createBalancedJournal, approveJournal, pool } = require('./helpers/journalRequests');
let ctx;

beforeAll(async () => { ctx = await bootstrapTenant(); }, 120000);
afterAll(async () => { await destroyTenant(ctx); await pool.end(); });

test('a period with a journal waiting to be posted cannot be closed', async () => {
  const { body: { journalId } } = await createBalancedJournal(ctx, { amount: '15.00', memo: 'Waiting journal' });
  const close = () => send(ctx, 'post', `/core/accounting/periods/${ctx.periodId}/close`, { autoRunAccruals: false });

  for (const step of ['submit', 'approve']) {
    expect((await send(ctx, 'post', `/core/accounting/journals/${journalId}/${step}`)).status).toBe(200);
    const refused = await close();
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/waiting to be approved or posted/);
  }
  const preview = await auth(request(app).get(`/core/accounting/periods/${ctx.periodId}/close-preview`), ctx);
  expect(preview.body.canClose ?? preview.body.data?.canClose).toBe(false);

  expect((await send(ctx, 'post', `/core/accounting/journals/${journalId}/post`)).status).toBe(200);
});

test('period close cannot strand a journal unposted inside a newly closed period', async () => {
  const created = await createBalancedJournal(ctx, { amount: '61.00', memo: 'Period close/post race' });
  const journalId = created.body.journalId;
  await approveJournal(ctx, journalId);

  const [post, close] = await Promise.all([
    send(ctx, 'post', `/core/accounting/journals/${journalId}/post`),
    send(ctx, 'post', `/core/accounting/periods/${ctx.periodId}/close`, { autoRunAccruals: false }),
  ]);

  expect([200, 409]).toContain(post.status);
  expect([200, 409]).toContain(close.status);

  const state = await pool.query(
    `SELECT je.status AS journal_status, ap.status AS period_status
       FROM journal_entries je JOIN accounting_periods ap ON ap.id=je.period_id
      WHERE je.organization_id=$1 AND je.id=$2`,
    [ctx.orgId, journalId]
  );
  const row = state.rows[0];
  if (row.period_status === 'closed') expect(row.journal_status).toBe('posted');
  else expect(row.period_status).toBe('open');
});
