/**
 * Default cash flow classification. An account that nobody has mapped is
 * placed by its type and name, so a new company gets a usable statement and
 * only has to correct the exceptions.
 */
const DEFAULT_CATEGORIES = [
  { section: "operating", code: "CUSTOMERS", name: "Receipts from customers", sort_order: 10 },
  { section: "operating", code: "SUPPLIERS", name: "Payments to suppliers and for expenses", sort_order: 20 },
  { section: "operating", code: "EMPLOYEES", name: "Payments to and for employees", sort_order: 30 },
  { section: "operating", code: "TAXES", name: "Taxes paid and refunded", sort_order: 40 },
  { section: "operating", code: "INTEREST", name: "Interest paid and received", sort_order: 50 },
  { section: "investing", code: "FIXED_ASSETS", name: "Purchase and sale of fixed assets", sort_order: 10 },
  { section: "investing", code: "INVESTMENTS", name: "Investments bought and sold", sort_order: 20 },
  { section: "financing", code: "LOANS", name: "Loans received and repaid", sort_order: 10 },
  { section: "financing", code: "LEASES", name: "Lease payments", sort_order: 20 },
  { section: "financing", code: "EQUITY", name: "Owner contributions, drawings and dividends", sort_order: 30 }
];

const byCode = new Map(DEFAULT_CATEGORIES.map((category) => [category.code, category]));

// First match wins.
const RULES = [
  { types: ["EQUITY"], code: "EQUITY" },
  { types: ["ASSET", "LIABILITY"], pattern: /\blease|right[- ]of[- ]use/i, code: "LEASES" },
  { types: ["LIABILITY"], pattern: /\b(loan|borrowing|overdraft|mortgage|debenture|bond)s?\b/i, code: "LOANS" },
  { types: ["REVENUE", "EXPENSE"], pattern: /\binterest\b/i, code: "INTEREST" },
  { pattern: /\b(salar|wage|payroll|paye|ssnit|pension|staff|employee)/i, code: "EMPLOYEES" },
  { pattern: /\b(vat|nhil|getfund|tax|taxes|withholding)\b/i, code: "TAXES" },
  { types: ["ASSET"], pattern: /\b(investment|treasury bill|shares|securities)/i, code: "INVESTMENTS" },
  {
    types: ["ASSET"],
    pattern: /\b(furniture|fittings|fixtures|vehicle|equipment|machinery|plant|building|land|property|intangible|software|goodwill|depreciation|amorti[sz]ation|fixed asset|capital work)/i,
    code: "FIXED_ASSETS"
  },
  { types: ["REVENUE"], code: "CUSTOMERS" },
  { pattern: /\b(receivable|customer)/i, code: "CUSTOMERS" }
];

function suggestCategory({ name, type }) {
  const accountType = String(type || "").toUpperCase();
  const rule = RULES.find((candidate) =>
    (!candidate.types || candidate.types.includes(accountType)) &&
    (!candidate.pattern || candidate.pattern.test(String(name || "")))
  );
  return byCode.get(rule?.code || "SUPPLIERS");
}

module.exports = { DEFAULT_CATEGORIES, suggestCategory, defaultCategory: (code) => byCode.get(code) || null };
