// Planning and management reporting: cost/profit centers, projects with phases and tasks,
// a 2026 budget (built at the end from actuals +/- a realistic variance), forecast
// scenarios for 2027, and KPI definitions with targets and computed values.
const { api, tryApi, list } = require("../lib/harness");
const { R, D } = require("../lib/rand");

async function prepare(ctx) {
  const pl = (ctx.planning = { cost: {}, profit: {} });
  for (const [code, name] of [["HQ", "Accra Head Office"], ["KSI", "Kumasi Branch"], ["WHS", "Spintex Warehouse"], ["SALES", "Sales and Marketing"], ["ADMIN", "Administration"]]) {
    const c = await tryApi("POST", "/reporting/centers/cost", { code, name, status: "active" });
    if (c) pl.cost[code] = (c.data || c).id;
  }
  for (const [code, name] of [["RETAIL", "Retail (walk-in and MoMo)"], ["WHOLESALE", "Wholesale and distribution"], ["SERVICES", "Services and installation"]]) {
    const c = await tryApi("POST", "/reporting/centers/profit", { code, name, status: "active" });
    if (c) pl.profit[code] = (c.data || c).id;
  }
  await tryApi("POST", "/reporting/centers/investment", { code: "EXPANSION", name: "Takoradi expansion", status: "active" });

  const projects = [
    ["PRJ-KSI", "Kumasi branch refurbishment", "2026-03-01", "2026-07-31", "completed", [["Design", ["Floor plan", "Budget approval"]], ["Build", ["Shelving install", "Electrical works", "Painting"]], ["Open", ["Stock transfer", "Launch promotion"]]]],
    ["PRJ-ERP", "AptBooks roll-out and staff training", "2026-04-15", "2026-12-31", "active", [["Setup", ["Chart of accounts", "Opening balances"]], ["Training", ["Finance team", "Sales team", "Warehouse team"]], ["Go-live", ["Parallel run", "Cut-over"]]]],
    ["PRJ-TKD", "Takoradi depot feasibility", "2026-10-01", "2027-03-31", "active", [["Market study", ["Customer survey", "Competitor scan"]], ["Site", ["Lease options", "Cost estimate"]]]],
    ["PRJ-SOLAR", "Warehouse solar installation", "2026-11-15", "2027-02-28", "draft", [["Procurement", ["Vendor quotes", "Select installer"]]]],
  ];
  for (const [code, name, start, end, status, phases] of projects) {
    const p = await tryApi("POST", "/reporting/projects", { code, name, description: name, status: status === "completed" ? "active" : status, start_date: start, end_date: end });
    const pid = p && (p.data || p).id;
    if (!pid) continue;
    let ph = 0;
    for (const [phName, tasks] of phases) {
      ph++;
      const phase = await tryApi("POST", `/reporting/projects/${pid}/phases`, { code: `PH${ph}`, name: phName, status: "active", start_date: start, end_date: end, sort_order: ph });
      const phid = phase && (phase.data || phase).id;
      if (!phid) continue;
      let t = 0;
      for (const task of tasks) {
        t++;
        const done = status === "completed" || (status === "active" && R.chance(0.5));
        await tryApi("POST", `/reporting/projects/${pid}/phases/${phid}/tasks`, {
          code: `T${ph}${t}`, name: task, status: done ? "completed" : R.pick(["draft", "active"]), priority: R.pick(["low", "medium", "high"]),
          estimated_hours: R.int(8, 80), actual_hours: done ? R.int(6, 90) : R.int(0, 20), start_date: start, end_date: end, completed_date: done ? D.min(end, ctx.end) : null, sort_order: t,
        });
      }
    }
    if (status === "completed") await tryApi("PUT", `/reporting/projects/${pid}`, { status: "completed" });
    ctx.count.projects = (ctx.count.projects || 0) + 1;
  }
}

async function actualsByMonth(ctx) {
  const { pool } = require("../../../pool");
  const { rows } = await pool.query(
    `SELECT a.code, a.id, t.code AS type, to_char(j.entry_date,'YYYY-MM') AS m, SUM(l.debit - l.credit)::float AS net
       FROM journal_entry_lines l JOIN journal_entries j ON j.id=l.journal_entry_id
       JOIN chart_of_accounts a ON a.id=l.account_id JOIN account_types t ON t.id=a.account_type_id
      WHERE j.organization_id=$1 AND j.status='posted' AND t.code IN ('REVENUE','EXPENSE')
      GROUP BY 1,2,3,4`, [ctx.orgId]);
  return rows;
}

async function finish(ctx) {
  const rows = await actualsByMonth(ctx);
  const months = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`);
  // Average monthly actual per account (Mar to Nov, the full months)
  const avg = {};
  for (const r of rows) {
    if (r.m < "2026-03" || r.m > "2026-11") continue;
    avg[r.code] = avg[r.code] || { id: r.id, type: r.type, sum: 0 };
    avg[r.code].sum += r.type === "REVENUE" ? -r.net : r.net;
  }
  const accounts = Object.entries(avg).filter(([, v]) => v.sum > 0);

  // Budget 2026: planned a little optimistic on revenue, mixed on costs.
  const b = await tryApi("POST", "/reporting/budgets", { name: "FY2026 Operating Budget", fiscalYear: 2026, currencyCode: "GHS", status: "draft" });
  const bid = b && (b.data || b).id;
  if (bid) {
    const v = await api("POST", `/reporting/budgets/${bid}/versions`, { versionNo: 1, name: "Board approved", status: "draft" });
    const vid = (v.data || v).id;
    const lines = [];
    for (const [code, a] of accounts) {
      const monthly = a.sum / 9;
      const bias = a.type === "REVENUE" ? 1.08 : R.pick([0.9, 0.95, 1.0, 1.05]);
      const perPeriod = {}; // monthly plan added up into the two six-month periods
      for (const m of months) {
        const season = m === "2026-12" ? 1.3 : m === "2026-11" ? 1.1 : m === "2026-01" ? 0.8 : 1;
        perPeriod[ctx.halfOf(m)] = (perPeriod[ctx.halfOf(m)] || 0) + monthly * bias * season * (0.95 + R.float() * 0.1);
      }
      for (const [half, amount] of Object.entries(perPeriod)) lines.push({ accountId: a.id, periodId: ctx.periods[half], amount: amount.toFixed(2) });
    }
    for (let i = 0; i < lines.length; i += 100) await api("POST", `/reporting/budgets/${bid}/versions/${vid}/lines`, { lines: lines.slice(i, i + 100) });
    await tryApi("POST", `/reporting/budgets/${bid}/versions/${vid}/finalize`, {});
    await tryApi("POST", `/reporting/budgets/${bid}/activate`, {});
    // A reforecast version kept in draft
    const v2 = await tryApi("POST", `/reporting/budgets/${bid}/versions/${vid}/copy`, { newVersionNo: 2, name: "Mid-year reforecast" });
    for (const [name, thresholdPct, code] of [["Fuel over budget", 10, "5420"], ["Revenue shortfall", 15, "4000"], ["Staff costs over budget", 5, "5100"]]) {
      await tryApi("POST", `/reporting/budgets/${bid}/alert-rules`, { name, thresholdPct, accountId: ctx.acct[code], isEnabled: true });
    }
    ctx.count.budgetLines = lines.length;
  }

  // Forecast for July to December with three scenarios
  // The base scenario may already exist (created with the org), so look it up first.
  const scen = Object.fromEntries(list(await api("GET", "/reporting/forecasts/scenarios")).map((s) => [s.code, s.id]));
  for (const [code, name, isDefault] of [["BASE", "Base case", true], ["UP", "Optimistic (new Takoradi depot)", false], ["DOWN", "Pessimistic (cedi depreciation)", false]]) {
    if (scen[code]) continue;
    const s = await tryApi("POST", "/reporting/forecasts/scenarios", { code, name, description: name, isDefault });
    if (s) scen[code] = (s.data || s).id;
  }
  const f = await tryApi("POST", "/reporting/forecasts", { name: "Rolling forecast H2 2026", currencyCode: "GHS", status: "draft" });
  const fid = f && (f.data || f).id;
  if (fid) {
    let vn = 0;
    for (const [code, factor, weight] of [["BASE", 1.05, 0.6], ["UP", 1.2, 0.25], ["DOWN", 0.85, 0.15]]) {
      vn++;
      // Creating a forecast also creates version 1, which holds the base case.
      const v = vn === 1 ? (f.data || f).default_version : await tryApi("POST", `/reporting/forecasts/${fid}/versions`, { versionNo: vn, name: code, scenarioId: scen[code], probabilityWeight: weight, status: "draft" });
      const vid = v && (v.data || v).id;
      if (!vid) continue;
      const lines = [];
      for (const [, a] of accounts) {
        lines.push({ accountId: a.id, periodId: ctx.periods["2026-H2"], amount: ((a.sum / 9) * 6 * (a.type === "REVENUE" ? factor : 1 + (factor - 1) / 2)).toFixed(2) });
      }
      await tryApi("POST", `/reporting/forecasts/${fid}/versions/${vid}/lines`, { lines });
    }
    await tryApi("POST", `/reporting/forecasts/${fid}/activate`, {});
  }

  // KPIs
  const kpis = [];
  for (const [code, name, kpiType, extra, category] of [
    ["REV", "Sales revenue", "ACCOUNT_BALANCE", { accountId: ctx.acct["4000"] }, "Revenue"],
    ["CASH-GCB", "GCB bank balance", "ACCOUNT_BALANCE", { accountId: ctx.acct["1010"] }, "Liquidity"],
    ["AR", "Trade receivables", "ACCOUNT_BALANCE", { accountId: ctx.acct["1100"] }, "Working capital"],
    ["GM", "Gross margin (sales less COGS)", "EXPRESSION", { expressionJson: { kind: "sub", a: { kind: "account_balance", accountId: ctx.acct["4000"] }, b: { kind: "account_balance", accountId: ctx.acct["5200"] } } }, "Profitability"],
    ["STAFF", "Salaries and wages", "ACCOUNT_BALANCE", { accountId: ctx.acct["5100"] }, "Cost control"],
  ]) {
    const k = await tryApi("POST", "/reporting/kpis/definitions", { code, name, kpiType, category, status: "active", ownerUserId: ctx.userId, documentation: name, ...extra });
    if (k) kpis.push((k.data || k).id);
  }
  if (kpis.length) {
    await tryApi("POST", `/reporting/kpis/definitions/${kpis[0]}/targets`, { direction: "higher", targetValue: 20000000, amberThreshold: 17000000, redThreshold: 14000000 });
    for (const id of Object.values(ctx.periods)) {
      await tryApi("POST", "/reporting/kpis/values/compute", { periodId: id, kpiDefinitionIds: kpis });
    }
  }
}

module.exports = { prepare, finish };
