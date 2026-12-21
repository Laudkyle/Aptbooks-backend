// Phase 2: day-by-day trading activity. Every document is created and posted through
// the API, so each one produces its own balanced journal entry.
const { api, tryApi } = require("../lib/harness");
const { R, D } = require("../lib/rand");
const data = require("../lib/data");

const MIN_JOURNALS_PER_DAY = Number(process.env.SEED_MIN_JOURNALS_PER_DAY || 60);

function seasonFactor(day) {
  const m = Number(day.slice(5, 7));
  const growth = 0.85 + (m - 2) * 0.03;           // business grows through the year
  const season = { 3: 0.95, 4: 1.05, 6: 0.9, 7: 0.92, 9: 1.05, 11: 1.15, 12: 1.4 }[m] || 1;
  const dow = D.dow(day);
  const weekday = dow === 0 ? 0.45 : dow === 6 ? 0.75 : 1;
  return growth * season * weekday;
}

function pickCustomer(ctx) {
  return R.weighted(ctx.customers.map((c) => [c, c.weight]));
}

async function postJournal(ctx, day, memo, lines, typeCode = "GENERAL") {
  const je = await api("POST", "/core/accounting/journals", {
    periodId: ctx.periodFor(day), entryDate: day, memo, typeCode,
    lines: lines.map(([code, debit, credit, description]) => ({
      accountId: ctx.acct[code], description: description || memo,
      ...(debit ? { debit: Number(debit).toFixed(2) } : {}), ...(credit ? { credit: Number(credit).toFixed(2) } : {}),
    })),
  });
  const id = je.journalId || je.id;
  await api("POST", `/core/accounting/journals/${id}/post`, {});
  ctx.count.journals++;
  return id;
}

async function createInvoice(ctx, day) {
  const cust = pickCustomer(ctx);
  const lines = [];
  const nLines = R.weighted([[1, 3], [2, 4], [3, 3], [4, 1]]);
  const useServices = R.chance(0.25);
  for (let i = 0; i < nLines; i++) {
    if (useServices) {
      const [desc, min, max] = R.pick(data.services);
      lines.push({ description: desc, quantity: "1", unitPrice: R.money(min, max, 10), revenueAccountId: ctx.acct["4010"], taxCodeId: ctx.tax.GH_VAT_EFFECTIVE_20, supplyType: "services" });
    } else {
      const p = R.pick(ctx.products);
      let qty = R.int(1, 40);
      if (p.itemId && ctx.inv) {
        const item = ctx.inv.items.find((x) => x.id === p.itemId);
        const free = item.onHand.main - ((ctx.soldToday || {})[item.id] || 0);
        qty = Math.min(qty, free);
        if (qty <= 0) continue;
        ctx.soldToday = ctx.soldToday || {};
        ctx.soldToday[item.id] = (ctx.soldToday[item.id] || 0) + qty;
      }
      lines.push({
        itemId: p.itemId || undefined,
        description: p.name, quantity: String(qty), unitPrice: (p.price * (R.chance(0.2) ? 0.95 : 1)).toFixed(2),
        revenueAccountId: ctx.acct["4000"], taxCodeId: R.chance(0.92) ? ctx.tax.GH_VAT_EFFECTIVE_20 : ctx.tax.GH_VAT_EXEMPT_0,
        supplyType: "goods",
      });
    }
  }
  if (!lines.length) return;
  if (!useServices && R.chance(0.2)) {
    lines.push({ description: "Delivery charge", quantity: "1", unitPrice: R.money(50, 400, 10), revenueAccountId: ctx.acct["4020"], taxCodeId: ctx.tax.GH_VAT_EFFECTIVE_20, supplyType: "services" });
  }
  const inv = await api("POST", "/modules/transactions/invoices", {
    customerId: cust.id, invoiceDate: day, dueDate: D.add(day, cust.termDays), memo: R.chance(0.3) ? `PO ${R.int(10000, 99999)}` : undefined,
    pricingMode: "exclusive", lines,
  });
  const issued = await api("POST", `/modules/transactions/invoices/${inv.id}/issue`, {});
  ctx.count.invoices++;
  ctx.openInvoices.push({
    id: inv.id, customerId: cust.id, total: Number(issued.net_settlement_total || issued.total || inv.total), due: D.add(day, cust.termDays), date: day,
    // Some customers pay late, a few never pay (bad debts / overdue AR for aging).
    payOn: R.chance(0.07) ? "9999-12-31" : D.add(day, Math.max(0, cust.termDays + R.int(-10, 25))),
  });
}

function receiptChannel(ctx) {
  return R.weighted([
    [{ method: "BANK", gl: "1010", bank: "gcb" }, 45],
    [{ method: "MOMO", gl: "1020", bank: "momo" }, 30],
    [{ method: "BANK", gl: "1011", bank: "eco" }, 15],
    [{ method: "CASH", gl: "1000", bank: null }, 10],
  ]);
}

async function receivePayments(ctx, day, maxCount) {
  const due = ctx.openInvoices.filter((i) => i.payOn <= day).slice(0, maxCount);
  for (const inv of due) {
    const ch = receiptChannel(ctx);
    const partial = R.chance(0.12);
    const amount = partial ? Math.round(inv.total * R.float() * 0.7 * 100) / 100 + 1 : inv.total;
    const rc = await tryApi("POST", "/modules/transactions/customer-receipts", {
      customerId: inv.customerId, receiptDate: day, paymentMethodId: ctx.pm[ch.method], cashAccountId: ctx.acct[ch.gl],
      amountTotal: amount.toFixed(2), memo: ch.method === "MOMO" ? `MoMo ref ${R.int(1000000000, 9999999999)}` : undefined,
      allocations: [{ invoiceId: inv.id, amountApplied: amount.toFixed(2) }],
    });
    if (!rc) { inv.payOn = "9999-12-31"; continue; }
    const posted = await tryApi("POST", `/modules/transactions/customer-receipts/${rc.id}/post`, {});
    if (!posted) continue;
    ctx.count.receipts++;
    if (partial) { inv.total = Math.round((inv.total - amount) * 100) / 100; inv.payOn = D.add(day, R.int(7, 30)); }
    else ctx.openInvoices.splice(ctx.openInvoices.indexOf(inv), 1);
  }
}

async function createBill(ctx, day, vendor, type) {
  const [desc, code, min, max, taxed] = type;
  const isStock = code === "1200";
  const lines = isStock
    ? R.shuffle(ctx.products).slice(0, R.int(1, 4)).map((p) => ({
        description: `${p.name} - restock`, quantity: String(R.int(10, 120)), unitPrice: p.cost.toFixed(2),
        expenseAccountId: ctx.acct["1200"], taxCodeId: ctx.tax.GH_VAT_EFFECTIVE_20, supplyType: "goods",
      }))
    : [{ description: desc, quantity: "1", unitPrice: R.money(min, max, 5), expenseAccountId: ctx.acct[code], taxCodeId: taxed ? ctx.tax.GH_VAT_EFFECTIVE_20 : undefined, supplyType: "services" }];
  const bill = await api("POST", "/modules/transactions/bills", {
    vendorId: vendor.id, billDate: day, dueDate: D.add(day, vendor.category === "rent" ? 5 : R.pick([7, 14, 30, 30, 45])),
    supplierReference: `${vendor.name.split(" ")[0].toUpperCase().slice(0, 4)}-${R.int(10000, 99999)}`, pricingMode: "exclusive", lines,
  });
  const issued = await api("POST", `/modules/transactions/bills/${bill.id}/issue`, {});
  ctx.count.bills++;
  ctx.openBills.push({ id: bill.id, vendorId: vendor.id, total: Number(issued.net_settlement_total || issued.total || bill.total), payOn: D.add(day, R.int(3, 40)) });
}

async function payBills(ctx, day, maxCount) {
  const due = ctx.openBills.filter((b) => b.payOn <= day).slice(0, maxCount);
  if (!due.length) return;
  const bal = await glBalances(ctx);
  // Amount each account must keep after a payment; MoMo is only used for small bills.
  const keep = { 1010: 30000, 1011: 30000, 1020: 3000 };
  const canPay = (code, amount) => (code !== "1020" || amount <= 3000) && (bal[code] || 0) - amount >= keep[code];
  for (const b of due) {
    let ch = R.weighted([[["BANK", "1010"], 55], [["BANK", "1011"], 25], [["MOMO", "1020"], 12], [["CHEQUE", "1010"], 8]]);
    if (!canPay(ch[1], b.total)) ch = [["BANK", "1010"], ["BANK", "1011"]].find(([, code]) => canPay(code, b.total));
    if (!ch) continue; // Not enough in the bank today: the bill stays open and is retried tomorrow.
    bal[ch[1]] -= b.total;
    const vp = await tryApi("POST", "/modules/transactions/vendor-payments", {
      vendorId: b.vendorId, paymentDate: day, paymentMethodId: ctx.pm[ch[0]], cashAccountId: ctx.acct[ch[1]],
      amountTotal: b.total.toFixed(2), allocations: [{ billId: b.id, amountApplied: b.total.toFixed(2) }],
    });
    if (!vp) { b.payOn = "9999-12-31"; continue; }
    if (await tryApi("POST", `/modules/transactions/vendor-payments/${vp.id}/post`, {})) ctx.count.vendorPayments++;
    ctx.openBills.splice(ctx.openBills.indexOf(b), 1);
  }
}

// Everyday manual journals a Ghanaian SME posts: cash sales, MoMo/bank charges, petty cash, sweeps.
const JOURNAL_TEMPLATES = [
  [8, (day) => { const net = Number(R.money(80, 1500, 5)); const tax = Math.round(net * 20) / 100;
    return ["Cash sales - shop counter", [["1000", net + tax], ["4000", 0, net, "Counter sales"], ["2200", 0, tax, "VAT/NHIL/GETFund on cash sales"]]]; }],
  [6, (day) => { const net = Number(R.money(50, 900, 5)); const tax = Math.round(net * 20) / 100;
    return ["MoMo merchant sales", [["1020", net + tax], ["4000", 0, net, "MoMo till sales"], ["2200", 0, tax, "VAT/NHIL/GETFund on MoMo sales"]]]; }],
  [4, () => { const a = R.money(2, 45, 0.5); return ["MoMo transaction charges and E-Levy", [["5440", a], ["1020", 0, a]]]; }],
  [3, () => { const a = R.money(5, 120, 0.5); return ["GCB bank charges", [["5440", a], ["1010", 0, a]]]; }],
  [2, () => { const a = R.money(5, 80, 0.5); return ["Ecobank SMS alert and COT charges", [["5440", a], ["1011", 0, a]]]; }],
  [3, () => { const a = R.money(20, 350, 5); return ["Petty cash - transport and T&T", [["5420", a], ["1030", 0, a]]]; }],
  [2, () => { const a = R.money(15, 250, 5); return ["Petty cash - office refreshments", [["5120", a], ["1030", 0, a]]]; }],
  [2, () => { const a = R.money(10, 200, 5); return ["Petty cash - cleaning materials", [["5520", a], ["1030", 0, a]]]; }],
  [1, () => { const a = R.money(100, 1200, 10); return ["Fuel purchased with cash", [["5420", a], ["1000", 0, a]]]; }],
  [1, () => { const a = R.money(200, 2000, 50); return ["Staff advance paid by MoMo", [["1180", a], ["1020", 0, a]]]; }],
  [1, () => { const a = R.money(150, 1500, 50); return ["Staff advance recovered from salary", [["1000", a], ["1180", 0, a]]]; }],
];

async function glBalances(ctx) {
  const { pool } = require("../../../pool");
  const { rows } = await pool.query(
    `SELECT a.code, COALESCE(SUM(l.debit - l.credit),0)::float AS bal
       FROM chart_of_accounts a
       LEFT JOIN journal_entry_lines l ON l.account_id = a.id
       LEFT JOIN journal_entries j ON j.id = l.journal_entry_id AND j.status='posted'
      WHERE a.organization_id=$1 AND a.code IN ('1000','1010','1011','1020','1030') AND (l.id IS NULL OR j.id IS NOT NULL)
      GROUP BY a.code`, [ctx.orgId]);
  return Object.fromEntries(rows.map((r) => [r.code, r.bal]));
}

// Keep cash, MoMo and petty cash at sensible levels by sweeping/topping up as a real business would.
async function treasurySweeps(ctx, day) {
  const b = await glBalances(ctx);
  const cash = b["1000"] || 0, momo = b["1020"] || 0, petty = b["1030"] || 0, gcb = b["1010"] || 0, eco = b["1011"] || 0;
  if (cash > 8000) { const a = (Math.floor((cash - R.int(2000, 5000)) / 100) * 100).toFixed(2); await postJournal(ctx, day, "Cash deposited to GCB", [["1010", a], ["1000", 0, a]]); }
  if (cash < 1500) { const a = "3000.00"; await postJournal(ctx, day, "Cash withdrawn from GCB for till float", [["1000", a], ["1010", 0, a]]); }
  if (momo > 20000) { const a = (Math.floor((momo - R.int(9000, 13000)) / 100) * 100).toFixed(2); await viaTransit(ctx, day, "1020", "1011", a, "MoMo wallet sweep to Ecobank"); }
  if (momo < 7000) { const a = "10000.00"; await viaTransit(ctx, day, "1011", "1020", a, "Ecobank to MoMo wallet float top-up"); }
  if (petty < 2500) { const a = "3000.00"; await postJournal(ctx, day, "Petty cash top-up from GCB", [["1030", a], ["1010", 0, a]]); }
  if (gcb < 60000 && eco > 120000) await bankTransfer(ctx, day, "eco", "gcb", "50000.00", "Transfer Ecobank to GCB");
  if (eco < 120000 && gcb > 350000) await bankTransfer(ctx, day, "gcb", "eco", "150000.00", "Transfer GCB to Ecobank");
  if (momo <= 20000 && D.dow(day) === 5 && R.chance(0.5)) await bankTransfer(ctx, day, "momo", "gcb", (Math.max(0, Math.floor(((b["1020"] || 0) - 8000) / 1000)) * 1000).toFixed(2), "Weekly MoMo settlement to GCB");
}

// A journal can be matched to one bank statement line only, so money moving between two bank
// accounts is booked as two journals through cash in transit. Each side then reconciles.
async function viaTransit(ctx, day, fromCode, toCode, amount, memo) {
  await postJournal(ctx, day, `${memo} (sent)`, [["1040", amount], [fromCode, 0, amount]]);
  await postJournal(ctx, day, `${memo} (received)`, [[toCode, amount], ["1040", 0, amount]]);
}

// The last two months use treasury bank transfers (draft -> submit -> post). Earlier months are
// fully reconciled, so they go through cash in transit instead.
async function bankTransfer(ctx, day, from, to, amount, memo) {
  if (Number(amount) <= 0) return;
  const code = { gcb: "1010", eco: "1011", momo: "1020" };
  if (day < D.monthStart(D.add(D.monthStart(ctx.end), -1))) return viaTransit(ctx, day, code[from], code[to], amount, memo);
  ctx.seqTransfer = (ctx.seqTransfer || 0) + 1;
  const t = await tryApi("POST", "/modules/banking/treasury/bank-transfers", {
    code: `TRF-${String(ctx.seqTransfer).padStart(5, "0")}`, fromBankAccountId: ctx.banks[from].id, toBankAccountId: ctx.banks[to].id,
    transferDate: day, amount, feeAmount: from === "momo" ? "0" : "10.00", feeAccountId: ctx.acct["5440"], reference: `TRF${day.replace(/-/g, "")}`, memo,
  });
  const id = t && (t.id || t.data?.id);
  if (id && await tryApi("POST", `/modules/banking/treasury/bank-transfers/${id}/submit`, {})) {
    if (await tryApi("POST", `/modules/banking/treasury/bank-transfers/${id}/post`, {})) { ctx.count.bankTransfers = (ctx.count.bankTransfers || 0) + 1; return; }
  }
  await viaTransit(ctx, day, code[from], code[to], amount, memo);
}

async function randomJournal(ctx, day) {
  const tpl = R.weighted(JOURNAL_TEMPLATES.map(([w, f]) => [f, w]));
  const [memo, lines] = tpl(day);
  await postJournal(ctx, day, memo, lines);
}

async function monthStartItems(ctx, day) {
  const byCat = (cat) => ctx.vendors.filter((v) => v.category === cat);
  // Rent, security, cleaning, internet: monthly bills on the 1st working days.
  for (const cat of ["rent", "security", "cleaning", "telecom", "utilities", "insurance"]) {
    for (const v of byCat(cat).slice(0, cat === "insurance" ? 1 : 2)) {
      if (cat === "insurance" && !["01", "04", "07", "10"].includes(day.slice(5, 7))) continue;
      await createBill(ctx, day, v, R.pick(data.expenseTypes[cat]));
    }
  }
}

async function monthEndItems(ctx, day) {
  // Month-end accruals and loan interest
  const interest = R.money(2800, 3400, 10);
  await postJournal(ctx, day, "GCB term loan interest for the month", [["5530", interest], ["2400", 0, interest]]);
  const loanRepay = "8500.00";
  await postJournal(ctx, day, "GCB term loan instalment", [["2400", loanRepay], ["1010", 0, loanRepay]]);
  const accr = R.money(1500, 6000, 50);
  await postJournal(ctx, day, "Accrued utilities (month-end)", [["5410", accr], ["2300", 0, accr]], "ADJUSTMENT");
  await postJournal(ctx, D.add(day, 1) <= ctx.end ? D.add(day, 1) : day, "Reverse accrued utilities", [["2300", accr], ["5410", 0, accr]], "ADJUSTMENT");
  const intInc = R.money(150, 900, 5);
  await postJournal(ctx, day, "Interest earned on Ecobank call account", [["1011", intInc], ["4100", 0, intInc]]);
}

async function countJournalsOn(ctx, day) {
  const { pool } = require("../../../pool");
  const { rows } = await pool.query(
    `SELECT count(*)::int n FROM journal_entries WHERE organization_id=$1 AND entry_date=$2 AND status='posted'`, [ctx.orgId, day]);
  return rows[0].n;
}

async function runDay(ctx, day) {
  const f = seasonFactor(day);
  if (day === ctx.start) {
    await postJournal(ctx, day, "Opening balances b/f", [
      // Brought-forward fixed assets are added by the assets phase (acquired against retained earnings).
      // Ecobank and MoMo get their own journals so each one matches its own bank statement.
      ["1010", 485000], ["1000", 12500], ["1030", 2000],
      ["3100", 200000], ["2400", 0, 450000], ["3000", 0, 249500],
    ]);
    await postJournal(ctx, day, "Opening balance b/f - Ecobank", [["1011", 212000], ["3000", 0, 212000]]);
    await postJournal(ctx, day, "Opening balance b/f - MoMo wallet", [["1020", 38500], ["3000", 0, 38500]]);
  }
  if (day.slice(8) === "01" || (day.slice(8) === "02" && D.dow(day) === 1)) {
    if (day.slice(8) === "01") await monthStartItems(ctx, day);
  }

  const nInvoices = Math.max(1, Math.round(13 * f + R.int(-2, 3)));
  const nBills = Math.max(1, Math.round(5 * f + R.int(-1, 2)));
  for (let i = 0; i < nInvoices; i++) await createInvoice(ctx, day).catch((e) => ctx.warn(e));
  for (let i = 0; i < nBills; i++) {
    const cat = R.weighted([["stock", ctx.inv ? 0 : 6], ["fuel", 3], ["supplies", 2], ["repairs", 1], ["marketing", 1], ["logistics", 1], ["it", 0.5], ["professional", 0.3]]);
    const v = R.pick(ctx.vendors.filter((x) => x.category === cat));
    await createBill(ctx, day, v, R.pick(data.expenseTypes[cat])).catch((e) => ctx.warn(e));
  }
  await receivePayments(ctx, day, Math.round(16 * Math.max(f, 0.6)));
  await payBills(ctx, day, 10);
  if (day === D.monthEnd(day)) await monthEndItems(ctx, day).catch((e) => ctx.warn(e));
  if (ctx.onDay) for (const fn of ctx.onDay) await fn(ctx, day).catch((e) => ctx.warn(e));

  await treasurySweeps(ctx, day).catch((e) => ctx.warn(e));

  // Top up with everyday journals so every day has at least MIN_JOURNALS_PER_DAY posted entries.
  const target = MIN_JOURNALS_PER_DAY + R.int(0, 8);
  let have = await countJournalsOn(ctx, day);
  while (have < target) {
    await randomJournal(ctx, day).catch((e) => ctx.warn(e));
    have++;
  }
}

module.exports = { runDay, postJournal, glBalances };
