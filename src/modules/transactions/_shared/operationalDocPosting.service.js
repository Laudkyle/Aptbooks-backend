const { AppError } = require("../../../shared/errors/AppError");
const partnerIF = require("../../../interfaces/partnerManagement.interface");
const periodIF = require("../../../interfaces/periodManagement.interface");
const journalIF = require("../../../interfaces/journalPosting.interface");
const { moneyUnits, moneyStringFromUnits } = require("../../../shared/utils/financialMath");
const { loadLineTaxDetails } = require("../../../shared/tax/multiTax");
const { summarizeLineTaxDetails } = require("../../../shared/tax/posting");
const { propagateDocumentWorkflowToJournal } = require("./workflowJournalAudit.service");

function amountFromHeaderOrLines(header, lines) {
  if (header.amount_total != null) return moneyStringFromUnits(moneyUnits(header.amount_total));
  const totalUnits = (lines || []).reduce((sum, line) => sum + moneyUnits(line.line_total || "0"), 0n);
  return moneyStringFromUnits(totalUnits);
}

function requireAccountId(accountId, message) {
  if (!accountId) throw new AppError(400, message);
  return accountId;
}

const units = (line) => moneyUnits(line.debit) - moneyUnits(line.credit);
const debitLine = (accountId, amount, description) => ({ accountId, debit: moneyStringFromUnits(amount), credit: "0.00", description });
const creditLine = (accountId, amount, description) => ({ accountId, debit: "0.00", credit: moneyStringFromUnits(amount), description });
const reversed = (lines) => lines.map((line) => ({ ...line, debit: line.credit, credit: line.debit }));

function lineBaseUnits(line) {
  const explicit = line.taxable_amount ?? line.taxableAmount;
  if (explicit != null) return moneyUnits(explicit);
  const derived = moneyUnits(line.line_total || "0") - moneyUnits(line.tax_amount || line.taxAmount || "0");
  return derived > 0n ? derived : 0n;
}

/** Amount per account: each line before tax, plus any tax on it that cannot be claimed back. */
function amountsByAccount(lines, taxByLine = new Map()) {
  const grouped = new Map();
  for (const line of lines || []) {
    const accountId = requireAccountId(line.account_id || line.accountId, "All posting lines must have accountId");
    const cost = lineBaseUnits(line) + moneyUnits(taxByLine.get(line.id)?.nonRecoverable || "0");
    grouped.set(accountId, (grouped.get(accountId) || 0n) + cost);
  }
  return [...grouped.entries()].filter(([, amount]) => amount > 0n);
}

async function loadTaxes({ client, lines, side }) {
  const saved = await loadLineTaxDetails({ client, tableName: "operational_doc_line_tax_details", lineIds: (lines || []).map((line) => line.id) });
  const direction = side === "sale" ? "output" : "input";
  const withTaxes = (lines || []).map((line) => {
    const details = saved.get(line.id) || [];
    if (!details.length && moneyUnits(line.tax_amount || "0") > 0n) return { ...line, taxDetails: [{ direction, tax_amount: line.tax_amount }] };
    // Sales returns saved before their taxes were resolved as sales have them marked as input tax.
    const isMislabelled = (tax) => side === "sale" && tax.direction === "input" && String(tax.tax_type).toUpperCase() !== "WITHHOLDING";
    return { ...line, taxDetails: details.map((tax) => (isMislabelled(tax) ? { ...tax, direction } : tax)) };
  });
  return summarizeLineTaxDetails(withTaxes, { side }).exact;
}

/** Cost, claimable tax and withholding of a purchase, without the account it is paid from. Mirrors how bills post. */
async function buildPurchaseSide({ client, lines, taxSettings, label }) {
  const taxes = await loadTaxes({ client, lines, side: "purchase" });
  const entries = amountsByAccount(lines, taxes.byLineId).map(([accountId, amount]) => debitLine(accountId, amount, label));
  const inputTax = moneyUnits(taxes.recoverableInputTax);
  if (inputTax > 0n) {
    entries.push(debitLine(requireTaxAccount(taxSettings, "input_tax_account_id", "Input tax account"), inputTax, `${label} tax`));
  }
  const withheld = moneyUnits(taxes.withholdingPayable);
  if (withheld > 0n) {
    entries.push(creditLine(requireTaxAccount(taxSettings, "withholding_tax_payable_account_id", "Withholding tax payable account"), withheld, `${label} withholding tax`));
  }
  return entries;
}

/** Revenue, output tax and withholding of a sale, without the receivable. Mirrors how invoices post. */
async function buildSaleSide({ client, lines, taxSettings, label }) {
  const taxes = await loadTaxes({ client, lines, side: "sale" });
  const entries = amountsByAccount(lines).map(([accountId, amount]) => creditLine(accountId, amount, label));
  const outputTax = moneyUnits(taxes.outputTax);
  if (outputTax > 0n) {
    entries.push(creditLine(requireTaxAccount(taxSettings, "output_tax_account_id", "Output tax account"), outputTax, `${label} tax`));
  }
  const withheld = moneyUnits(taxes.withholdingReceivable);
  if (withheld > 0n) {
    entries.push(debitLine(requireTaxAccount(taxSettings, "withholding_tax_receivable_account_id", "Withholding tax receivable account"), withheld, `${label} withholding tax`));
  }
  return entries;
}

function requireTaxAccount(taxSettings, key, name) {
  if (!taxSettings?.[key]) throw new AppError(409, `${name} is not configured (tax_settings.${key})`);
  return taxSettings[key];
}

/** Completes an entry with the account that is paid from, or owed, the rest. */
function settleTo(entries, accountId, description) {
  const balance = entries.reduce((sum, line) => sum + units(line), 0n);
  if (balance === 0n) throw new AppError(400, "There is nothing to post on this document");
  return [...entries, balance > 0n ? creditLine(accountId, balance, description) : debitLine(accountId, -balance, description)];
}

async function getTaxSettings({ orgId, client }) {
  const { rows } = await client.query(`SELECT * FROM tax_settings WHERE organization_id=$1`, [orgId]);
  return rows[0] || null;
}

async function buildReturnLines({ orgId, header, lines, client }) {
  const partnerId = requireAccountId(header.counterparty_partner_id, "Return is missing partnerId");
  const partner = await partnerIF.getPartnerForOrg({ orgId, partnerId, client });
  const type = header.meta?.returnType || header.meta?.return_type || null;
  const taxSettings = await getTaxSettings({ orgId, client });

  if (type === "sales_return") {
    const arAccountId = requireAccountId(partner.default_receivable_account_id, "Customer missing defaultReceivableAccountId");
    const sale = await buildSaleSide({ client, lines, taxSettings, label: `Sales return ${header.document_no}` });
    return settleTo(reversed(sale), arAccountId, `A/R reversal for ${header.document_no}`);
  }

  if (type === "purchase_return") {
    const apAccountId = requireAccountId(partner.default_payable_account_id, "Vendor missing defaultPayableAccountId");
    const purchase = await buildPurchaseSide({ client, lines, taxSettings, label: `Purchase return ${header.document_no}` });
    return settleTo(reversed(purchase), apAccountId, `A/P reversal for ${header.document_no}`);
  }

  throw new AppError(400, "Unsupported returnType for posting");
}

async function buildPostingLines({ orgId, header, lines, client }) {
  const moduleCode = header.module_code;
  const total = amountFromHeaderOrLines(header, lines);
  const taxSettings = await getTaxSettings({ orgId, client });

  switch (moduleCode) {
    case "expense": {
      const contraAccountId = requireAccountId(header.cash_account_id || header.primary_account_id, "Expense requires cashAccountId or primaryAccountId for posting");
      const cost = await buildPurchaseSide({ client, lines, taxSettings, label: `Expense ${header.document_no}` });
      return settleTo(cost, contraAccountId, `Expense offset for ${header.document_no}`);
    }
    case "petty_cash": {
      const cashAccountId = requireAccountId(header.cash_account_id, "Petty cash requires cashAccountId for posting");
      const cost = await buildPurchaseSide({ client, lines, taxSettings, label: `Petty cash ${header.document_no}` });
      return settleTo(cost, cashAccountId, `Petty cash offset for ${header.document_no}`);
    }
    case "advance": {
      const advanceAccountId = requireAccountId(header.primary_account_id, "Advance requires primaryAccountId for posting");
      const cashAccountId = requireAccountId(header.cash_account_id, "Advance requires cashAccountId for posting");
      // A customer advance is money received; vendor and staff advances are paid out.
      if ((header.meta?.advanceType || header.meta?.advance_type) === "customer") {
        return [
          { accountId: cashAccountId, debit: total, credit: "0.00", description: `Advance cash for ${header.document_no}` },
          { accountId: advanceAccountId, debit: "0.00", credit: total, description: `Advance ${header.document_no}` }
        ];
      }
      return [
        { accountId: advanceAccountId, debit: total, credit: "0.00", description: `Advance ${header.document_no}` },
        { accountId: cashAccountId, debit: "0.00", credit: total, description: `Advance cash for ${header.document_no}` }
      ];
    }
    case "refund": {
      const settlementAccountId = requireAccountId(header.primary_account_id, "Refund requires primaryAccountId for posting");
      const cashAccountId = requireAccountId(header.cash_account_id, "Refund requires cashAccountId for posting");
      const type = header.meta?.refundType || header.meta?.refund_type || null;
      // A vendor refund brings money in; a customer refund pays it out.
      if (type === "vendor_refund") {
        return [
          { accountId: cashAccountId, debit: total, credit: "0.00", description: `Refund cash for ${header.document_no}` },
          { accountId: settlementAccountId, debit: "0.00", credit: total, description: `Refund settlement for ${header.document_no}` }
        ];
      }
      return [
        { accountId: settlementAccountId, debit: total, credit: "0.00", description: `Refund settlement for ${header.document_no}` },
        { accountId: cashAccountId, debit: "0.00", credit: total, description: `Refund cash for ${header.document_no}` }
      ];
    }
    case "goods_receipt": {
      const clearingAccountId = requireAccountId(header.primary_account_id, "Goods receipt requires primaryAccountId (clearing/accrual account) for posting");
      // Tax belongs to the bill that follows, so goods are received at their cost before tax.
      const goods = amountsByAccount(lines).map(([accountId, amount]) => debitLine(accountId, amount, `Goods receipt ${header.document_no}`));
      return settleTo(goods, clearingAccountId, `Goods receipt clearing for ${header.document_no}`);
    }
    default:
      throw new AppError(400, `No posting builder configured for module ${moduleCode}`);
  }
}

async function buildOperationalDocumentJournal({ orgId, actorUserId, header, lines, client }) {
  const period = await periodIF.findOpenPeriodForDate({ orgId, date: header.document_date, client });

  let journalLines;
  if (header.module_code === "return") {
    journalLines = await buildReturnLines({ orgId, header, lines, client });
  } else {
    journalLines = await buildPostingLines({ orgId, header, lines, client });
  }

  const payload = {
    periodId: period.id,
    entryDate: header.document_date,
    typeCode: "GENERAL",
    memo: `${header.module_code.replace(/_/g, " ")} ${header.document_no}` + (header.memo ? `: ${header.memo}` : ""),
    idempotencyKey: `operational-document:${header.id}:post`,
    lines: journalLines
  };

  // Journals need approval of their own, so the entry takes over the approval
  // this document already went through, as receipts and payments do.
  const source = { type: header.module_code, id: header.id, action: "post", reference: header.document_no, module: "operational_documents" };
  const draft = await journalIF.createDraftJournal({ orgId, actorUserId, client, source, payload });
  await propagateDocumentWorkflowToJournal({
    client,
    journalId: draft.journalId,
    source: {
      orgId,
      workflowDocumentId: header.workflow_document_id,
      createdBy: header.created_by || actorUserId,
      updatedBy: actorUserId
    }
  });
  const posted = await journalIF.postDraftJournal({ orgId, journalId: draft.journalId, actorUserId, client, source });

  const tableName = getTableNameForModule(header.module_code);
  if (tableName) {
    await client.query(
      `
      UPDATE ${tableName}
      SET period_id = $1,
          journal_entry_id = $2,
          updated_at = NOW()
      WHERE organization_id = $3 AND id = $4
      `,
      [period.id, posted.journalId || posted.id || posted.journal_id, orgId, header.id]
    );
  }

  return {
    period,
    journalId: posted.journalId || posted.id || posted.journal_id,
    payload
  };
}

function getTableNameForModule(moduleCode) {
  const tableMap = {
    expense: "operational_documents",
    petty_cash: "operational_documents",
    advance: "operational_documents",
    refund: "operational_documents",
    goods_receipt: "operational_documents",
    return: "operational_documents"
  };
  return tableMap[moduleCode];
}

module.exports = {
  buildOperationalDocumentJournal
};
