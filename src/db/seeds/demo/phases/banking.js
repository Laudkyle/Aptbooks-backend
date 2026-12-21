// Banking: one statement per bank account per month, built from what actually hit each bank GL,
// so the lines can be matched. Past months are matched, validated, locked and reconciled.
// The latest month (December) is left unmatched, with a few bank-only items, for testing
// auto reconciliation and the matching screens. November is half matched.
const { api, tryApi } = require("../lib/harness");
const { R, D } = require("../lib/rand");

async function prepare(ctx) {
  // One demo user runs everything, so treasury transfers skip the second-person checks here.
  await tryApi("PUT", "/modules/banking/treasury/controls", { enforceMakerChecker: false, requireExecutionByDifferentUser: false, requirePaymentRunApproval: false, requireTransferApproval: false });
  for (const [name, amountTolerance, dateWindowDays, descriptionSimilarityMin, priority] of [
    ["Exact amount, same week", 0, 7, 0.3, 10], ["MoMo collections (1 cedi tolerance)", 1, 3, 0.2, 20], ["Bank charges (loose)", 5, 10, 0, 90],
  ]) {
    await tryApi("POST", "/modules/banking/matching/rules", { name, is_active: true, amount_tolerance: amountTolerance, date_window_days: dateWindowDays, description_similarity_min: descriptionSimilarityMin, priority });
  }
}

async function bankLines(ctx, bank, from, to) {
  const { pool } = require("../../../pool");
  const { rows } = await pool.query(
    `SELECT j.id AS je_id, j.entry_date::date::text AS d, j.memo, SUM(l.debit - l.credit)::numeric(18,2)::text AS amount,
            MIN(l.description) AS line_desc
       FROM journal_entries j JOIN journal_entry_lines l ON l.journal_entry_id=j.id
      WHERE j.organization_id=$1 AND j.status='posted' AND l.account_id=$2 AND j.entry_date BETWEEN $3 AND $4
      GROUP BY j.id, j.entry_date, j.memo HAVING SUM(l.debit - l.credit) <> 0
      ORDER BY j.entry_date, j.created_at`, [ctx.orgId, bank.gl, from, to]);
  return rows;
}

async function glBalanceBefore(ctx, gl, day) {
  const { pool } = require("../../../pool");
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(l.debit - l.credit),0)::numeric(18,2)::text AS bal FROM journal_entry_lines l JOIN journal_entries j ON j.id=l.journal_entry_id
      WHERE j.organization_id=$1 AND j.status='posted' AND l.account_id=$2 AND j.entry_date < $3`, [ctx.orgId, gl, day]);
  return Number(rows[0].bal);
}

function bankText(bank, row) {
  const memo = (row.memo || row.line_desc || "").slice(0, 80);
  if (bank.name === "MoMo") return `MOMO ${memo.toUpperCase()}`.slice(0, 120);
  return `${Number(row.amount) > 0 ? "CR" : "DR"} ${memo}`.slice(0, 120);
}

async function statementFor(ctx, key, bank, from, to, mode) {
  const rows = await bankLines(ctx, bank, from, to);
  if (!rows.length) return;
  const opening = await glBalanceBefore(ctx, bank.gl, from);
  const lines = rows.map((r, i) => ({
    // The trailing number keeps each line unique (the line hash ignores the reference).
    txnDate: r.d, amount: r.amount, description: `${bankText(bank, r).slice(0, 100)} #${i + 1}`,
    reference: `${bank.name.slice(0, 3).toUpperCase()}${r.d.replace(/-/g, "")}${String(i + 1).padStart(4, "0")}`,
    externalId: `${bank.name}-${r.je_id}`, jeId: r.je_id,
  }));
  if (mode === "open") {
    // Bank-only items not yet in the books: charges, interest, a returned cheque.
    lines.push({ txnDate: D.add(to, -2), amount: (-R.int(25, 180)).toFixed(2), description: `${bank.name === "MoMo" ? "MOMO E-LEVY" : "DR SERVICE CHARGE"} ${to.slice(0, 7)}`, reference: `X${R.int(100000, 999999)}` });
    lines.push({ txnDate: D.add(to, -1), amount: R.int(40, 300).toFixed(2), description: "CR INTEREST CREDITED", reference: `X${R.int(100000, 999999)}` });
  }
  const movement = lines.reduce((s, l) => s + Number(l.amount), 0);
  const closing = Math.round((opening + movement) * 100) / 100;
  const st = await api("POST", "/modules/banking/statements", {
    bankAccountId: bank.id, statementDate: to, openingBalance: opening.toFixed(2), closingBalance: closing.toFixed(2),
    externalStatementId: `${bank.name.toUpperCase()}-${key}`,
  });
  const stId = st.id || st.data?.id;
  const inserted = [];
  for (let i = 0; i < lines.length; i += 200) {
    const out = await api("POST", `/modules/banking/statements/${stId}/lines`, { lines: lines.slice(i, i + 200).map(({ jeId, ...l }) => l) });
    inserted.push(...(Array.isArray(out) ? out : out.data || out.lines || []));
  }
  ctx.count.statementLines = (ctx.count.statementLines || 0) + inserted.length;
  ctx.count.statements = (ctx.count.statements || 0) + 1;
  if (mode === "open") return;

  // Match lines to their journals (all of them for closed months, about half for "partial").
  const byExt = new Map(inserted.map((l) => [l.external_id || l.externalId, l.id]));
  let matched = 0;
  for (const l of lines) {
    const lineId = byExt.get(l.externalId);
    if (!lineId || !l.jeId) continue;
    if (mode === "partial" && R.chance(0.5)) continue;
    if (await tryApi("POST", `/modules/banking/statements/lines/${lineId}/match`, { journalEntryId: l.jeId, method: "manual", reason: "Seeded match" })) matched++;
  }
  ctx.count.matchedLines = (ctx.count.matchedLines || 0) + matched;
  if (mode !== "closed") return;
  await tryApi("POST", `/modules/banking/statements/${stId}/validate`, {});
  // One reconciliation per account per accounting period, against the statement that ends it.
  const rec = to === ctx.periodEnd(to) && await tryApi("POST", "/modules/banking/reconciliations", { bankAccountId: bank.id, periodId: ctx.periodFor(to), statementId: stId });
  const recId = rec?.id || rec?.data?.id || rec?.reconciliation?.id;
  if (recId) await tryApi("POST", `/modules/banking/reconciliations/${recId}/close`, { note: `Reconciled ${key}` });
  await tryApi("POST", `/modules/banking/statements/${stId}/lock`, {});
}

async function finish(ctx) {
  const months = [];
  for (let m = D.monthStart(ctx.start); m <= ctx.end; m = D.add(D.monthEnd(m), 1)) months.push(m);
  for (const m of months) {
    const from = m < ctx.start ? ctx.start : m;
    const to = D.min(D.monthEnd(m), ctx.end);
    const isLast = m === months[months.length - 1];
    const isPrev = m === months[months.length - 2];
    const mode = isLast ? "open" : isPrev ? "partial" : "closed";
    for (const bank of Object.values(ctx.banks)) {
      try { await statementFor(ctx, m.slice(0, 7), bank, from, to, mode); } catch (e) { ctx.warn(e); }
    }
    console.log(`  statements ${m.slice(0, 7)} (${mode})`);
  }
}

module.exports = { prepare, finish };
