const { pool } = require("../../db/pool");
const { AppError } = require("../../shared/errors/AppError");
const documentsRepo = require("../documents/documents.repository");
const documentsSvc = require("../documents/documents.service");

/**
 * Approving a workflow document that belongs to a record (a journal, a payroll
 * run, a stock count...) has to go through that record's own service. Otherwise
 * the document moves on while the record stays "submitted".
 *
 * Services are required lazily because they depend on the documents workflow.
 */
const operational = (service) => ({
  permission: "approvals.act",
  approve: (ctx) => service().approveWorkflow({ ...ctx.base, documentId: ctx.entityId, comment: ctx.comment }),
  reject: (ctx) => service().rejectWorkflow({ ...ctx.base, documentId: ctx.entityId, comment: ctx.comment }),
});

const inventoryTransaction = {
  permission: "inventory.transactions.approve",
  approve: (ctx) => require("../../modules/inventory/transactions/transactions.service")
    .approveTransactionWorkflow({ ...ctx.base, transactionId: ctx.entityId, comment: ctx.comment }),
  reject: (ctx) => require("../../modules/inventory/transactions/transactions.service")
    .rejectTransactionWorkflow({ ...ctx.base, transactionId: ctx.entityId, comment: ctx.comment }),
};

const transaction = (load, noun, idKey) => ({
  permission: "approvals.act",
  approve: (ctx) => load()[`approve${noun}Workflow`]({ ...ctx.base, [idKey]: ctx.entityId, comment: ctx.comment }),
  reject: (ctx) => load()[`reject${noun}Workflow`]({ ...ctx.base, [idKey]: ctx.entityId, comment: ctx.comment }),
});

const handlers = {
  invoice: transaction(() => require("../../modules/transactions/invoices/invoices.service"), "Invoice", "invoiceId"),
  bill: transaction(() => require("../../modules/transactions/bills/bills.service"), "Bill", "billId"),
  payment_in: transaction(() => require("../../modules/transactions/receipts/customer-receipts/customerReceipts.service"), "CustomerReceipt", "id"),
  payment_out: transaction(() => require("../../modules/transactions/payments/vendor-payments/vendorPayments.service"), "VendorPayment", "id"),
  credit_note: transaction(() => require("../../modules/transactions/credit-notes/creditNotes.service"), "CreditNote", "id"),
  debit_note: transaction(() => require("../../modules/transactions/debit-notes/debitNotes.service"), "DebitNote", "id"),
  sales_order: operational(() => require("../../modules/transactions/sales-orders/salesorders.service")),
  return: operational(() => require("../../modules/transactions/returns/returns.service")),
  petty_cash: operational(() => require("../../modules/transactions/petty-cash/pettycash.service")),
  advance: operational(() => require("../../modules/transactions/advances/advances.service")),
  goods_receipt: operational(() => require("../../modules/transactions/goods-receipts/goodsreceipts.service")),
  purchase_requisition: operational(() => require("../../modules/transactions/purchase-requisitions/purchaserequisitions.service")),
  quotation: operational(() => require("../../modules/transactions/quotations/quotations.service")),
  purchase_order: operational(() => require("../../modules/transactions/purchase-orders/purchaseorders.service")),
  expense: operational(() => require("../../modules/transactions/expenses/expenses.service")),
  refund: operational(() => require("../../modules/transactions/refunds/refunds.service")),
  stock_adjustment: inventoryTransaction,
  stock_transfer: inventoryTransaction,
  stock_issue: inventoryTransaction,
  stock_receive: inventoryTransaction,
  journal_entry: {
    permission: "accounting.journal.approve",
    rejectPermission: "accounting.journal.reject",
    approve: (ctx) => require("../../interfaces/journalPosting.interface")
      .approveSubmittedJournal({ ...ctx.base, journalId: ctx.entityId }),
    reject: (ctx) => require("../../interfaces/journalPosting.interface")
      .rejectSubmittedJournal({ ...ctx.base, journalId: ctx.entityId, reason: ctx.comment || "Rejected" }),
  },
  stock_count: {
    permission: "inventory.transactions.approve",
    approve: (ctx) => require("../../modules/inventory/stock-counts/stockCounts.service")
      .approveStockCountWorkflow({ ...ctx.base, id: ctx.entityId, comment: ctx.comment }),
    reject: (ctx) => require("../../modules/inventory/stock-counts/stockCounts.service")
      .rejectStockCountWorkflow({ ...ctx.base, id: ctx.entityId, comment: ctx.comment }),
  },
  writeoff: {
    permission: "writeoffs.approve",
    approve: (ctx) => require("../../modules/ar/writeoffs/writeoffs.service")
      .approve({ ...ctx.base, id: ctx.entityId, comment: ctx.comment }),
    reject: (ctx) => require("../../modules/ar/writeoffs/writeoffs.service")
      .reject({ ...ctx.base, id: ctx.entityId, reason: ctx.comment }),
  },
  leave_request: {
    permission: "hr.leave.approve",
    approve: (ctx) => require("../../modules/hr/leave/leave.service")
      .approveLeaveRequest({ ...ctx.base, requestId: ctx.entityId, audit: ctx.audit, writeAudit: ctx.writeAudit }),
    reject: (ctx) => require("../../modules/hr/leave/leave.service")
      .rejectLeaveRequest({ ...ctx.base, requestId: ctx.entityId, payload: { reason: ctx.comment }, audit: ctx.audit, writeAudit: ctx.writeAudit }),
  },
  payroll_run: {
    permission: "hr.payroll.approve",
    approve: (ctx) => require("../../modules/hr/payroll/runs/payrollRuns.service")
      .approveRunWorkflow({ ...ctx.base, runId: ctx.entityId, comment: ctx.comment }),
    reject: (ctx) => require("../../modules/hr/payroll/runs/payrollRuns.service")
      .rejectRunWorkflow({ ...ctx.base, runId: ctx.entityId, comment: ctx.comment }),
  },
  budget: {
    permission: "reporting.budgets.approve",
    parent: { sql: "SELECT budget_id AS parent_id FROM budget_versions WHERE organization_id=$1 AND id=$2" },
    approve: (ctx) => require("../../reporting/budgets/budgets.service")
      .approveVersion({ ...ctx.base, budgetId: ctx.parentId, versionId: ctx.entityId, comment: ctx.comment, req: ctx.req }),
    reject: (ctx) => require("../../reporting/budgets/budgets.service")
      .rejectVersion({ ...ctx.base, budgetId: ctx.parentId, versionId: ctx.entityId, reason: ctx.comment, req: ctx.req }),
  },
  forecast: {
    permission: "reporting.forecasts.approve",
    parent: { sql: "SELECT forecast_id AS parent_id FROM forecast_versions WHERE organization_id=$1 AND id=$2" },
    approve: (ctx) => require("../../reporting/forecasts/forecasts.service")
      .approveVersion({ ...ctx.base, forecastId: ctx.parentId, versionId: ctx.entityId, comment: ctx.comment, req: ctx.req }),
    reject: (ctx) => require("../../reporting/forecasts/forecasts.service")
      .rejectVersion({ ...ctx.base, forecastId: ctx.parentId, versionId: ctx.entityId, reason: ctx.comment, req: ctx.req }),
  },
  project: {
    permission: "reporting.projects.manage",
    approve: (ctx) => require("../../reporting/dimensions/projects.service")
      .approveProjectWorkflow({ ...ctx.base, projectId: ctx.entityId, comment: ctx.comment, req: ctx.req }),
    reject: (ctx) => require("../../reporting/dimensions/projects.service")
      .rejectProjectWorkflow({ ...ctx.base, projectId: ctx.entityId, comment: ctx.comment, req: ctx.req }),
  },
  lease: {
    permission: "compliance.ifrs16.manage",
    approve: (ctx) => require("../../compliance/ifrs16/services/workflow.service")
      .approveLease({ ...ctx.base, leaseId: ctx.entityId, comment: ctx.comment }),
    reject: (ctx) => require("../../compliance/ifrs16/services/workflow.service")
      .rejectLease({ ...ctx.base, leaseId: ctx.entityId, comment: ctx.comment }),
  },
  lease_modification: {
    permission: "compliance.ifrs16.manage",
    parent: { sql: "SELECT lease_id AS parent_id FROM lease_modifications WHERE organization_id=$1 AND id=$2" },
    approve: (ctx) => require("../../compliance/ifrs16/services/workflow.service")
      .approveLeaseModification({ ...ctx.base, leaseId: ctx.parentId, modificationId: ctx.entityId, comment: ctx.comment }),
    reject: (ctx) => require("../../compliance/ifrs16/services/workflow.service")
      .rejectLeaseModification({ ...ctx.base, leaseId: ctx.parentId, modificationId: ctx.entityId, comment: ctx.comment }),
  },
  contract: {
    permission: "compliance.ifrs15.manage",
    approve: (ctx) => require("../../compliance/ifrs15/ifrs15.service")
      .approveContractWorkflow({ ...ctx.base, contractId: ctx.entityId, comment: ctx.comment }),
    reject: (ctx) => require("../../compliance/ifrs15/ifrs15.service")
      .rejectContractWorkflow({ ...ctx.base, contractId: ctx.entityId, comment: ctx.comment }),
  },
  ifrs9_model_change: {
    permission: "compliance.ifrs9.approve",
    approve: (ctx) => require("../../compliance/ifrs9/ifrs9.service")
      .approveModelChangeRequest({ ...ctx.base, changeId: ctx.entityId, comment: ctx.comment, audit: ctx.audit || {} }),
    reject: (ctx) => require("../../compliance/ifrs9/ifrs9.service")
      .rejectModelChangeRequest({ ...ctx.base, changeId: ctx.entityId, comment: ctx.comment, audit: ctx.audit || {} }),
  },
  tax_return: {
    permission: "tax.manage",
    approve: (ctx) => require("../../reporting/tax/tax.service")
      .approveReturnWorkflow({ ...ctx.base, returnId: ctx.entityId, comment: ctx.comment }),
    reject: (ctx) => require("../../reporting/tax/tax.service")
      .rejectReturnWorkflow({ ...ctx.base, returnId: ctx.entityId, comment: ctx.comment }),
  },
  withholding_remittance: {
    permission: "tax.approve",
    approve: (ctx) => require("../../core/accounting/tax/tax.service")
      .approveWithholdingRemittance({ ...ctx.base, remittanceId: ctx.entityId, comment: ctx.comment }),
    reject: (ctx) => require("../../core/accounting/tax/tax.service")
      .rejectWithholdingRemittance({ ...ctx.base, remittanceId: ctx.entityId, reason: ctx.comment }),
  },
  withholding_certificate: {
    permission: "tax.approve",
    approve: (ctx) => require("../../core/accounting/tax/tax.service")
      .approveWithholdingCertificate({ ...ctx.base, certificateId: ctx.entityId, comment: ctx.comment }),
    reject: (ctx) => require("../../core/accounting/tax/tax.service")
      .rejectWithholdingCertificate({ ...ctx.base, certificateId: ctx.entityId, reason: ctx.comment }),
  },
};

async function hasPermission({ orgId, userId, code }) {
  const { rows } = await pool.query(
    `SELECT 1
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
       JOIN role_permissions rp ON rp.role_id = r.id
       JOIN permissions p ON p.id = rp.permission_id
      WHERE ur.user_id=$1 AND r.organization_id=$2 AND p.code=$3
      LIMIT 1`,
    [userId, orgId, code]
  );
  return rows.length > 0;
}

/**
 * Act on a workflow document and keep the record it belongs to in step.
 * While an approval level is open, being assigned to that level (checked by the
 * documents workflow) is what allows the decision. With no open level the
 * module's own approval permission is needed.
 */
async function actOnDocument({ action, orgId, documentId, userId, comment = null, req = null, writeAudit = null }) {
  const doc = await documentsRepo.getDocumentById({ orgId, documentId });
  if (!doc) throw new AppError(404, "Document not found");

  const handler = handlers[String(doc.entity_type || "").toLowerCase()];
  const linked = handler && await isLinkedToRecord({ orgId, doc });
  if (!linked) {
    const act = action === "approve" ? documentsSvc.approveDocument : documentsSvc.rejectDocument;
    return act({ orgId, documentId, userId, comment });
  }

  if (!(await documentsRepo.getCurrentPendingApproval({ documentId }))) {
    const code = (action === "reject" && handler.rejectPermission) || handler.permission;
    if (!(await hasPermission({ orgId, userId, code }))) throw new AppError(403, "Forbidden");
  }

  const ctx = { base: { orgId, actorUserId: userId }, entityId: doc.entity_id, comment, audit: req?.audit || null, req, writeAudit };
  if (handler.parent) {
    const { rows } = await pool.query(handler.parent.sql, [orgId, doc.entity_id]);
    if (!rows.length) throw new AppError(404, "Record not found");
    ctx.parentId = rows[0].parent_id;
  }

  const entity = await handler[action](ctx);
  const document = await documentsRepo.getDocumentById({ orgId, documentId });
  return { document, approval: null, next: null, entity };
}

const recordTables = {
  invoice: "invoices",
  bill: "bills",
  payment_in: "customer_receipts",
  payment_out: "vendor_payments",
  credit_note: "credit_notes",
  debit_note: "debit_notes",
  sales_order: "operational_documents",
  return: "operational_documents",
  petty_cash: "operational_documents",
  advance: "operational_documents",
  goods_receipt: "operational_documents",
  purchase_requisition: "operational_documents",
  quotation: "operational_documents",
  purchase_order: "operational_documents",
  expense: "operational_documents",
  refund: "operational_documents",
  stock_adjustment: "inventory_transactions",
  stock_transfer: "inventory_transactions",
  stock_issue: "inventory_transactions",
  stock_receive: "inventory_transactions",
  journal_entry: "journal_entries",
  stock_count: "inventory_stock_counts",
  leave_request: "hr_leave_requests",
  payroll_run: "hr_payroll_runs",
  budget: "budget_versions",
  forecast: "forecast_versions",
  project: "projects",
  lease: "leases",
  lease_modification: "lease_modifications",
  contract: "ifrs15_contracts",
  ifrs9_model_change: "ifrs9_model_change_requests",
  tax_return: "tax_returns",
  withholding_remittance: "withholding_remittances",
  withholding_certificate: "withholding_certificates",
  writeoff: "writeoffs",
};

// People can also attach free-standing documents to a record. Only the document
// the record itself points at drives that record's status.
async function isLinkedToRecord({ orgId, doc }) {
  const table = recordTables[String(doc.entity_type).toLowerCase()];
  const { rows } = await pool.query(
    `SELECT 1 FROM ${table} WHERE organization_id=$1 AND id=$2 AND workflow_document_id=$3`,
    [orgId, doc.entity_id, doc.id]
  );
  return rows.length > 0;
}

module.exports = { actOnDocument, handledEntityTypes: Object.keys(handlers), recordTables };
