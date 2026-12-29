const { bootstrapTenant, destroyTenant, auth, request, app, pool, suffix, createBalancedJournal } = require('./helpers/accountingTestContext');

let ctx;
const get = (path) => auth(request(app).get(path), ctx);
const post = (path, body = {}) => auth(request(app).post(path), ctx).set('Idempotency-Key', suffix()).send(body);

beforeAll(async () => { ctx = await bootstrapTenant(); });
afterAll(async () => { await destroyTenant(ctx); await pool.end(); });

test('a quarterly payment plan is due every three months', async () => {
  const { rows } = await pool.query(
    `INSERT INTO business_partners(organization_id, type, name) VALUES($1,'customer','Plan customer') RETURNING id`, [ctx.orgId]
  );
  const created = await post('/modules/ar/payment-plans', {
    entity_type: 'invoice', entity_id: rows[0].id, partner_id: rows[0].id,
    total_amount: 100, start_date: '2026-11-30', frequency: 'quarterly', installment_count: 3
  });
  expect(created.status).toBe(201);
  const saved = await pool.query(
    `SELECT due_date::text AS due, amount FROM payment_plan_installments WHERE payment_plan_id=$1 ORDER BY due_date`, [created.body.data.id]
  );
  expect(saved.rows.map((row) => row.due)).toEqual(['2026-11-30', '2027-02-28', '2027-05-30']);
  expect(saved.rows.map((row) => row.amount)).toEqual(['33.33', '33.33', '33.34']);
});

test('an unknown payment plan frequency is refused', async () => {
  const reply = await post('/modules/ar/payment-plans', { total_amount: 100, start_date: '2026-11-30', frequency: 'yearly', installment_count: 3 });
  expect(reply.status).toBe(400);
});

test('centers can be listed by status, with their type', async () => {
  await pool.query(
    `INSERT INTO cost_centers(organization_id, code, name, status) VALUES($1,'A1','Shop','active'),($1,'B1','Old shop','inactive')`, [ctx.orgId]
  );
  const codes = async (path) => {
    const reply = await get(path);
    expect(reply.status).toBe(200);
    expect(reply.body.data.every((center) => center.centerType === 'cost')).toBe(true);
    return reply.body.data.map((center) => center.code);
  };
  expect(await codes('/reporting/centers/cost')).toEqual(['A1', 'B1']);
  expect(await codes('/reporting/centers/cost?status=inactive')).toEqual(['B1']);
  expect(await codes('/reporting/centers/all?status=active')).toEqual(['A1']);
});

test('running a saved report returns and keeps its figures', async () => {
  const { rows: [center] } = await pool.query(`SELECT id FROM cost_centers WHERE organization_id=$1 AND code='A1'`, [ctx.orgId]);
  await pool.query(
    `INSERT INTO general_ledger_dimension_balances(organization_id, period_id, account_id, dimension_json, debit_total, credit_total)
     VALUES($1,$2,$3,$4,0,250)`,
    [ctx.orgId, ctx.periodId, ctx.revenueAccountId, JSON.stringify({ costCenterId: center.id })]
  );
  const run = async (templateKey) => {
    const created = await post('/reporting/saved-reports', { name: templateKey, kind: 'management', templateKey, parameters: {} });
    expect(created.status).toBe(201);
    const path = `/reporting/saved-reports/${created.body.data.report.id}`;
    return { path, reply: await post(`${path}/run`, { parameters: { periodId: ctx.periodId } }) };
  };

  const summary = await run('cost-center-summary');
  expect(summary.reply.status).toBe(200);
  expect(summary.reply.body.data.row_count).toBe(1);
  expect(summary.reply.body.data.output_json.rows[0]).toMatchObject({ code: 'A1', name: 'Shop' });
  expect(Number(summary.reply.body.data.output_json.rows[0].net_total)).toBe(250);

  const pnl = await run('departmental-pnl');
  expect(pnl.reply.body.data.output_json.rows[0]).toMatchObject({ account_id: ctx.revenueAccountId, code: '4000' });

  const history = await get(`${pnl.path}/runs`);
  expect(history.body.data[0].output_json.rows).toHaveLength(1);

  // With no period chosen, the current one is used.
  const current = await post(`${pnl.path}/run`, {});
  expect(current.status).toBe(200);
  expect(current.body.data.output_json.period.code).toBeTruthy();

  const missing = await run('no-such-report');
  expect(missing.reply.status).toBe(400);
});
