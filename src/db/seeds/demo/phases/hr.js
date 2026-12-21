// HR and payroll: departments, grades, positions, ~28 employees, allowances, leave,
// a monthly Ghana payroll (PAYE, SSNIT, Tier 2) posted to the ledger, salaries paid from GCB.
const { api, tryApi, list } = require("../lib/harness");
const { R, D } = require("../lib/rand");
const data = require("../lib/data");

const DEPTS = [["FIN", "Finance and Accounts"], ["SAL", "Sales and Marketing"], ["WHS", "Warehouse and Logistics"], ["ADM", "Administration and HR"], ["KSI", "Kumasi Branch"]];
const GRADES = [["G1", "Junior Staff", 2000, 3500], ["G2", "Senior Staff", 3500, 7000], ["G3", "Management", 7000, 15000], ["G4", "Executive", 15000, 30000]];
const POSITIONS = [
  ["MD", "Managing Director", "ADM", "G4", 26000, 1], ["FM", "Finance Manager", "FIN", "G3", 13500, 1], ["ACC", "Accountant", "FIN", "G2", 6200, 2],
  ["ACO", "Accounts Officer", "FIN", "G1", 3400, 2], ["SM", "Sales Manager", "SAL", "G3", 11000, 1], ["SR", "Sales Representative", "SAL", "G2", 4200, 5],
  ["WM", "Warehouse Manager", "WHS", "G3", 8500, 1], ["SK", "Storekeeper", "WHS", "G1", 3000, 3], ["DRV", "Driver", "WHS", "G1", 2600, 4],
  ["HRO", "HR and Admin Officer", "ADM", "G2", 5200, 1], ["BM", "Branch Manager - Kumasi", "KSI", "G3", 9000, 1], ["BSA", "Branch Sales Assistant", "KSI", "G1", 2800, 3],
  ["SEC", "Front Desk / Receptionist", "ADM", "G1", 2400, 1],
];

async function prepare(ctx) {
  const hr = (ctx.hr = { employees: [], dept: {}, grade: {}, pos: {} });
  await tryApi("PATCH", "/modules/hr/payroll/ghana/settings", {
    enabled: true, payeEnabled: true, ssnitEnabled: true, tier2Enabled: true,
    payePayableAccountId: ctx.acct["2220"], ssnitTier1PayableAccountId: ctx.acct["2230"], tier2PayableAccountId: ctx.acct["2250"],
    employerPensionExpenseAccountId: ctx.acct["5110"], defaultTier2SchemeName: "Petra Trust Occupational Pension Scheme",
    graTaxOffice: "Ridge Medium Taxpayer Office", employerTaxId: "C0012345678", ssnitEmployerNumber: "E1234567890",
  });
  for (const [code, name] of DEPTS) hr.dept[code] = (await api("POST", "/modules/hr/departments", { code, name })).id;
  for (const [code, name, min, max] of GRADES) hr.grade[code] = (await api("POST", "/modules/hr/grades", { code, name, currency: "GHS", min_amount: min, max_amount: max })).id;
  for (const [code, name, dept, grade] of POSITIONS) hr.pos[code] = (await api("POST", "/modules/hr/positions", { code, name, department_id: hr.dept[dept], grade_id: hr.grade[grade] })).id;

  const comps = {};
  for (const [code, name, kind, taxable, cat] of [
    ["TRANSPORT", "Transport Allowance", "earning", true, "regular"], ["HOUSING", "Housing Allowance", "earning", true, "regular"],
    ["OVERTIME", "Overtime", "earning", true, "overtime"], ["BONUS", "Performance Bonus", "earning", true, "bonus"],
    ["STAFFLOAN", "Staff Loan Repayment", "deduction", false, "other_deduction"], ["WELFARE", "Staff Welfare Dues", "deduction", false, "other_deduction"],
  ]) {
    const c = await tryApi("POST", "/modules/hr/payroll/components", {
      code, name, kind, calculation_method: "fixed", is_taxable: taxable, ghana_category: cat, pensionable: false,
      expense_account_id: kind === "earning" ? ctx.acct["5100"] : null, liability_account_id: kind === "deduction" ? ctx.acct["1180"] : null,
    });
    if (c?.id) comps[code] = c.id;
  }
  hr.comps = comps;

  let n = 0;
  for (const [code, , dept, grade, salary, count] of POSITIONS) {
    for (let k = 0; k < count; k++) {
      n++;
      const first = data.firstNames[(n * 7) % data.firstNames.length], last = data.lastNames[(n * 11) % data.lastNames.length];
      const hire = n <= 22 ? `20${R.int(18, 25)}-${String(R.int(1, 12)).padStart(2, "0")}-01` : D.add(ctx.start, R.int(40, 200));
      const e = await api("POST", "/modules/hr/employees", {
        employee_no: `EMP${String(n).padStart(4, "0")}`, first_name: first, last_name: last, email: `${first}.${last}${n}@kentetrading.local`.toLowerCase(),
        phone: data.phone(n + 400), hire_date: hire, status: "active", department_id: hr.dept[dept], position_id: hr.pos[code], grade_id: hr.grade[grade],
        expense_account_id: ctx.acct["5100"], payable_account_id: ctx.acct["2240"],
        base_salary_amount: Math.round(salary * (0.92 + R.float() * 0.16)), base_salary_currency: "GHS", base_salary_frequency: "monthly",
        bank_name: R.pick(["GCB Bank", "Ecobank Ghana", "Stanbic Bank", "Fidelity Bank", "CalBank"]), bank_account_no: String(R.int(1000000000, 9999999999)),
        tax_id: `P00${R.int(10000000, 99999999)}`, ghana_card_pin: `GHA-${R.int(700000000, 799999999)}-${R.int(1, 9)}`, ssnit_number: `C${R.int(100000000000, 999999999999)}`,
        tier2_scheme_name: "Petra Trust Occupational Pension Scheme", tier2_member_id: `PT${R.int(100000, 999999)}`, tax_residency: "resident",
      });
      const emp = { id: e.id, hire, salary, dept };
      hr.employees.push(emp);
      if (comps.TRANSPORT) await tryApi("POST", "/modules/hr/payroll/employee-components", { employee_id: e.id, component_id: comps.TRANSPORT, amount: Math.round(salary * 0.1) });
      if (comps.HOUSING && salary >= 5000) await tryApi("POST", "/modules/hr/payroll/employee-components", { employee_id: e.id, component_id: comps.HOUSING, amount: Math.round(salary * 0.15) });
      if (comps.WELFARE) await tryApi("POST", "/modules/hr/payroll/employee-components", { employee_id: e.id, component_id: comps.WELFARE, amount: 20 });
      ctx.count.employees = (ctx.count.employees || 0) + 1;
    }
  }

  // Leave types and balances
  hr.leave = {};
  for (const [code, name, paid, days] of [["ANNUAL", "Annual Leave", true, 21], ["SICK", "Sick Leave", true, 10], ["MATERNITY", "Maternity Leave", true, 84], ["CASUAL", "Casual Leave", false, 5]]) {
    const t = await tryApi("POST", "/modules/hr/leave/types", { code, name, unit: "days", is_paid: paid });
    if (!t?.id) continue;
    hr.leave[code] = t.id;
    for (const e of hr.employees) if (code !== "MATERNITY") await tryApi("POST", "/modules/hr/leave/balances", { employee_id: e.id, leave_type_id: t.id, balance_days: days, reason: "2026 entitlement" });
  }
  ctx.onDay.push(onDay);
}

async function leaveRequest(ctx, day) {
  const hr = ctx.hr;
  const e = R.pick(hr.employees.filter((x) => x.hire <= day));
  const type = R.weighted([["ANNUAL", 6], ["SICK", 3], ["CASUAL", 1]]);
  if (!hr.leave[type]) return;
  const days = type === "ANNUAL" ? R.int(3, 10) : R.int(1, 3);
  const start = D.add(day, R.int(3, 20));
  const r = await tryApi("POST", "/modules/hr/leave/requests", { employee_id: e.id, leave_type_id: hr.leave[type], start_date: start, end_date: D.add(start, days - 1), days, reason: type === "SICK" ? "Medical" : "Personal" });
  if (!r?.id) return;
  if (await tryApi("POST", `/modules/hr/leave/requests/${r.id}/submit`, {})) {
    if (R.chance(0.85) && start < ctx.end) await tryApi("POST", `/modules/hr/leave/requests/${r.id}/approve`, {});
  }
  ctx.count.leaveRequests = (ctx.count.leaveRequests || 0) + 1;
}

async function payroll(ctx, day) {
  const hr = ctx.hr;
  // Occasional overtime / December bonus
  for (const e of hr.employees) {
    if (hr.comps.OVERTIME && ["WHS", "KSI"].includes(e.dept)) {
      const amount = R.chance(0.5) ? R.int(150, 900) : 0;
      if (e.overtimeId) await tryApi("PUT", `/modules/hr/payroll/employee-components/${e.overtimeId}`, { amount });
      else e.overtimeId = (await tryApi("POST", "/modules/hr/payroll/employee-components", { employee_id: e.id, component_id: hr.comps.OVERTIME, amount }))?.id;
    }
  }
  const run = await api("POST", "/modules/hr/payroll/runs", { period_id: ctx.periodFor(day), pay_date: day, currency: "GHS" });
  const runId = run.id || run.run?.id;
  await api("POST", `/modules/hr/payroll/runs/${runId}/calculate`, {});
  // Approval is off for this org, so submitting is enough to make the run ready to post.
  await api("POST", `/modules/hr/payroll/runs/${runId}/submit-for-approval`, {});
  await api("POST", `/modules/hr/payroll/runs/${runId}/journal`, {});
  await api("POST", `/modules/hr/payroll/runs/${runId}/journal/post`, {});
  ctx.count.payrollRuns = (ctx.count.payrollRuns || 0) + 1;

  // Pay net salaries from GCB on the same day
  const { pool } = require("../../../pool");
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(l.credit - l.debit),0)::numeric(18,2) AS bal FROM journal_entry_lines l JOIN journal_entries j ON j.id=l.journal_entry_id
      WHERE j.organization_id=$1 AND j.status='posted' AND l.account_id=$2`, [ctx.orgId, ctx.acct["2240"]]);
  const net = Number(rows[0].bal);
  if (net > 0) {
    const { postJournal } = require("./daily");
    await postJournal(ctx, day, `Net salaries paid - ${day.slice(0, 7)}`, [["2240", net], ["1010", 0, net]]);
  }
}

async function remitStatutory(ctx, day) {
  // On the 14th: remit last month's PAYE, SSNIT and Tier 2.
  const prevEnd = D.add(D.monthStart(day), -1), prevStart = D.monthStart(prevEnd);
  if (prevStart < D.monthStart(ctx.start) || prevEnd < "2026-03-01") return;
  for (const type of ["PAYE", "SSNIT_TIER1", "TIER2"]) {
    const r = await tryApi("POST", "/modules/hr/payroll/ghana/remittances", { type, periodStart: prevStart, periodEnd: prevEnd });
    const id = r?.id || r?.data?.id || r?.remittance?.id;
    if (id) await tryApi("POST", `/modules/hr/payroll/ghana/remittances/${id}/paid`, { settlementAccountId: ctx.acct["1010"], paymentDate: day, paymentReference: `${type}-${prevEnd.slice(0, 7)}` });
  }
  const ret = await tryApi("POST", "/modules/hr/payroll/ghana/returns", { formCode: "DT107", periodStart: prevStart, periodEnd: prevEnd });
  const rid = ret?.id || ret?.data?.id || ret?.return?.id;
  if (rid && await tryApi("POST", `/modules/hr/payroll/ghana/returns/${rid}/finalize`, {})) {
    await tryApi("POST", `/modules/hr/payroll/ghana/returns/${rid}/filed`, { graReference: `GRA-${R.int(1000000, 9999999)}` });
  }
}

async function onDay(ctx, day) {
  if (D.dow(day) !== 0 && R.chance(0.12)) await leaveRequest(ctx, day);
  if (day.slice(8) === "14") await remitStatutory(ctx, day);
  // Pay on the 25th (or the month end if the range stops earlier)
  if (day.slice(8) === "25" && day >= "2026-02-25") await payroll(ctx, day);
}

module.exports = { prepare };
