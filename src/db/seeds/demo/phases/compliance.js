// Tax and compliance: monthly VAT/NHIL/GETFund returns and payments to GRA, WHT returns and
// remittance, quarterly CIT instalments, and an IFRS 16 lease for the Kumasi warehouse.
const { api, tryApi, list } = require("../lib/harness");
const { R, D } = require("../lib/rand");

async function balanceAsOf(ctx, code, day) {
  const { pool } = require("../../../pool");
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(l.debit - l.credit),0)::float AS bal FROM journal_entry_lines l JOIN journal_entries j ON j.id=l.journal_entry_id
      WHERE j.organization_id=$1 AND j.status='posted' AND l.account_id=$2 AND j.entry_date <= $3`, [ctx.orgId, ctx.acct[code], day]);
  return Math.round(rows[0].bal * 100) / 100;
}

async function prepare(ctx) {
  ctx.compliance = {};
  await tryApi("PUT", "/compliance/ifrs16/settings", {
    default_term_months: 60, default_payments_per_year: 12, default_annual_discount_rate: 0.24, default_payment_timing: "arrears",
    rou_asset_account_id: ctx.acct["1600"], lease_liability_account_id: ctx.acct["2450"], interest_expense_account_id: ctx.acct["5530"],
    depreciation_expense_account_id: ctx.acct["5500"], accumulated_depreciation_account_id: ctx.acct["1590"], cash_account_id: ctx.acct["1010"],
  });
  ctx.onDay.push(onDay);
}

async function setupLease(ctx, day) {
  const lessor = ctx.vendors.find((v) => v.category === "rent");
  const l = await api("POST", "/compliance/ifrs16/leases", {
    code: "LSE-KSI-01", name: "Kumasi branch warehouse lease (Adum)", commencement_date: day, term_months: 60, payment_amount: "12000",
    payments_per_year: 12, annual_discount_rate: "0.24", payment_timing: "arrears", recognition_model: "on_balance_sheet",
    rou_asset_account_id: ctx.acct["1600"], lease_liability_account_id: ctx.acct["2450"], interest_expense_account_id: ctx.acct["5530"],
    depreciation_expense_account_id: ctx.acct["5500"], accumulated_depreciation_account_id: ctx.acct["1590"], cash_account_id: ctx.acct["1010"],
    contract_reference: "KMA/LEASE/2026/014", currency_code: "GHS", asset_code: "ROU-KSI-WH", asset_description: "Warehouse building, Adum Kumasi",
    asset_class: "Buildings", useful_life_months: 60, has_extension_option: true, indexation: "None",
  });
  const id = l.id || l.data?.id || l.lease?.id;
  ctx.compliance.leaseId = id;
  if (lessor) await tryApi("PUT", `/compliance/ifrs16/leases/${id}/contract`, { counterparty_partner_id: lessor.id, contract_reference: "KMA/LEASE/2026/014" });
  await tryApi("POST", `/compliance/ifrs16/leases/${id}/submit`, {});
  await tryApi("POST", `/compliance/ifrs16/leases/${id}/approve`, { comment: "Approved by MD" });
  await tryApi("POST", `/compliance/ifrs16/leases/${id}/schedule/generate`, { replace: true });
  await tryApi("POST", `/compliance/ifrs16/leases/${id}/initial-recognition/post`, { entry_date: day, memo: "Initial recognition - Kumasi warehouse lease" });
  ctx.count.leases = (ctx.count.leases || 0) + 1;
}

async function onDay(ctx, day) {
  const { postJournal } = require("./daily");
  if (day === "2026-03-01" || (day === ctx.start && ctx.start > "2026-03-01")) await setupLease(ctx, day).catch((e) => ctx.warn(e));

  // IFRS 16 monthly posting (interest, depreciation, payment)
  if (ctx.compliance.leaseId && day === D.monthEnd(day) && day > "2026-03-01") {
    await tryApi("POST", `/compliance/ifrs16/leases/${ctx.compliance.leaseId}/post`, { from_date: D.monthStart(day), to_date: day, post_depreciation: true, post_interest_and_payment: true });
  }

  // 15th: file last month's VAT return and pay GRA; settle WHT deducted.
  if (day.slice(8) === "15") {
    const prevEnd = D.add(D.monthStart(day), -1), prevStart = D.max(D.monthStart(prevEnd), ctx.start);
    if (prevEnd >= ctx.start) {
      const ret = await tryApi("POST", "/core/accounting/tax/returns", { taxType: "VAT", filingPeriodStart: prevStart, filingPeriodEnd: prevEnd, dueDate: day });
      const rid = ret && (ret.id || ret.data?.id);
      if (rid && prevEnd < "2026-11-01") {
        await tryApi("POST", `/core/accounting/tax/returns/${rid}/submit`, { filingData: { graReference: `VAT-${prevEnd.slice(0, 7)}-${R.int(10000, 99999)}`, method: "GRA Taxpayers Portal" } });
      }
      if (rid) ctx.count.vatReturns = (ctx.count.vatReturns || 0) + 1;

      const output = -(await balanceAsOf(ctx, "2200", prevEnd));
      const input = await balanceAsOf(ctx, "1150", prevEnd);
      if (output > 0 && input >= 0) {
        const pay = Math.round((output - input) * 100) / 100;
        const lines = [["2200", output, 0, "Output VAT/NHIL/GETFund for the month"]];
        if (input > 0) lines.push(["1150", 0, input, "Input VAT/NHIL/GETFund claimed"]);
        if (pay > 0) lines.push(["1010", 0, pay, "Payment to GRA"]); else if (pay < 0) lines.push(["1150", -pay, 0, "Credit carried forward"]);
        await postJournal(ctx, day, `VAT/NHIL/GETFund return ${prevEnd.slice(0, 7)} - paid to GRA`, lines);
      }
      const wht = -(await balanceAsOf(ctx, "2210", prevEnd));
      if (wht > 0) await postJournal(ctx, day, `Withholding tax remitted to GRA - ${prevEnd.slice(0, 7)}`, [["2210", wht], ["1010", 0, wht]]);
      const whtRet = await tryApi("POST", "/core/accounting/tax/ghana/withholding/returns", { regime: "income_wht", periodStart: prevStart, periodEnd: prevEnd });
      const wid = whtRet && (whtRet.id || whtRet.data?.id);
      if (wid && prevEnd < "2026-11-01" && await tryApi("POST", `/core/accounting/tax/ghana/withholding/returns/${wid}/finalize`, {})) {
        await tryApi("POST", `/core/accounting/tax/ghana/withholding/returns/${wid}/filed`, { graReference: `WHT-${prevEnd.slice(0, 7)}-${R.int(1000, 9999)}` });
      }
    }
  }

  // Quarterly provisional CIT (Ghana: end of each quarter)
  if (["2026-03-31", "2026-06-30", "2026-09-30", "2026-12-20"].includes(day)) {
    const amt = R.money(38000, 52000, 100);
    await postJournal(ctx, day, `Provisional corporate income tax - Q${Math.ceil(Number(day.slice(5, 7)) / 3)} 2026`, [["5600", amt], ["2500", 0, amt]]);
    if (day !== "2026-12-20") await postJournal(ctx, day, `CIT instalment paid to GRA - Q${Math.ceil(Number(day.slice(5, 7)) / 3)}`, [["2500", amt], ["1010", 0, amt]]);
  }
}

async function finish(ctx) {
  const rates = list(await api("GET", "/core/accounting/tax/ghana/cit/rates"));
  const rate = rates.find((r) => Number(r.tax_rate) === 25 || Number(r.tax_rate) === 0.25) || rates[0];
  await tryApi("PUT", "/core/accounting/tax/ghana/cit/settings", {
    enabled: true, basisPeriodStartMonth: 1, basisPeriodEndMonth: 12, citPayableAccountId: ctx.acct["2500"], citExpenseAccountId: ctx.acct["5600"],
    defaultRateVersionId: rate?.id, industryRateReviewed: true,
  });
  await tryApi("POST", "/core/accounting/tax/ghana/cit/computations", { taxYear: 2026, basisPeriodStart: "2026-01-01", basisPeriodEnd: "2026-12-31" });
}

module.exports = { prepare, finish };
