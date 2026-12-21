// Automation: recurring journals (run on schedule through the API), classification rules
// and a log of classified bank/bill descriptions, smart notification rules, auto
// reconciliation and document matching profiles, run at the end over the seeded data.
const { api, tryApi, list } = require("../lib/harness");
const { R, D } = require("../lib/rand");

function jl(ctx, rows) {
  return rows.map(([code, debit, credit, description]) => ({
    accountId: ctx.acct[code], description, ...(debit ? { debit: Number(debit).toFixed(2) } : {}), ...(credit ? { credit: Number(credit).toFixed(2) } : {}),
  }));
}

async function prepare(ctx) {
  const au = (ctx.automation = { recurring: [] });
  const { postJournal } = require("./daily");
  // Annual insurance prepaid at the start, amortised monthly by a recurring journal.
  ctx.onDay.push(onDay);
  au.defs = [
    ["REC-CLEAN", "Office cleaning retainer", "monthly", { dayOfMonth: 5 }, "2026-03-05", true,
      [["5520", 1200, 0, "Monthly cleaning retainer - Zoomlion"], ["1010", 0, 1200, "Monthly cleaning retainer - Zoomlion"]]],
    ["REC-INSUR", "Insurance prepayment amortisation", "monthly", { dayOfMonth: 28 }, "2026-02-28", true,
      [["5490", 2500, 0, "Insurance expense for the month"], ["1170", 0, 2500, "Release of prepaid insurance"]]],
    ["REC-HOST", "Website hosting and Microsoft 365", "monthly", { dayOfMonth: 10 }, "2026-03-10", true,
      [["5480", 1850, 0, "Hosting and Microsoft 365 subscription"], ["1011", 0, 1850, "Hosting and Microsoft 365 subscription"]]],
    ["REC-TRANS", "Weekly staff transport float", "weekly", { weekday: 1 }, "2026-02-23", true,
      [["5420", 650, 0, "Weekly staff transport float"], ["1000", 0, 650, "Weekly staff transport float"]]],
    ["REC-AUDIT", "Quarterly audit fee accrual (draft for review)", "interval_days", { intervalDays: 91 }, "2026-03-31", false,
      [["5480", 9000, 0, "Accrued audit fee for the quarter"], ["2300", 0, 9000, "Accrued audit fee for the quarter"]]],
    ["REC-DIRFEE", "Directors' sitting allowance", "monthly", { dayOfMonth: 22 }, "2026-12-22", true,
      [["5120", 4000, 0, "Directors' sitting allowance"], ["1010", 0, 4000, "Directors' sitting allowance"]]],
  ];
  au.prepaid = false;
  for (const [code, name, scheduleType, extra, startDate, autoPost, lines] of au.defs) {
    const r = await api("POST", "/modules/automation/recurring-transactions", {
      code, name, description: name, sourceType: "journal_payload", scheduleType, ...extra, startDate, nextRunDate: startDate, autoPost, isEnabled: true,
      journalPayload: { memo: name, lines: jl(ctx, lines) },
    });
    au.recurring.push({ id: (r.data || r).id, next: startDate, scheduleType, extra });
  }

  // Classification rules (used by the AI classification page and for bank line suggestions)
  const rules = [
    ["Fuel and transport", "fuel goil star oil petrol diesel transport", "5420"], ["Electricity and water", "ecg electricity prepaid water gwcl", "5410"],
    ["Telecom and data", "mtn vodafone telecel airtime data internet", "5430"], ["Bank and MoMo charges", "charge e-levy elevy cot sms alert service fee", "5440"],
    ["Rent", "rent landlord lease", "5400"], ["Salaries", "salary salaries payroll wages", "5100"], ["Stationery and office supplies", "stationery toner paper printer office", "5450"],
    ["Advertising", "radio advert joy fm graphic marketing", "5470"], ["Security", "guard security securicor", "5510"], ["Customer receipts (MoMo)", "momo merchant collection till", "4000"],
    ["Professional fees", "audit legal consultant accountant fees", "5480"], ["Vehicle repairs", "toyota service repairs tyre mechanic", "5460"],
  ];
  for (let i = 0; i < rules.length; i++) {
    const [name, keywordPattern, code] = rules[i];
    await tryApi("POST", "/modules/automation/ai-classification/rules", {
      name, targetKind: "transaction", keywordPattern, priority: 10 + i * 5, isActive: true,
      output: { classification: name, accountId: ctx.acct[code], accountCode: code },
    });
  }

  // Smart notification rules
  for (const [code, name, triggerType, severity, config] of [
    ["LOW-BAL-GCB", "GCB balance below GHS 50,000", "low_bank_balance", "warning", { threshold: 50000 }],
    ["REC-DUE", "Recurring journals due this week", "recurring_due", "info", { maxItems: 20 }],
    ["LOW-BAL-ALL", "Any bank or wallet below GHS 5,000", "low_bank_balance", "critical", { threshold: 5000 }],
  ]) {
    await tryApi("POST", "/modules/automation/smart-notifications/rules", { code, name, triggerType, severity, config, isEnabled: true, targetUserId: ctx.userId });
  }
}

async function onDay(ctx, day) {
  const au = ctx.automation;
  if (!au.prepaid && day >= ctx.start) {
    au.prepaid = true;
    const { postJournal } = require("./daily");
    await postJournal(ctx, day, "Annual insurance premium prepaid (SIC)", [["1170", 30000], ["1010", 0, 30000]]);
  }
  for (const r of au.recurring) {
    while (r.next <= day && r.next <= ctx.end) {
      const out = await api("POST", `/modules/automation/recurring-transactions/${r.id}/run`, { runDate: r.next });
      ctx.count.recurringRuns = (ctx.count.recurringRuns || 0) + 1;
      r.next = (out.data || out).nextRunDate || D.add(r.next, 30);
    }
  }
  // Classify a few descriptions each day so the classification log fills up.
  if (R.chance(0.6)) {
    const samples = ["GOIL fuel Ridge station", "ECG prepaid token", "MTN airtime bundle", "MOMO E-LEVY charge", "Toyota service centre repairs",
      "Joy FM advert slot", "Office stationery Melcom", "Securicor guard services", "Unknown transfer from 0244xxxxxx", "Salary payment"];
    for (let i = 0; i < R.int(1, 4); i++) {
      if (await tryApi("POST", "/modules/automation/ai-classification/classify", { text: R.pick(samples), sourceKind: "transaction" })) ctx.count.classifications = (ctx.count.classifications || 0) + 1;
    }
  }
}

async function finish(ctx) {
  // Auto reconciliation profiles per bank account, then run them on the open (December) statements.
  for (const [key, bank] of Object.entries(ctx.banks)) {
    const p = await tryApi("POST", "/modules/automation/auto-reconciliation/profiles", {
      name: `${bank.name} auto-match`, bankAccountId: bank.id, minConfidenceScore: key === "momo" ? 0.6 : 0.75, lookbackDays: 45, maxSuggestionsPerLine: 3, isEnabled: true,
    });
    const id = p?.data?.id || p?.id;
    if (id) await tryApi("POST", `/modules/automation/auto-reconciliation/profiles/${id}/run`, { runDate: ctx.end });
  }
  // Document matching profiles (invoices to receipts, bills to payments) and a run
  for (const [name, sourceType, targetType] of [["Invoices to receipts", "invoice", "customer_receipt"], ["Bills to payments", "bill", "vendor_payment"]]) {
    const p = await tryApi("POST", "/modules/automation/document-matching/profiles", { name, sourceType, targetType, dateWindowDays: 45, amountTolerance: 1, minConfidenceScore: 0.7, isEnabled: true });
    const id = p?.data?.id || p?.id;
    if (id) await tryApi("POST", `/modules/automation/document-matching/profiles/${id}/run`, {});
  }
  await tryApi("POST", "/modules/automation/smart-notifications/run", {});
}

module.exports = { prepare, finish };
