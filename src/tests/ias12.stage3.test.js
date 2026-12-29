const { app, auth, bootstrapWithPeriods, destroyTenant, pool, request, send } = require("./helpers/journalRequests");

let ctx;
let orgId;
let periodId;
let rateSetId;
let authorityId;

beforeAll(async () => {
  ctx = await bootstrapWithPeriods([['IAS12-T1', '2026-02-01', '2026-02-28']]);
  ({ orgId, periodId } = ctx);

  // Create authority + rate set + line
  const authority = await send(ctx, 'post', "/compliance/ias12/authorities", { code: "GRA", name: "Ghana Revenue Authority", country_code: "GH", status: "active" });
  authorityId = authority.body.id;

  const rs = await send(ctx, 'post', "/compliance/ias12/rate-sets", { authority_id: authorityId, code: "CORP", name: "Corporate Tax", status: "active" });
  rateSetId = rs.body.id;

  // Rate line covering wide range
  await send(ctx, 'post', `/compliance/ias12/rate-sets/${rateSetId}/lines`, { effective_from: "2020-01-01", effective_to: null, rate: 0.25 });

  // Upsert IAS12 settings default rate set (accounts can be null for compute)
  await send(ctx, 'put', "/compliance/ias12/settings", { default_authority_id: authorityId, default_rate_set_id: rateSetId, rounding_decimals: 2 });
});

afterAll(async () => {
  await destroyTenant(ctx);
  await pool.end();
});

test("imports temp differences and produces roll-forward + category breakdown reports", async () => {
  // Create category
  const cat = await send(ctx, 'post', "/compliance/ias12/temp-difference-categories", { code: "PPE", name: "PPE timing difference", status: "active" });

  // Import two temp differences
  const imp = await send(ctx, 'post', "/compliance/ias12/temp-differences/import", {
      period_id: periodId,
      source: "test",
      rows: [
        { category_id: cat.body.id, diff_type: "TAXABLE", carrying_amount: 1000, tax_base: 700, recognisable: true },
        { category_id: cat.body.id, diff_type: "DEDUCTIBLE", carrying_amount: 200, tax_base: 400, recognisable: true },
      ],
    });
  expect(imp.status).toBe(201);

  // Compute
  const compute = await send(ctx, 'post', "/compliance/ias12/deferred-tax/compute", { period_id: periodId, rate_set_id: rateSetId, memo: "test compute" });
  expect(compute.status).toBe(201);

  // Roll-forward report
  const roll = await auth(request(app).get(`/compliance/ias12/reports/roll-forward?period_id=${periodId}`), ctx);
  expect(roll.status).toBe(200);
  expect(roll.body).toHaveProperty("closing_dta");
  expect(roll.body).toHaveProperty("closing_dtl");

  // Category breakdown
  const byCat = await auth(request(app).get(`/compliance/ias12/reports/by-category?period_id=${periodId}`), ctx);
  expect(byCat.status).toBe(200);
  expect(Array.isArray(byCat.body.categories)).toBe(true);
});
