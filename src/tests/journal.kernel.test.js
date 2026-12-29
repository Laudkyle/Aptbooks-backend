const { app, approveJournal, auth, bootstrapWithPeriods, destroyTenant, pool, request, send } = require("./helpers/journalRequests");

let ctx;
let orgId;
let periodId;
let cashAccountId;
let revenueAccountId;

beforeAll(async () => {
  ctx = await bootstrapWithPeriods([['TEST-P1', '2026-01-01', '2026-01-31']]);
  ({ orgId, periodId } = ctx);

  // load accounts from seed
  const { rows: cash } = await pool.query(
    `SELECT id FROM chart_of_accounts WHERE organization_id=$1 AND code='1000'`,
    [orgId]
  );
  const { rows: rev } = await pool.query(
    `SELECT id FROM chart_of_accounts WHERE organization_id=$1 AND code='4000'`,
    [orgId]
  );
  cashAccountId = cash[0].id;
  revenueAccountId = rev[0].id;
});

afterAll(async () => {
  await destroyTenant(ctx);
  await pool.end();
});

test("persists an unbalanced draft but blocks submission", async () => {
  const create = await send(ctx, 'post', "/core/accounting/journals", {
      periodId,
      entryDate: "2026-01-10",
      memo: "Unbalanced journal validation test",
      typeCode: "GENERAL",
      lines: [
        { accountId: cashAccountId, description: "Cash", debit: 100 },
        { accountId: revenueAccountId, description: "Revenue", credit: 90 }
      ]
    });
  expect(create.status).toBe(201);
  expect(create.body.status).toBe("draft");

  const submit = await send(ctx, 'post', `/core/accounting/journals/${create.body.journalId}/submit`);
  expect(submit.status).toBe(400);
});

test("posts balanced journal and updates trial balance", async () => {
  const create = await send(ctx, 'post', "/core/accounting/journals", {
      periodId,
      entryDate: "2026-01-11",
      memo: "Balanced posting test",
      typeCode: "GENERAL",
      lines: [
        { accountId: cashAccountId, description: "Cash", debit: 100 },
        { accountId: revenueAccountId, description: "Revenue", credit: 100 }
      ]
    });

  expect(create.status).toBe(201);
  const journalId = create.body.journalId;

  await approveJournal(ctx, journalId);
  const post = await send(ctx, 'post', `/core/accounting/journals/${journalId}/post`);
  expect(post.status).toBe(200);

  const tb = await auth(request(app).get(`/core/accounting/balances/trial-balance?periodId=${periodId}`), ctx);
  expect(tb.status).toBe(200);

  const cash = tb.body.find(r => r.code === "1000");
  const rev = tb.body.find(r => r.code === "4000");

  expect(Number(cash.debit_total)).toBeGreaterThanOrEqual(100);
  expect(Number(rev.credit_total)).toBeGreaterThanOrEqual(100);
});

test("idempotency returns existing journal", async () => {
  const create1 = await send(ctx, 'post', "/core/accounting/journals", {
      periodId,
      entryDate: "2026-01-12",
      memo: "Idempotency test",
      lines: [
        { accountId: cashAccountId, description: "Cash", debit: 10 },
        { accountId: revenueAccountId, description: "Revenue", credit: 10 }
      ]
    }, "same-key");
  const create2 = await send(ctx, 'post', "/core/accounting/journals", {
      periodId,
      entryDate: "2026-01-12",
      memo: "Idempotency test",
      lines: [
        { accountId: cashAccountId, description: "Cash", debit: 10 },
        { accountId: revenueAccountId, description: "Revenue", credit: 10 }
      ]
    }, "same-key");

  expect(create1.body.journalId).toBe(create2.body.journalId);
  expect(create2.status).toBe(create1.status);
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM journal_entries WHERE organization_id=$1 AND memo='Idempotency test'`, [orgId]);
  expect(rows[0].n).toBe(1);
});

test("closing period blocks posting", async () => {
  // A period with journals that are not posted yet refuses to close.
  const blocked = await send(ctx, 'post', `/core/accounting/periods/${periodId}/close`);
  expect(blocked.status).toBe(409);
  const { rows: open } = await pool.query(
    `SELECT id FROM journal_entries WHERE organization_id=$1 AND status='draft'`, [orgId]);
  for (const { id } of open) {
    const cancelled = await send(ctx, 'post', `/core/accounting/journals/${id}/cancel`);
    expect(cancelled.status).toBe(200);
  }

  const close = await send(ctx, 'post', `/core/accounting/periods/${periodId}/close`);
  expect(close.status).toBe(200);

  // create draft in closed period should fail
  const res = await send(ctx, 'post', "/core/accounting/journals", {
      periodId,
      entryDate: "2026-01-13",
      memo: "Closed period validation test",
      lines: [
        { accountId: cashAccountId, description: "Cash", debit: 5 },
        { accountId: revenueAccountId, description: "Revenue", credit: 5 }
      ]
    });

  expect([409, 400]).toContain(res.status);
});
