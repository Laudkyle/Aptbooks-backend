const Decimal = require("decimal.js");
const { AppError } = require("../../shared/errors/AppError");

function decimal(value) {
  if (value instanceof Decimal) return value;
  if (value === null || value === undefined || value === "") return new Decimal(0);
  return new Decimal(String(value));
}

function moneyDecimal(value) {
  return decimal(value).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

function moneyString(value) {
  return moneyDecimal(value).toFixed(2);
}

function netForStatement(row, signNormal) {
  const debit = decimal(row.debit_total || 0);
  const credit = decimal(row.credit_total || 0);
  const normal = signNormal || row.normal_balance || "debit";
  return normal === "credit" ? credit.minus(debit) : debit.minus(credit);
}

function buildTree(lines) {
  const byId = new Map(lines.map((l) => [l.id, { ...l, children: [] }]));
  const roots = [];
  for (const l of byId.values()) {
    if (l.parent_line_id && byId.has(l.parent_line_id)) {
      byId.get(l.parent_line_id).children.push(l);
    } else {
      roots.push(l);
    }
  }
  const sort = (arr) => {
    arr.sort((a, b) => (a.sort_order - b.sort_order) || (a.line_no - b.line_no));
    for (const x of arr) sort(x.children);
  };
  sort(roots);
  return roots;
}

function safeEvalFormula(expression, context) {
  // Minimal decimal DSL: line identifiers (L10), decimal literals, + - * / and
  // parentheses. It deliberately avoids JavaScript eval/Function so formulas
  // retain Decimal precision and cannot execute code.
  if (!expression) return new Decimal(0);
  const cleaned = String(expression).replace(/\s+/g, "");
  if (!cleaned) return new Decimal(0);

  const tokens = cleaned.match(/L\d+|\d+(?:\.\d+)?|[()+\-*/]/g) || [];
  if (tokens.join("") !== cleaned) throw new AppError(400, "Invalid formula expression");

  let index = 0;
  const peek = () => tokens[index];
  const take = () => tokens[index++];

  const parseFactor = () => {
    const token = take();
    if (token === undefined) throw new AppError(400, "Invalid formula expression");
    if (token === "+") return parseFactor();
    if (token === "-") return parseFactor().negated();
    if (token === "(") {
      const value = parseExpression();
      if (take() !== ")") throw new AppError(400, "Invalid formula expression");
      return value;
    }
    if (/^L\d+$/.test(token)) return decimal(context[token] || 0);
    if (/^\d+(?:\.\d+)?$/.test(token)) return decimal(token);
    throw new AppError(400, "Invalid formula expression");
  };

  const parseTerm = () => {
    let value = parseFactor();
    while (peek() === "*" || peek() === "/") {
      const operator = take();
      const right = parseFactor();
      if (operator === "*") value = value.times(right);
      else {
        if (right.isZero()) throw new AppError(400, "Formula division by zero");
        value = value.div(right);
      }
    }
    return value;
  };

  function parseExpression() {
    let value = parseTerm();
    while (peek() === "+" || peek() === "-") {
      const operator = take();
      const right = parseTerm();
      value = operator === "+" ? value.plus(right) : value.minus(right);
    }
    return value;
  }

  const result = parseExpression();
  if (index !== tokens.length) throw new AppError(400, "Invalid formula expression");
  return result;
}

function computeLineAmounts({ line, lineAccounts, tbMap, ctx }) {
  if (!line.is_visible) return { amount: null };

  if (line.line_type === "account") {
    let amount = new Decimal(0);
    const mapped = lineAccounts.get(line.id) || [];
    for (const m of mapped) {
      const tbRow = tbMap.get(m.account_id);
      if (!tbRow) continue;
      const normal = m.sign_override || m.normal_balance || tbRow.normal_balance;
      amount = amount.plus(netForStatement(tbRow, normal).times(decimal(m.weight || 1)));
    }
    amount = moneyDecimal(amount);
    ctx[`L${line.line_no}`] = amount;
    return { amount: amount.toFixed(2) };
  }

  if (line.line_type === "formula") {
    const amount = moneyDecimal(safeEvalFormula(line.expression, ctx));
    ctx[`L${line.line_no}`] = amount;
    return { amount: amount.toFixed(2) };
  }

  // section/subtotal/total/text: computed from children (handled by caller) or null
  return { amount: null };
}

function rollupTree(node, childResults, ctx) {
  if (!node.is_visible) return null;
  const kids = (node.children || []).map((c) => childResults.get(c.id)).filter((x) => x !== null);
  const computed = childResults.get(node.id);

  let amount = computed?.amount;
  if (amount === null || amount === undefined) {
    // A "total" line repeats what its section already adds up, so it is left out
    // of the section's own sum and filled in by computeStatementTree.
    const sum = kids
      .filter((child) => child.line_type !== "total")
      .reduce((total, child) => total.plus(decimal(child.amount || 0)), new Decimal(0));
    if (["section", "subtotal", "total"].includes(node.line_type)) amount = moneyString(sum);
  }
  if (amount !== null && amount !== undefined) ctx[`L${node.line_no}`] = moneyDecimal(amount);

  return {
    id: node.id,
    line_no: node.line_no,
    label: node.label,
    line_type: node.line_type,
    section_code: node.section_code || null,
    amount,
    children: kids
  };
}

/**
 * Computes one column of a statement. Sections add up their children, childless
 * "total" lines repeat the section they sit in, and formulas are evaluated last,
 * once every section and total has its figure.
 */
function computeStatementTree({ lines, tree, lineAccounts, tbMap }) {
  const ctx = {};
  const fillTotals = (node, result) => {
    if (!result) return result;
    const children = (node.children || []).map((child) => {
      const childResult = result.children.find((item) => item.id === child.id);
      if (!childResult) return null;
      if (child.line_type === "total" && !(child.children || []).length) {
        ctx[`L${child.line_no}`] = moneyDecimal(result.amount || 0);
        return { ...childResult, amount: moneyString(result.amount || 0) };
      }
      return fillTotals(child, childResult);
    }).filter(Boolean);
    return { ...result, children };
  };

  let built = [];
  // The first pass gives sections and totals their value; the second lets
  // formulas read them.
  for (let pass = 0; pass < 2; pass += 1) {
    const results = new Map();
    for (const line of lines) {
      const r = computeLineAmounts({ line, lineAccounts, tbMap, ctx });
      results.set(line.id, { ...r, id: line.id, amount: r.amount });
    }
    const roll = (node) => {
      for (const child of node.children || []) roll(child);
      results.set(node.id, rollupTree(node, results, ctx));
    };
    tree.forEach(roll);
    built = tree.map((root) => fillTotals(root, results.get(root.id))).filter(Boolean);
  }
  return built;
}

module.exports = { computeStatementTree, decimal, moneyDecimal, moneyString, netForStatement, buildTree, safeEvalFormula, computeLineAmounts, rollupTree };
