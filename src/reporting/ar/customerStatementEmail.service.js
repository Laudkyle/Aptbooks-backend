const { pool } = require("../../db/pool");
const { queryOne } = require("../../shared/db/repositoryStandard");
const { AppError } = require("../../shared/errors/AppError");
const { sendOrganizationEmail } = require("../../shared/email/smtpMailer");
const { customerStatement } = require("./ar.service");

const escapeHtml = (value) => String(value ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const ENTRY_LABELS = { opening_balance: "Opening balance", invoice: "Invoice", receipt: "Receipt" };

function isoDate(value) {
  if (!(value instanceof Date)) return String(value || "").slice(0, 10);
  const pad = (n) => String(n).padStart(2, "0");
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

function renderStatement({ organization, statement }) {
  const money = (value) => Number(value || 0).toLocaleString("en-GH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const cell = (value, align = "left") => `<td style="padding:6px 10px;border-bottom:1px solid #e2e8f0;text-align:${align}">${escapeHtml(value)}</td>`;
  const rows = statement.lines.map((line) => `<tr>${[
    cell(isoDate(line.date)),
    cell(ENTRY_LABELS[line.type] || line.type),
    cell(line.reference || ""),
    cell(line.debit ? money(line.debit) : "", "right"),
    cell(line.credit ? money(line.credit) : "", "right"),
    cell(money(line.balance), "right"),
  ].join("")}</tr>`).join("\n");
  const head = ["Date", "Type", "Reference", "Charges", "Payments", "Balance"]
    .map((label, index) => `<th style="padding:6px 10px;text-align:${index > 2 ? "right" : "left"}">${label}</th>`).join("");
  return `<div style="font-family:Arial,sans-serif;color:#0f172a">
<h2>Account statement</h2>
<p>${escapeHtml(statement.customer.name)}<br/>${escapeHtml(statement.from)} to ${escapeHtml(statement.to)}</p>
<table style="border-collapse:collapse;font-size:14px"><thead><tr style="background:#f1f5f9">${head}</tr></thead>
<tbody>
${rows}
</tbody></table>
<p><strong>Amount due: ${escapeHtml(organization.base_currency_code)} ${money(statement.closing_balance)}</strong></p>
<p>${escapeHtml(organization.name)}</p>
</div>`;
}

async function emailCustomerStatement({ orgId, customerId, fromDate, toDate }) {
  const statement = await customerStatement({ orgId, customerId, fromDate, toDate });
  const organization = await queryOne(
    pool,
    `SELECT o.name, o.base_currency_code, p.email
       FROM organizations o
       JOIN business_partners p ON p.organization_id = o.id
      WHERE o.id=$1 AND p.id=$2`,
    [orgId, customerId]
  );
  if (!organization?.email) throw new AppError(409, "This customer has no email address. Add one on the customer record first.");
  await sendOrganizationEmail({
    orgId,
    to: organization.email,
    subject: `Account statement from ${organization.name}`.replace(/[\r\n]+/g, " "),
    html: renderStatement({ organization, statement }),
  });
  return { sentTo: organization.email };
}

module.exports = { emailCustomerStatement, renderStatement };
