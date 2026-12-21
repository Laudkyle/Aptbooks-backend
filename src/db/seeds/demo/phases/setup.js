// Phase 1: organization, admin, chart of accounts, Ghana tax pack, banks, partners.
const { api, tryApi, setToken, list } = require("../lib/harness");
const { R } = require("../lib/rand");
const data = require("../lib/data");
const C = require("../demo.constants");

const EXTRA_ACCOUNTS = [
  // code, name, type, category
  ["1011", "Ecobank - Operating Account", "ASSET", "Cash and Bank"],
  ["1020", "MTN MoMo Merchant Wallet", "ASSET", "Cash and Bank"],
  ["1030", "Petty Cash", "ASSET", "Cash and Bank"],
  ["1040", "Cash in Transit (interbank)", "ASSET", "Cash and Bank"],
  ["1150", "Input VAT/NHIL/GETFund Recoverable", "ASSET", "Tax Assets"],
  ["1160", "Withholding Tax Receivable", "ASSET", "Tax Assets"],
  ["1170", "Prepayments", "ASSET", "Other Current Assets"],
  ["1180", "Staff Advances", "ASSET", "Other Current Assets"],
  ["1500", "Furniture and Fittings", "ASSET", "Property, Plant and Equipment"],
  ["1510", "Motor Vehicles", "ASSET", "Property, Plant and Equipment"],
  ["1520", "Computer Equipment", "ASSET", "Property, Plant and Equipment"],
  ["1530", "Plant and Machinery", "ASSET", "Property, Plant and Equipment"],
  ["1590", "Accumulated Depreciation", "ASSET", "Property, Plant and Equipment"],
  ["1600", "Right-of-Use Assets", "ASSET", "Property, Plant and Equipment"],
  ["2200", "Output VAT/NHIL/GETFund Payable", "LIABILITY", "Tax Liabilities"],
  ["2210", "Withholding Tax Payable", "LIABILITY", "Tax Liabilities"],
  ["2220", "PAYE Payable", "LIABILITY", "Payroll Liabilities"],
  ["2230", "SSNIT Payable", "LIABILITY", "Payroll Liabilities"],
  ["2240", "Salaries Payable", "LIABILITY", "Payroll Liabilities"],
  ["2250", "Tier 2 Pension Payable", "LIABILITY", "Payroll Liabilities"],
  ["2300", "Accrued Expenses", "LIABILITY", "Other Current Liabilities"],
  ["2310", "Customer Deposits", "LIABILITY", "Other Current Liabilities"],
  ["2400", "GCB Term Loan", "LIABILITY", "Non-current Liabilities"],
  ["2450", "Lease Liabilities", "LIABILITY", "Non-current Liabilities"],
  ["2500", "Corporate Income Tax Payable", "LIABILITY", "Tax Liabilities"],
  ["3100", "Retained Earnings", "EQUITY", "Equity"],
  ["3200", "Drawings / Dividends", "EQUITY", "Equity"],
  ["4010", "Service Revenue", "REVENUE", "Operating Revenue"],
  ["4020", "Delivery Income", "REVENUE", "Operating Revenue"],
  ["4100", "Interest Income", "REVENUE", "Other Income"],
  ["4200", "Other Income", "REVENUE", "Other Income"],
  ["4900", "Sales Returns and Discounts", "REVENUE", "Operating Revenue"],
  ["5100", "Salaries and Wages", "EXPENSE", "Staff Costs"],
  ["5110", "Employer SSNIT Contribution", "EXPENSE", "Staff Costs"],
  ["5120", "Staff Welfare and Allowances", "EXPENSE", "Staff Costs"],
  ["5400", "Rent", "EXPENSE", "Premises"],
  ["5410", "Electricity and Water", "EXPENSE", "Premises"],
  ["5420", "Fuel and Transport", "EXPENSE", "Transport"],
  ["5430", "Telephone and Internet", "EXPENSE", "Administration"],
  ["5440", "Bank and MoMo Charges", "EXPENSE", "Finance Costs"],
  ["5450", "Office Supplies", "EXPENSE", "Administration"],
  ["5460", "Repairs and Maintenance", "EXPENSE", "Premises"],
  ["5470", "Advertising and Marketing", "EXPENSE", "Selling"],
  ["5480", "Professional and IT Fees", "EXPENSE", "Administration"],
  ["5490", "Insurance", "EXPENSE", "Administration"],
  ["5500", "Depreciation Expense", "EXPENSE", "Depreciation"],
  ["5510", "Security Services", "EXPENSE", "Premises"],
  ["5520", "Cleaning and Sanitation", "EXPENSE", "Premises"],
  ["5530", "Interest Expense", "EXPENSE", "Finance Costs"],
  ["5540", "Bad Debts Written Off", "EXPENSE", "Administration"],
  ["5600", "Income Tax Expense", "EXPENSE", "Tax"],
];

async function setup(ctx) {
  // 1. Register organization (creates the admin, default COA, the 2026 period, a bank account...)
  const reg = await api("POST", "/auth/register", {
    organizationName: C.DEMO_ORG_NAME,
    baseCurrencyCode: "GHS",
    email: C.DEMO_ADMIN_EMAIL,
    password: C.DEMO_ADMIN_PASSWORD,
  });
  setToken(reg.tokens.accessToken);
  ctx.orgId = reg.organization.id;
  ctx.userId = reg.user.id;
  ctx.periodId = reg.defaults.periodId;
  ctx.defaults = reg.defaults;
  console.log(`  org ${ctx.orgId}`);

  await api("PUT", "/core/settings/onboarding", {
    fullName: "Kwame Mensah",
    contactEmail: "accounts@kentetrading.local",
    contactPhone: "0302 123 456",
    addressLine1: "14 Independence Avenue, Ridge",
    city: "Accra",
    country: "Ghana",
    inventoryCostMethod: "FIFO",
    approvalRequired: false,
    creatorCanApprove: true,
    creatorCanPost: true,
  });

  // Two six-month accounting periods. Registration creates one period for all of 2026; nothing
  // has been posted yet, so shorten it to January-June and add July-December.
  {
    const { pool } = require("../../../pool");
    await pool.query(`UPDATE accounting_periods SET code='2026-H1', start_date='2026-01-01', end_date='2026-06-30' WHERE organization_id=$1 AND id=$2`, [ctx.orgId, ctx.periodId]);
    const h2 = await api("POST", "/core/accounting/periods", { code: "2026-H2", startDate: "2026-07-01", endDate: "2026-12-31" });
    ctx.periods = { "2026-H1": ctx.periodId, "2026-H2": h2.id };
    ctx.halfOf = (month) => (month <= "2026-06" ? "2026-H1" : "2026-H2");
    ctx.periodFor = (day) => ctx.periods[ctx.halfOf(day.slice(0, 7))];
    ctx.periodEnd = (day) => (day <= "2026-06-30" ? "2026-06-30" : "2026-12-31");
  }

  // 2. Chart of accounts
  for (const [code, name, accountTypeCode, categoryName] of EXTRA_ACCOUNTS) {
    await tryApi("POST", "/core/accounting/accounts", { code, name, accountTypeCode, categoryName });
  }
  const accts = list(await api("GET", "/core/accounting/accounts?limit=500"));
  ctx.acct = Object.fromEntries(accts.map((a) => [a.code, a.id]));
  const bankGl = ctx.acct["1010"];
  await tryApi("PATCH", `/core/accounting/accounts/${bankGl}`, { name: "GCB Bank - Current Account", categoryName: "Cash and Bank" });
  await tryApi("PATCH", `/core/accounting/accounts/${ctx.acct["1000"]}`, { categoryName: "Cash and Bank" });

  // 3. Ghana tax pack + tax posting accounts
  await api("POST", "/core/accounting/tax/country-packs/install", { packCode: "GH-TAX-2026-COMPLETE" });
  const codes = list(await api("GET", "/core/accounting/tax/codes"));
  ctx.tax = Object.fromEntries(codes.map((c) => [c.code, c.id]));
  await api("PUT", "/core/accounting/tax/settings", {
    outputTaxAccountId: ctx.acct["2200"],
    inputTaxAccountId: ctx.acct["1150"],
    nonRecoverableInputTaxAccountId: ctx.acct["5000"],
    withholdingTaxPayableAccountId: ctx.acct["2210"],
    withholdingTaxReceivableAccountId: ctx.acct["1160"],
    reverseChargeTaxAccountId: ctx.acct["2200"],
    defaultTaxCodeId: ctx.tax.GH_VAT_EFFECTIVE_20,
    ghIncomeWhtAgentEnabled: true,
  });
  await tryApi("POST", "/core/accounting/tax/registrations", {
    registrationType: "VAT", registrationNumber: "C0012345678", legalEntityName: "Kente Trading Ltd",
    filingFrequency: "monthly", filingBasis: "invoice", isPrimary: true,
  });

  // 4. Bank accounts and payment methods
  const banks = list(await api("GET", "/modules/banking/accounts"));
  const gcb = banks[0];
  await tryApi("PUT", `/modules/banking/accounts/${gcb.id}`, {
    code: "GCB-001", name: "GCB Bank - Current Account", bankName: "GCB Bank PLC", branchName: "Ridge Branch",
    accountNumberMasked: "****4521", swiftBic: "GHCBGHAC", minimumBalance: 20000, overdraftLimit: 0, reconciliationTolerance: 0.01,
  });
  const eco = await api("POST", "/modules/banking/accounts", {
    code: "ECO-001", name: "Ecobank - Operating Account", currencyCode: "GHS", glAccountId: ctx.acct["1011"],
    bankName: "Ecobank Ghana PLC", branchName: "Airport City", accountNumberMasked: "****8830", swiftBic: "ECOCGHAC", accountType: "current",
  });
  const momo = await api("POST", "/modules/banking/accounts", {
    code: "MOMO-001", name: "MTN MoMo Merchant Wallet", currencyCode: "GHS", glAccountId: ctx.acct["1020"],
    bankName: "MTN Mobile Money", accountNumberMasked: "024****771", accountType: "mobile_money",
  }).catch(() => api("POST", "/modules/banking/accounts", {
    code: "MOMO-001", name: "MTN MoMo Merchant Wallet", currencyCode: "GHS", glAccountId: ctx.acct["1020"],
    bankName: "MTN Mobile Money", accountNumberMasked: "024****771", accountType: "current",
  }));
  ctx.banks = {
    gcb: { id: gcb.id, gl: bankGl, name: "GCB" },
    eco: { id: eco.id, gl: ctx.acct["1011"], name: "Ecobank" },
    momo: { id: momo.id, gl: ctx.acct["1020"], name: "MoMo" },
  };

  const methods = list(await api("GET", "/modules/business/payment-config/payment-methods"));
  ctx.pm = Object.fromEntries(methods.map((m) => [m.code, m.id]));
  if (ctx.pm.MOMO) await tryApi("PATCH", `/modules/business/payment-config/payment-methods/${ctx.pm.MOMO}`, { defaultAccountId: ctx.acct["1020"] });
  const card = await tryApi("POST", "/modules/business/payment-config/payment-methods", { name: "Card (POS terminal)", code: "CARD", defaultAccountId: ctx.acct["1011"] });
  if (card?.id) ctx.pm.CARD = card.id;
  const terms = list(await api("GET", "/modules/business/payment-config/payment-terms"));
  ctx.terms = Object.fromEntries(terms.map((t) => [t.name, t.id]));
  for (const [name, netDays] of [["Net 7", 7], ["Net 45", 45], ["Net 60", 60]]) {
    const t = await tryApi("POST", "/modules/business/payment-config/payment-terms", { name, netDays });
    if (t?.id) ctx.terms[name] = t.id;
  }

  // 5. Customers and vendors
  ctx.customers = [];
  for (let i = 0; i < data.customers.length; i++) {
    const [name, city] = data.customers[i];
    const termName = R.pick(["Net 30", "Net 30", "Net 15", "Due on Receipt", "Net 45"]);
    const p = await api("POST", "/modules/business/partners", {
      type: "customer", name, code: `CUS-${String(i + 1).padStart(3, "0")}`,
      email: `accounts${i + 1}@customer.example.gh`, phone: data.phone(i),
      paymentTermsId: ctx.terms[termName], notes: `${city} customer`, defaultReceivableAccountId: ctx.acct["1100"],
    });
    await tryApi("POST", `/modules/business/partners/${p.id}/addresses`, { label: "Head office", line1: `${10 + i} Main Street`, city, country: "Ghana", isPrimary: true });
    await tryApi("POST", `/modules/business/partners/${p.id}/contacts`, {
      name: `${R.pick(data.firstNames)} ${R.pick(data.lastNames)}`, phone: data.phone(i + 50), role: "Accounts", isPrimary: true,
    });
    await tryApi("PUT", `/modules/business/partners/${p.id}/tax-profile`, {
      taxregistrationNumber: data.tin(i), legalName: name, isTaxRegistered: i % 4 !== 3, salesTaxCodeId: ctx.tax.GH_VAT_EFFECTIVE_20,
    });
    await tryApi("PUT", `/modules/business/partners/${p.id}/credit-policy`, { creditLimit: R.int(2, 30) * 10000, creditDays: 30, holdIfOver: false });
    ctx.customers.push({ id: p.id, name, termDays: { "Net 30": 30, "Net 15": 15, "Due on Receipt": 0, "Net 45": 45 }[termName], weight: R.int(1, 10) });
  }
  ctx.vendors = [];
  for (let i = 0; i < data.vendors.length; i++) {
    const [name, category] = data.vendors[i];
    const p = await api("POST", "/modules/business/partners", {
      type: "vendor", name, code: `VEN-${String(i + 1).padStart(3, "0")}`,
      email: `billing${i + 1}@vendor.example.gh`, phone: data.phone(i + 100), paymentTermsId: ctx.terms["Net 30"], defaultPayableAccountId: ctx.acct["2000"],
    });
    await tryApi("PUT", `/modules/business/partners/${p.id}/tax-profile`, {
      taxregistrationNumber: data.tin(i + 300), legalName: name, isTaxRegistered: true, purchaseTaxCodeId: ctx.tax.GH_VAT_EFFECTIVE_20,
    });
    ctx.vendors.push({ id: p.id, name, category });
  }
  // Products for sales lines; the inventory phase replaces these with real items.
  ctx.products = data.products.map(([sku, name, cost, price]) => ({ sku, name, cost, price, itemId: null }));
  console.log(`  ${ctx.customers.length} customers, ${ctx.vendors.length} vendors, ${Object.keys(ctx.acct).length} accounts`);
}

module.exports = { setup };
