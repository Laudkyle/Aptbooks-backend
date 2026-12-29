const { app, auth, bootstrapWithPeriods, destroyTenant, pool, postWithApproval, request, send } = require("./helpers/journalRequests");

let ctx;
let orgId;
let p1;
let p2;
let accounts;
let customerBpId;

beforeAll(async () => {
  ctx = await bootstrapWithPeriods([['H1', '2026-01-01', '2026-06-30'], ['H2', '2026-07-01', '2026-12-31']]);
  ({ orgId } = ctx);

  [p1, p2] = ctx.periodIds;

  const { rows } = await pool.query(
    `
    SELECT id
    FROM chart_of_accounts
    WHERE organization_id=$1 AND status='active' AND is_postable=true
    ORDER BY code ASC
    LIMIT 10
    `,
    [orgId]
  );
  accounts = rows.map(r => r.id);

  const bp = await pool.query(`SELECT id FROM business_partners WHERE organization_id=$1 AND type='customer' AND status='active' ORDER BY created_at ASC LIMIT 1`, [orgId]);
  customerBpId = bp.rows[0]?.id;
  if (!customerBpId) throw new Error("No customer business_partner found for tests");
});

afterAll(async () => {
  await destroyTenant(ctx);
  await pool.end();
});

test("IFRS15 Stage 1: contract -> obligations -> activate (upfront bill) -> schedule -> post revenue per period", async () => {
  expect(accounts.length).toBeGreaterThanOrEqual(4);
  const revenue = accounts[0];
  const contractAsset = accounts[1];
  const contractLiability = accounts[2];
  const billingAcct = accounts[3];

  // Settings
  const set = await send(ctx, 'put', "/compliance/ifrs15/settings", {
      revenue_account_id: revenue,
      contract_asset_account_id: contractAsset,
      contract_liability_account_id: contractLiability,
      default_billing_account_id: billingAcct,
      rounding_decimals: 2,
    });
  expect(set.status).toBe(200);

  // Create contract
  const c = await send(ctx, 'post', "/compliance/ifrs15/contracts", {
      code: "C-IFRS15-001",
      business_partner_id: customerBpId,
      contract_date: "2026-01-01",
      transaction_price: 12000,
      billing_policy: "UPFRONT",
      billing_account_id: billingAcct,
      start_date: "2026-01-01",
      end_date: "2026-12-31"
    });
  expect(c.status).toBe(201);
  const contractId = c.body.id;

  // Add 2 obligations with equal SSP so allocation should split 50/50.
  const o1 = await send(ctx, 'post', `/compliance/ifrs15/contracts/${contractId}/obligations`, {
      description: "Subscription service",
      obligation_type: "OVER_TIME",
      satisfaction_method: "TIME",
      standalone_selling_price: 10000,
      start_date: "2026-01-01",
      end_date: "2026-12-31"
    });
  expect(o1.status).toBe(201);

  const o2 = await send(ctx, 'post', `/compliance/ifrs15/contracts/${contractId}/obligations`, {
      description: "Setup service",
      obligation_type: "POINT_IN_TIME",
      standalone_selling_price: 10000,
      satisfaction_date: "2026-01-15"
    });
  expect(o2.status).toBe(201);

  // Activate (allocations + upfront billing posting)
  for (const step of ['submit-for-approval', 'approve']) {
    const reply = await send(ctx, 'post', `/compliance/ifrs15/contracts/${contractId}/${step}`);
    expect(reply.status).toBe(200);
  }
  const act = await postWithApproval(ctx, `/compliance/ifrs15/contracts/${contractId}/activate`, { entry_date: "2026-01-01" });
  expect(act.status).toBe(200);
  expect(act.body.status).toBe("active");

  // Generate schedule
  const gen = await send(ctx, 'post', `/compliance/ifrs15/contracts/${contractId}/schedule/generate`, { replace: true });
  expect(gen.status).toBe(200);
  expect(gen.body.lines_created).toBe(3);

  const sched = await auth(request(app).get(`/compliance/ifrs15/contracts/${contractId}/schedule`), ctx);
  expect(sched.status).toBe(200);

  // Expect at least one line in H1 and at least one line overall
  const h1 = sched.body.lines.filter(l => l.period_id === p1);
  expect(h1.length).toBe(2);
  // The subscription is spread by days: 181 of 365 fall in the first half.
  const h2 = sched.body.lines.filter(l => l.period_id === p2);
  expect(h2.map(l => Number(l.scheduled_amount))).toEqual([3024.657534]);

  // Post H1
  const post1 = await postWithApproval(ctx, `/compliance/ifrs15/contracts/${contractId}/post`, { period_id: p1, entry_date: "2026-06-30" });
  expect(post1.status).toBe(200);
  expect(Number(post1.body.recognized_amount)).toBeGreaterThan(0);

  // Post H2
  const post2 = await postWithApproval(ctx, `/compliance/ifrs15/contracts/${contractId}/post`, { period_id: p2, entry_date: "2026-12-31" });
  expect(post2.status).toBe(200);
  expect(Number(post2.body.recognized_amount)).toBeGreaterThan(0);

  // Posting twice should be idempotent/409 (nothing to post) depending on idempotency hit.
  const postAgain = await postWithApproval(ctx, `/compliance/ifrs15/contracts/${contractId}/post`, { period_id: p2, entry_date: "2026-12-31" });
  expect([200, 409]).toContain(postAgain.status);
});