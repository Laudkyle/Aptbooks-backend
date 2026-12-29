const Decimal = require("decimal.js");
const { AppError } = require("../../shared/errors/AppError");
const { pool } = require("../../db/pool");
const { withTransaction } = require("../../db/tx");
const { trialBalance: trialBalanceSvc } = require("../../core/accounting/ledger/balances.service");
const { ledgerTotalsSource } = require("../../core/accounting/ledger/ledgerTotals");
const repo = require("./financialStatements.repository");
const { getBaseCurrencyCode } = require("../../shared/db/organization");
const { decimal, moneyDecimal, moneyString, netForStatement, buildTree, computeStatementTree } = require("./statementMath");
const { writeAudit } = require("../../core/foundation/audit-logs/audit.service");
const { suggestCategory } = require("../config/cashFlowRules");

function assertPeriodId(periodId) {
  if (!periodId) throw new AppError(400, "periodId is required");
}

async function getPeriod({ orgId, periodId }) {
  const { rows } = await pool.query(
    `SELECT id, start_date, end_date, status FROM accounting_periods WHERE organization_id=$1 AND id=$2`,
    [orgId, periodId]
  );
  if (!rows.length) throw new AppError(404, "Period not found");
  return rows[0];
}

async function listPeriodsForYtd({ orgId, periodId }) {
  const p = await getPeriod({ orgId, periodId });
  const year = new Date(p.end_date).getUTCFullYear();
  const startOfYear = `${year}-01-01`;
  const { rows } = await pool.query(
    `
    SELECT id
    FROM accounting_periods
    WHERE organization_id=$1
      AND start_date >= $2::date
      AND end_date <= $3::date
    ORDER BY start_date
    `,
    [orgId, startOfYear, p.end_date]
  );
  return rows.map((r) => r.id);
}

async function trialBalance({ orgId, periodId }) {
  assertPeriodId(periodId);
  return trialBalanceSvc({ orgId, periodId });
}

// A balance sheet carries balances forward, so it needs every period that ended
// on or before the selected one, not just the selected period's movements.
async function listPeriodsAsOf({ orgId, periodId }) {
  const p = await getPeriod({ orgId, periodId });
  const { rows } = await pool.query(
    `
    SELECT id
    FROM accounting_periods
    WHERE organization_id=$1
      AND (id = $2 OR end_date <= $3::date)
    `,
    [orgId, periodId, p.end_date]
  );
  return rows.map((r) => r.id);
}

async function fetchTbMap({ orgId, periodId, mode }) {
  if (mode === "ytd" || mode === "as_of") {
    const listPeriods = mode === "ytd" ? listPeriodsForYtd : listPeriodsAsOf;
    const periodIds = await listPeriods({ orgId, periodId });
    if (!periodIds.length) return new Map();
    const totals = await ledgerTotalsSource({ orgId });
    const { rows } = await pool.query(
      `
      WITH posted_activity AS (
        SELECT
          account_id,
          SUM(debit_total) AS debit_total,
          SUM(credit_total) AS credit_total
        FROM ${totals}
        WHERE organization_id = $1
          AND period_id = ANY($2::uuid[])
        GROUP BY account_id
      )
      SELECT
        coa.id AS account_id,
        coa.code,
        coa.name,
        at.code AS account_type,
        at.normal_balance,
        COALESCE(pa.debit_total, 0) AS debit_total,
        COALESCE(pa.credit_total, 0) AS credit_total
      FROM chart_of_accounts coa
      JOIN account_types at ON at.id = coa.account_type_id
      LEFT JOIN posted_activity pa ON pa.account_id = coa.id
      WHERE coa.organization_id = $1
      ORDER BY coa.code
      `,
      [orgId, periodIds]
    );
    return new Map(rows.map((r) => [r.account_id, r]));
  }
  const rows = await trialBalanceSvc({ orgId, periodId });
  return new Map(rows.map((r) => [r.account_id, r]));
}

function accountTypeForStatementSection(sectionCode, label, statementType) {
  const section = String(sectionCode || "").toUpperCase();
  const text = String(label || "").toUpperCase();
  if (statementType === "income_statement") {
    if (section.includes("REVENUE") || text.includes("REVENUE") || text.includes("SALES")) return { accountType: "REVENUE", normal: "credit" };
    if (section.includes("EXPENSE") || section.includes("COGS") || text.includes("EXPENSE") || text.includes("COST")) return { accountType: "EXPENSE", normal: "debit" };
  }
  if (statementType === "balance_sheet") {
    if (section.includes("ASSET") || text.includes("ASSET")) return { accountType: "ASSET", normal: "debit" };
    if (section.includes("LIABIL") || text.includes("LIABIL")) return { accountType: "LIABILITY", normal: "credit" };
    if (section.includes("EQUITY") || text.includes("EQUITY") || text.includes("CAPITAL") || text.includes("RETAINED")) return { accountType: "EQUITY", normal: "credit" };
  }
  return null;
}

function normalizeLookup(value) {
  return String(value || "").trim().toUpperCase().replace(/\s+/g, " ");
}

function buildLineAccountMap({ lines, mappings, tbMap, statementType }) {
  const lineAccounts = new Map();
  for (const m of mappings) {
    if (!lineAccounts.has(m.line_id)) lineAccounts.set(m.line_id, []);
    lineAccounts.get(m.line_id).push(m);
  }
  if (mappings.length) return lineAccounts;

  // Fallback for older/default templates whose line-account rows were never created.
  // This is intentionally used only when no explicit mappings exist for the selected template.
  const tbRows = Array.from(tbMap.values());
  const byExact = new Map();
  for (const row of tbRows) {
    byExact.set(normalizeLookup(row.code), row);
    byExact.set(normalizeLookup(row.name), row);
    byExact.set(normalizeLookup(`${row.code} ${row.name}`), row);
    byExact.set(normalizeLookup(`${row.code} - ${row.name}`), row);
    byExact.set(normalizeLookup(`${row.code} — ${row.name}`), row);
  }

  for (const line of lines) {
    if (line.line_type !== "account") continue;
    const matched = [];
    const exact = byExact.get(normalizeLookup(line.label));
    if (exact) matched.push(exact);

    if (!matched.length) {
      const sectionRule = accountTypeForStatementSection(line.section_code, line.label, statementType);
      const isAggregateLine = /TOTAL|REVENUE|SALES|EXPENSE|COST|ASSET|LIABIL|EQUITY|CAPITAL/i.test(String(line.label || ""));
      if (sectionRule && isAggregateLine) {
        matched.push(...tbRows.filter((row) => String(row.account_type || "").toUpperCase() === sectionRule.accountType));
      }
    }

    if (matched.length) {
      lineAccounts.set(line.id, matched.map((row) => ({
        line_id: line.id,
        account_id: row.account_id,
        weight: 1,
        sign_override: accountTypeForStatementSection(line.section_code, line.label, statementType)?.normal || row.normal_balance || null,
        normal_balance: row.normal_balance,
        account_type: row.account_type
      })));
    }
  }
  return lineAccounts;
}

function normalizeCategoryName(name, fallback) {
  const raw = String(name || "").trim();
  if (!raw) return fallback;
  const lc = raw.toLowerCase().replace(/[‐-―]/g, "-");
  if (fallback === "Current Assets" || fallback === "Non-Current Assets") {
    if (lc.includes("current") && !lc.includes("non")) return "Current Assets";
    if (/\bnon[- ]?current|fixed|long[- ]term|property|plant|equipment|intangible|goodwill|right[- ]of[- ]use|investment propert/.test(lc)) return "Non-Current Assets";
  }
  if (fallback === "Current Liabilities" || fallback === "Non-Current Liabilities") {
    if (lc.includes("current") && !lc.includes("non")) return "Current Liabilities";
    if (/\bnon[- ]?current|long[- ]term/.test(lc)) return "Non-Current Liabilities";
  }
  if (fallback === "Equity") return "Equity";
  return raw;
}

function shouldRebuildDetailedBalanceSheet(lines) {
  if (!lines.length) return true;
  const rootAssets = lines.find((l) => l.section_code === "ASSETS" && l.parent_line_id === null);
  const rootLiabs = lines.find((l) => l.section_code === "LIABILITIES" && l.parent_line_id === null);
  const hasNestedAssets = lines.some((l) => l.parent_line_id && l.section_code === "ASSETS");
  const hasNestedLiabs = lines.some((l) => l.parent_line_id && l.section_code === "LIABILITIES");
  const hasDetailSections = lines.some((l) => ["Current Assets", "Non-Current Assets", "Current Liabilities", "Non-Current Liabilities"].includes(l.label));
  return !(rootAssets && rootLiabs && hasNestedAssets && hasNestedLiabs && hasDetailSections);
}

const SYSTEM_TEMPLATE_DESCRIPTION = "System-generated default template";
// The balance sheet needs the revenue and expense accounts too: their running
// difference is the profit that belongs to equity until it is closed.
const TEMPLATE_ACCOUNT_TYPES = {
  income_statement: ["REVENUE", "EXPENSE"],
  balance_sheet: ["ASSET", "LIABILITY", "EQUITY", "REVENUE", "EXPENSE"]
};

function isSystemTemplate(template) {
  return String(template.name || "").toLowerCase().startsWith("default ") || String(template.description || "") === SYSTEM_TEMPLATE_DESCRIPTION;
}

// True when a posting account the statement should cover has no line, e.g. an
// account created after the template was generated.
function hasUnmappedAccounts({ statementType, accounts, mappings }) {
  const types = TEMPLATE_ACCOUNT_TYPES[statementType] || [];
  const mapped = new Set(mappings.map((m) => m.account_id));
  const parents = new Set(accounts.map((a) => a.parent_account_id).filter(Boolean));
  return accounts.some((a) => types.includes(a.account_type) && (a.is_postable || !parents.has(a.id)) && !mapped.has(a.id));
}

async function ensureDefaultTemplate({ orgId, statementType }) {
  const existing = await repo.getDefaultTemplate({ orgId, statementType });
  if (existing && !TEMPLATE_ACCOUNT_TYPES[statementType]) return existing;

  const accounts = await repo.listStatementAccounts({ orgId });
  if (existing) {
    const graph = await repo.getTemplateGraph({ orgId, templateId: existing.id });
    const outdated = isSystemTemplate(existing) && hasUnmappedAccounts({ statementType, accounts, mappings: graph.mappings });
    const wrongShape = statementType === "balance_sheet" && shouldRebuildDetailedBalanceSheet(graph.lines) && accounts.length > 0;
    if (!outdated && !wrongShape) return existing;
  }

  return withTransaction(async (client) => {
    // Two people opening the statement at once must not both rebuild it.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`statement-template:${orgId}:${statementType}`]);
    const current = await repo.getDefaultTemplate({ orgId, statementType, db: client });
    if (current && current.id !== existing?.id) return current;
    if (current) {
      // Mappings first: their audit trigger looks up the organization through the line.
      await client.query(`DELETE FROM statement_line_accounts WHERE line_id IN (SELECT id FROM statement_lines WHERE template_id=$1)`, [current.id]);
      await client.query(`DELETE FROM statement_lines WHERE template_id=$1`, [current.id]);
    }
    const tpl = current || await repo.createTemplate({
      orgId,
      statementType,
      name: `Default ${statementType.replace(/_/g, " ")}`,
      description: SYSTEM_TEMPLATE_DESCRIPTION,
      db: client
    });
    return buildDefaultTemplateLines({ orgId, statementType, tpl, accounts, client });
  });
}

async function buildDefaultTemplateLines({ orgId, statementType, tpl, accounts, client }) {
  if (!accounts.length) return tpl;

  let lineNo = 10;
  const lines = [];
  const mappings = [];

  const createLine = ({ key, label, type, parentKey = null, sectionCode = null, expression = null, drCrNormal = "auto" }) => {
    const line = {
      key,
      line_no: lineNo,
      label,
      line_type: type,
      sort_order: lineNo,
      parentKey,
      section_code: sectionCode,
      expression,
      dr_cr_normal: drCrNormal,
      is_visible: true
    };
    lineNo += 10;
    lines.push(line);
    return line;
  };

  const addLeafMappingLine = ({ key, label, parentKey, sectionCode, accountId, normalOverride }) => {
    createLine({ key, label, type: "account", parentKey, sectionCode, drCrNormal: normalOverride || "auto" });
    mappings.push({ key, account_id: accountId, weight: 1, sign_override: normalOverride || null });
  };

  // A parent account can take postings itself; show them beside its children.
  const addOwnPostingsLine = ({ acc, parentKey, sectionCode, normalOverride }) => {
    if (acc.is_postable) addLeafMappingLine({ key: `OWN_${acc.id}`, label: `${acc.name} (direct)`, parentKey, sectionCode, accountId: acc.id, normalOverride });
  };

  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const isRoot = (acc) => {
    const parent = accountById.get(acc.parent_account_id);
    return !parent || parent.account_type !== acc.account_type;
  };
  const childrenByParent = new Map();
  for (const acc of accounts) {
    const k = isRoot(acc) ? "ROOT" : acc.parent_account_id;
    if (!childrenByParent.has(k)) childrenByParent.set(k, []);
    childrenByParent.get(k).push(acc);
  }
  for (const arr of childrenByParent.values()) arr.sort((a, b) => String(a.code).localeCompare(String(b.code), undefined, { numeric: true }));

  const renderAccountTree = ({ parentAccountId, parentKey, sectionCode, normalOverride }) => {
    const children = childrenByParent.get(parentAccountId || "ROOT") || [];
    for (const acc of children) {
      const childKey = `ACC_${acc.id}`;
      const descendants = childrenByParent.get(acc.id) || [];
      if (descendants.length) {
        createLine({ key: childKey, label: acc.name, type: "section", parentKey, sectionCode, drCrNormal: normalOverride || acc.normal_balance || "auto" });
        addOwnPostingsLine({ acc, parentKey: childKey, sectionCode, normalOverride: normalOverride || acc.normal_balance || null });
        renderAccountTree({ parentAccountId: acc.id, parentKey: childKey, sectionCode, normalOverride: normalOverride || acc.normal_balance || null });
      } else {
        addLeafMappingLine({ key: childKey, label: acc.name, parentKey, sectionCode, accountId: acc.id, normalOverride: normalOverride || acc.normal_balance || null });
      }
    }
  };

  if (statementType === "income_statement") {
    createLine({ key: "REV_SEC", label: "Revenue", type: "section", sectionCode: "REVENUE" });
    createLine({ key: "REV_TOTAL", label: "Total Revenue", type: "account", parentKey: "REV_SEC", sectionCode: "REVENUE", drCrNormal: "credit" });
    createLine({ key: "EXP_SEC", label: "Expenses", type: "section", sectionCode: "EXPENSES" });
    createLine({ key: "EXP_TOTAL", label: "Total Expenses", type: "account", parentKey: "EXP_SEC", sectionCode: "EXPENSES", drCrNormal: "debit" });
    for (const acc of accounts.filter((a) => a.account_type === "REVENUE")) mappings.push({ key: "REV_TOTAL", account_id: acc.id, weight: 1, sign_override: "credit" });
    for (const acc of accounts.filter((a) => a.account_type === "EXPENSE")) mappings.push({ key: "EXP_TOTAL", account_id: acc.id, weight: 1, sign_override: "debit" });
    createLine({ key: "NET_INC", label: "Net Income", type: "formula", expression: "L20 - L40", sectionCode: "NET_INCOME" });
  }

  if (statementType === "balance_sheet") {
    createLine({ key: "AST_SEC", label: "Assets", type: "section", sectionCode: "ASSETS" });
    createLine({ key: "AST_CUR", label: "Current Assets", type: "section", parentKey: "AST_SEC", sectionCode: "ASSETS" });
    createLine({ key: "AST_NCUR", label: "Non-Current Assets", type: "section", parentKey: "AST_SEC", sectionCode: "ASSETS" });

    createLine({ key: "LIA_SEC", label: "Liabilities", type: "section", sectionCode: "LIABILITIES" });
    createLine({ key: "LIA_CUR", label: "Current Liabilities", type: "section", parentKey: "LIA_SEC", sectionCode: "LIABILITIES" });
    createLine({ key: "LIA_NCUR", label: "Non-Current Liabilities", type: "section", parentKey: "LIA_SEC", sectionCode: "LIABILITIES" });

    createLine({ key: "EQ_SEC", label: "Equity", type: "section", sectionCode: "EQUITY" });

    const rootAssetAccounts = accounts.filter((a) => a.account_type === "ASSET" && isRoot(a));
    const rootLiabilityAccounts = accounts.filter((a) => a.account_type === "LIABILITY" && isRoot(a));
    const rootEquityAccounts = accounts.filter((a) => a.account_type === "EQUITY" && isRoot(a));

    for (const acc of rootAssetAccounts) {
      const groupKey = normalizeCategoryName(acc.category_name, "Current Assets") === "Non-Current Assets" ? "AST_NCUR" : "AST_CUR";
      const descendants = childrenByParent.get(acc.id) || [];
      if (descendants.length) {
        const key = `ACC_${acc.id}`;
        createLine({ key, label: acc.name, type: "section", parentKey: groupKey, sectionCode: "ASSETS", drCrNormal: "debit" });
        addOwnPostingsLine({ acc, parentKey: key, sectionCode: "ASSETS", normalOverride: "debit" });
        renderAccountTree({ parentAccountId: acc.id, parentKey: key, sectionCode: "ASSETS", normalOverride: "debit" });
      } else {
        addLeafMappingLine({ key: `ACC_${acc.id}`, label: acc.name, parentKey: groupKey, sectionCode: "ASSETS", accountId: acc.id, normalOverride: "debit" });
      }
    }

    for (const acc of rootLiabilityAccounts) {
      const groupKey = normalizeCategoryName(acc.category_name, "Current Liabilities") === "Non-Current Liabilities" ? "LIA_NCUR" : "LIA_CUR";
      const descendants = childrenByParent.get(acc.id) || [];
      if (descendants.length) {
        const key = `ACC_${acc.id}`;
        createLine({ key, label: acc.name, type: "section", parentKey: groupKey, sectionCode: "LIABILITIES", drCrNormal: "credit" });
        addOwnPostingsLine({ acc, parentKey: key, sectionCode: "LIABILITIES", normalOverride: "credit" });
        renderAccountTree({ parentAccountId: acc.id, parentKey: key, sectionCode: "LIABILITIES", normalOverride: "credit" });
      } else {
        addLeafMappingLine({ key: `ACC_${acc.id}`, label: acc.name, parentKey: groupKey, sectionCode: "LIABILITIES", accountId: acc.id, normalOverride: "credit" });
      }
    }

    for (const acc of rootEquityAccounts) {
      const descendants = childrenByParent.get(acc.id) || [];
      if (descendants.length) {
        const key = `ACC_${acc.id}`;
        createLine({ key, label: acc.name, type: "section", parentKey: "EQ_SEC", sectionCode: "EQUITY", drCrNormal: "credit" });
        addOwnPostingsLine({ acc, parentKey: key, sectionCode: "EQUITY", normalOverride: "credit" });
        renderAccountTree({ parentAccountId: acc.id, parentKey: key, sectionCode: "EQUITY", normalOverride: "credit" });
      } else {
        addLeafMappingLine({ key: `ACC_${acc.id}`, label: acc.name, parentKey: "EQ_SEC", sectionCode: "EQUITY", accountId: acc.id, normalOverride: "credit" });
      }
    }

    createLine({ key: "EQ_PROFIT", label: "Accumulated Profit (not yet closed)", type: "account", parentKey: "EQ_SEC", sectionCode: "EQUITY", drCrNormal: "credit" });
    for (const acc of accounts.filter((a) => ["REVENUE", "EXPENSE"].includes(a.account_type))) {
      mappings.push({ key: "EQ_PROFIT", account_id: acc.id, weight: 1, sign_override: "credit" });
    }

    createLine({ key: "AST_TOTAL", label: "Total Assets", type: "total", parentKey: "AST_SEC", sectionCode: "ASSETS", drCrNormal: "debit" });
    createLine({ key: "LIA_TOTAL", label: "Total Liabilities", type: "total", parentKey: "LIA_SEC", sectionCode: "LIABILITIES", drCrNormal: "credit" });
    createLine({ key: "EQ_TOTAL", label: "Total Equity", type: "total", parentKey: "EQ_SEC", sectionCode: "EQUITY", drCrNormal: "credit" });
    createLine({ key: "BS_CHECK", label: "Check (Assets - Liabilities - Equity)", type: "formula", expression: `L${lineNo - 30} - L${lineNo - 20} - L${lineNo - 10}`, sectionCode: "CHECK" });
  }

  if (statementType === "cash_flow") {
    createLine({ key: "CF_OP", label: "Operating Activities", type: "section", sectionCode: "OPERATING" });
    createLine({ key: "CF_INV", label: "Investing Activities", type: "section", sectionCode: "INVESTING" });
    createLine({ key: "CF_FIN", label: "Financing Activities", type: "section", sectionCode: "FINANCING" });
  }

  if (!lines.length) return tpl;

  const inserted = await repo.bulkInsertLines({
    db: client,
    orgId,
    templateId: tpl.id,
    lines: lines.map((l) => ({
      line_no: l.line_no,
      label: l.label,
      line_type: l.line_type,
      expression: l.expression,
      sort_order: l.sort_order,
      parent_line_id: null,
      is_visible: true,
      dr_cr_normal: l.dr_cr_normal,
      section_code: l.section_code
    }))
  });

  const keyToId = new Map();
  for (let i = 0; i < lines.length; i++) keyToId.set(lines[i].key, inserted[i].id);

  for (const l of lines) {
    if (l.parentKey) {
      await client.query(`UPDATE statement_lines SET parent_line_id=$1 WHERE id=$2`, [keyToId.get(l.parentKey), keyToId.get(l.key)]);
    }
  }

  const finalMappings = mappings
    .map((m) => ({ line_id: keyToId.get(m.key), account_id: m.account_id, weight: m.weight, sign_override: m.sign_override }))
    .filter((m) => m.line_id && m.account_id);

  if (finalMappings.length) await repo.bulkInsertLineAccounts({ mappings: finalMappings, db: client });

  return tpl;
}

async function buildTemplateStatement({ orgId, statementType, periodId, comparePeriodId, mode }) {
  assertPeriodId(periodId);
  const tpl = await ensureDefaultTemplate({ orgId, statementType });

  const { lines, mappings } = await repo.getTemplateGraph({ orgId, templateId: tpl.id });
  const tree = buildTree(lines);

  const tbMap = await fetchTbMap({ orgId, periodId, mode });
  const cmpTbMap = comparePeriodId ? await fetchTbMap({ orgId, periodId: comparePeriodId, mode }) : null;
  const lineAccounts = buildLineAccountMap({ lines, mappings, tbMap, statementType });

  const built = computeStatementTree({ lines, tree, lineAccounts, tbMap });
  const cmpBuilt = cmpTbMap ? computeStatementTree({ lines, tree, lineAccounts, tbMap: cmpTbMap }) : null;

  const baseCurrencyCode = await getBaseCurrencyCode({ orgId });
  return {
    statement_type: statementType,
    base_currency_code: baseCurrencyCode,
    template_id: tpl.id,
    period_id: periodId,
    compare_period_id: comparePeriodId || null,
    mode: mode || "period",
    lines: built,
    compare: cmpBuilt ? { period_id: comparePeriodId, lines: cmpBuilt } : null
  };
}

async function incomeStatement({ orgId, periodId, comparePeriodId, mode }) {
  return buildTemplateStatement({ orgId, statementType: "income_statement", periodId, comparePeriodId, mode });
}

async function balanceSheet({ orgId, periodId, comparePeriodId }) {
  // Balance sheet is as-of. We still support compare period.
  return buildTemplateStatement({ orgId, statementType: "balance_sheet", periodId, comparePeriodId, mode: "as_of" });
}

async function cashFlowStatement({ orgId, periodId, comparePeriodId }) {
  assertPeriodId(periodId);
  const buildOne = async (pid) => {
    const period = await getPeriod({ orgId, periodId: pid });

    // Identify cash accounts: bank accounts plus any manually registered.
    const { rows: cashAccounts } = await pool.query(
      `
      SELECT account_id FROM cash_flow_cash_accounts WHERE organization_id=$1
      UNION
      SELECT gl_account_id AS account_id FROM bank_accounts WHERE organization_id=$1
      `,
      [orgId]
    );
    const cashIds = Array.from(new Set(cashAccounts.map((r) => r.account_id)));
    if (!cashIds.length) {
      return {
        period_id: pid,
        from: period.start_date,
        to: period.end_date,
        lines: [],
        totals: { operating: "0.00", investing: "0.00", financing: "0.00", net_change: "0.00" }
      };
    }

    const { rows: categories } = await pool.query(
      `SELECT id, section, code, name, sort_order FROM cash_flow_categories WHERE organization_id=$1 AND is_active=true ORDER BY section, sort_order`,
      [orgId]
    );
    const byId = new Map(categories.map((c) => [c.id, c]));

    const { rows: mappings } = await pool.query(
      `
      SELECT account_id, category_id
      FROM cash_flow_account_mappings
      WHERE organization_id=$1
      `,
      [orgId]
    );
    const { rows: accounts } = await pool.query(
      `SELECT a.id, a.name, t.code AS type
         FROM chart_of_accounts a JOIN account_types t ON t.id=a.account_type_id
        WHERE a.organization_id=$1`,
      [orgId]
    );
    const accountById = new Map(accounts.map((account) => [account.id, account]));
    const mapAccountToCat = new Map(mappings.map((m) => [m.account_id, m.category_id]));

    // Get posted journal lines for cash accounts in period
    const { rows: cashLines } = await pool.query(
      `
      SELECT
        je.id AS journal_id,
        je.entry_date,
        jel.id AS line_id,
        jel.account_id,
        jel.debit,
        jel.credit,
        jel.amount_base
      FROM journal_entries je
      JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
      WHERE je.organization_id=$1
        AND je.status IN ('posted','voided')
        AND je.entry_date BETWEEN $2::date AND $3::date
        AND jel.account_id = ANY($4::uuid[])
      ORDER BY je.entry_date, je.entry_no, jel.line_no
      `,
      [orgId, period.start_date, period.end_date, cashIds]
    );

    // For each journal, fetch non-cash lines once.
    const journalIds = Array.from(new Set(cashLines.map((l) => l.journal_id)));
    const nonCashByJournal = new Map();
    if (journalIds.length) {
      const { rows: otherLines } = await pool.query(
        `
        SELECT
          je.id AS journal_id,
          jel.account_id,
          jel.debit,
          jel.credit,
          jel.amount_base
        FROM journal_entries je
        JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
        WHERE je.id = ANY($1::uuid[])
          AND jel.account_id <> ALL($2::uuid[])
        `,
        [journalIds, cashIds]
      );
      for (const l of otherLines) {
        if (!nonCashByJournal.has(l.journal_id)) nonCashByJournal.set(l.journal_id, []);
        nonCashByJournal.get(l.journal_id).push(l);
      }
    }

    const totals = {
      operating: new Decimal(0),
      investing: new Decimal(0),
      financing: new Decimal(0)
    };
    const buckets = new Map();

    // The company's own choice first, then the default for the account's type and name.
    const categoryFor = (accountId) => {
      const chosen = byId.get(mapAccountToCat.get(accountId));
      if (chosen) return chosen;
      const standard = suggestCategory(accountById.get(accountId) || {});
      return categories.find((c) => c.section === standard.section && c.code === standard.code) || { id: null, ...standard };
    };

    const addAmount = (cat, rawAmount) => {
      const amount = moneyDecimal(rawAmount);
      const catKey = `${cat.section}:${cat.code}`;
      if (!buckets.has(catKey)) {
        buckets.set(catKey, {
          category: { id: cat.id, section: cat.section, code: cat.code, name: cat.name },
          amount: new Decimal(0)
        });
      }
      buckets.get(catKey).amount = buckets.get(catKey).amount.plus(amount);
      totals[cat.section] = totals[cat.section].plus(amount);
    };

    for (const cl of cashLines) {
      const cashChange = moneyDecimal(decimal(cl.debit || 0).minus(decimal(cl.credit || 0))); // cash accounts are debit-normal
      const others = nonCashByJournal.get(cl.journal_id) || [];
      // A move between two cash accounts is not a cash flow; its lines cancel out.
      if (!others.length) continue;

      const weights = others.map((other) => {
        const explicitBase = decimal(other.amount_base || 0).abs();
        if (!explicitBase.isZero()) return explicitBase;
        return decimal(other.debit || 0).plus(decimal(other.credit || 0)).abs();
      });
      const denominator = weights.reduce((sum, weight) => sum.plus(weight), new Decimal(0));

      // Round each allocation at the money boundary and assign the residual to
      // the final line. This guarantees allocations sum exactly to cashChange.
      let allocatedSoFar = new Decimal(0);
      for (let i = 0; i < others.length; i++) {
        const other = others[i];
        let allocated;
        if (i === others.length - 1) {
          allocated = cashChange.minus(allocatedSoFar);
        } else if (!denominator.isZero()) {
          allocated = moneyDecimal(cashChange.times(weights[i]).div(denominator));
          allocatedSoFar = allocatedSoFar.plus(allocated);
        } else {
          allocated = moneyDecimal(cashChange.div(others.length));
          allocatedSoFar = allocatedSoFar.plus(allocated);
        }
        addAmount(categoryFor(other.account_id), allocated);
      }
    }

    const lines = Array.from(buckets.values())
      .map((row) => ({ ...row, amount: moneyString(row.amount) }))
      .sort((a, b) => {
        const sa = a.category.section;
        const sb = b.category.section;
        if (sa !== sb) return sa.localeCompare(sb);
        return a.category.name.localeCompare(b.category.name);
      });
    const netChange = totals.operating.plus(totals.investing).plus(totals.financing);
    return {
      period_id: pid,
      from: period.start_date,
      to: period.end_date,
      lines,
      totals: {
        operating: moneyString(totals.operating),
        investing: moneyString(totals.investing),
        financing: moneyString(totals.financing),
        net_change: moneyString(netChange)
      }
    };
  };

  const current = await buildOne(periodId);
  const compare = comparePeriodId ? await buildOne(comparePeriodId) : null;
  const baseCurrencyCode = await getBaseCurrencyCode({ orgId });
  return {
    statement_type: "cash_flow",
    base_currency_code: baseCurrencyCode,
    period_id: periodId,
    compare_period_id: comparePeriodId || null,
    data: current,
    compare
  };
}

function findLineBySectionCode(lines, sectionCode) {
  for (const l of lines || []) {
    if ((l.section_code || null) === sectionCode) return l;
    const child = findLineBySectionCode(l.children || [], sectionCode);
    if (child) return child;
  }
  return null;
}

async function getPreviousPeriodId({ orgId, periodId }) {
  const p = await getPeriod({ orgId, periodId });
  const { rows } = await pool.query(
    `
    SELECT id
    FROM accounting_periods
    WHERE organization_id=$1
      AND end_date < $2::date
    ORDER BY end_date DESC
    LIMIT 1
    `,
    [orgId, p.start_date]
  );
  return rows[0]?.id || null;
}

async function equityBalanceAsOf({ orgId, periodId }) {
  // Same cumulative ledger totals as the balance sheet, including profit that has
  // not been closed to retained earnings.
  const tb = (await fetchTbMap({ orgId, periodId, mode: "as_of" })).values();
  let equity = new Decimal(0);
  for (const r of tb) {
    if (!["EQUITY", "REVENUE", "EXPENSE"].includes(r.account_type)) continue;
    equity = equity.plus(netForStatement(r, "credit"));
  }
  return moneyDecimal(equity);
}

async function equityMovements({ orgId, periodIds }) {
  // Movements on equity accounts, grouped by the mapped movement where there is
  // one and by account otherwise, so nothing posted to equity goes missing.
  const { rows } = await pool.query(
    `
    SELECT
      COALESCE(
        (
          SELECT rem.movement_code
          FROM reporting_equity_mappings rem
          WHERE rem.organization_id = je.organization_id
            AND rem.account_id = jel.account_id
            AND rem.is_active
            AND (rem.journal_entry_type_code IS NULL OR rem.journal_entry_type_code = jet.code)
          ORDER BY rem.journal_entry_type_code NULLS LAST
          LIMIT 1
        ),
        coa.name
      ) AS movement_code,
      COALESCE(SUM(jel.credit - jel.debit),0) AS amount
    FROM journal_entries je
    JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
    JOIN chart_of_accounts coa ON coa.id = jel.account_id
    JOIN account_types at ON at.id = coa.account_type_id
    JOIN journal_entry_types jet ON jet.id = je.journal_entry_type_id
    WHERE je.organization_id=$1
      AND je.status IN ('posted','voided')
      AND je.period_id = ANY($2::uuid[])
      AND at.code = 'EQUITY'
    GROUP BY 1
    ORDER BY 1
    `,
    [orgId, periodIds]
  );
  const map = {};
  for (const r of rows) {
    if (!decimal(r.amount || 0).isZero()) map[r.movement_code] = moneyString(r.amount);
  }
  return map;
}

async function changesInEquityStatement({ orgId, periodId, comparePeriodId }) {
  assertPeriodId(periodId);

  const buildOne = async (pid) => {
    const p = await getPeriod({ orgId, periodId: pid });
    const prevId = await getPreviousPeriodId({ orgId, periodId: pid });
    const opening = prevId ? await equityBalanceAsOf({ orgId, periodId: prevId }) : new Decimal(0);
    const closingReported = await equityBalanceAsOf({ orgId, periodId: pid });

    // Net income from the income statement template (preferred), fallback to 0.
    const isPayload = await incomeStatement({ orgId, periodId: pid, comparePeriodId: null, mode: "period" });
    const netLine = findLineBySectionCode(isPayload.lines || [], "NET_INCOME");
    const netIncome = moneyDecimal(netLine?.amount || 0);

    const movements = await equityMovements({ orgId, periodIds: [pid] });
    // Avoid double counting if retained earnings posting already included in movement mappings.
    // We treat net income as its own required component.
    const movementTotal = Object.values(movements).reduce(
      (total, value) => total.plus(decimal(value || 0)),
      new Decimal(0)
    );
    const computedClosing = moneyDecimal(opening.plus(netIncome).plus(movementTotal));
    const diff = moneyDecimal(computedClosing.minus(closingReported));

    return {
      period_id: pid,
      from: p.start_date,
      to: p.end_date,
      opening_balance: moneyString(opening),
      net_income: moneyString(netIncome),
      movements,
      total_movements: moneyString(movementTotal),
      computed_closing_balance: moneyString(computedClosing),
      reported_closing_balance: moneyString(closingReported),
      integrity: {
        difference: moneyString(diff),
        within_tolerance: diff.abs().lt("0.01")
      }
    };
  };

  const current = await buildOne(periodId);
  const compare = comparePeriodId ? await buildOne(comparePeriodId) : null;
  const baseCurrencyCode = await getBaseCurrencyCode({ orgId });
  return {
    statement_type: "changes_in_equity",
    base_currency_code: baseCurrencyCode,
    period_id: periodId,
    compare_period_id: comparePeriodId || null,
    data: current,
    compare
  };
}

async function generateAndPersist({ orgId, periodId, statementType, comparePeriodId, mode, actorUserId, req }) {
  assertPeriodId(periodId);
  if (!statementType) throw new AppError(400, "statementType is required");

  let payload;
  let templateId = null;
  const parameters = { comparePeriodId: comparePeriodId || null, mode: mode || null };
  switch (statementType) {
    case "trial_balance":
      payload = await trialBalance({ orgId, periodId });
      break;
    case "income_statement":
      payload = await incomeStatement({ orgId, periodId, comparePeriodId, mode: mode || "period" });
      templateId = payload.template_id;
      break;
    case "balance_sheet":
      payload = await balanceSheet({ orgId, periodId, comparePeriodId });
      templateId = payload.template_id;
      break;
    case "cash_flow":
      payload = await cashFlowStatement({ orgId, periodId, comparePeriodId });
      templateId = (await ensureDefaultTemplate({ orgId, statementType: "cash_flow" })).id;
      break;
    case "changes_in_equity":
      payload = await changesInEquityStatement({ orgId, periodId, comparePeriodId });
      templateId = null;
      break;
    default:
      throw new AppError(400, "Unsupported statementType");
  }

  const created = await repo.insertFinancialStatement({
    orgId,
    periodId,
    statementType,
    templateId,
    asOfDate: null,
    comparePeriodId,
    mode: mode || (statementType === "balance_sheet" ? "as_of" : "period"),
    parameters,
    generatedByUserId: actorUserId,
    payload
  });

  await writeAudit({
    organizationId: orgId,
    actorUserId,
    action: "reporting.statement.generate",
    entityType: "financial_statement",
    entityId: created.id,
    ip: req.ip,
    userAgent: req.headers["user-agent"],
    before: null,
    after: { periodId, statementType, comparePeriodId: comparePeriodId || null, mode: mode || null }
  });

  return created;
}

async function listGenerated({ orgId, periodId, statementType, limit }) {
  return repo.listFinancialStatements({ orgId, periodId, statementType, limit });
}

module.exports = {
  trialBalance,
  incomeStatement,
  balanceSheet,
  cashFlowStatement,
  changesInEquityStatement,
  generateAndPersist,
  listGenerated
};
