const { pool } = require("../../../db/pool");
const { withTransaction } = require("../../../db/tx");
const { AppError } = require("../../../shared/errors/AppError");
const periodIF = require("../../../interfaces/periodManagement.interface");
const partnerIF = require("../../../interfaces/partnerManagement.interface");
const journalIF = require("../../../interfaces/journalPosting.interface");
const documentableSvc = require("../../../workflow/documents/documentable.service");

const { refundedAmountSql, getRefundSummary, assertNoPostedRefunds } = require("../_shared/refundSources.service");
const repo = require("./debitNotes.repository");
const { propagateDocumentWorkflowToJournal } = require("../_shared/workflowJournalAudit.service");
const { resolveLineTaxes, round2, loadLineTaxDetails, summarizeResolvedTaxes } = require("../../../shared/tax/multiTax");
const { multiplyQtyByUnitPriceToMoney, parseDecimalToBigInt, bigIntToDecimalString } = require("../../../shared/utils/money");
const { writeAudit } = require("../../../core/foundation/audit-logs/audit.service");
const { assertSourceNotInFinalizedTaxReturn } = require("../../../shared/tax/taxVoidCompliance");
const fiscalizationSvc = require("../../integrations/fiscalization/fiscalization.service");
const { enrichLines, buildDetailMeta } = require("../_shared/detailEnrichment");
async function calcTotals({ client, orgId, lines, payload = {} }) {
  let subtotalCents = 0n;
  let taxTotalCents = 0n;
  for (const l of lines) {
    const qty = l.quantity ?? 1;
    const unitPrice = l.unitPrice ?? 0;
    const lineCents = multiplyQtyByUnitPriceToMoney(qty, unitPrice, 4, 2);
    const lineTotal = bigIntToDecimalString(lineCents, 2);
    l.lineTotal = lineTotal;
    const tax = await resolveLineTaxes({
      client,
      orgId,
      line: l,
      defaultTaxableAmount: lineTotal,
      context: {
        partnerId: payload.vendorId || null,
        partnerType: 'vendor',
        transactionScope: 'purchases',
        documentType: 'debit_note',
        documentDate: payload.debitNoteDate || null,
        supplyType: l.supplyType || payload.supplyType || null,
        jurisdictionId: payload.jurisdictionId || null,
        placeOfSupplyCountryCode: l.placeOfSupplyCountryCode || payload.placeOfSupplyCountryCode || null
      }
    });
    const resolvedTaxSummary = summarizeResolvedTaxes(tax.components);
    const taxableCents = lineCents - parseDecimalToBigInt(resolvedTaxSummary.inclusiveNonWithholdingTax, 2);
    l.taxableAmount = bigIntToDecimalString(taxableCents, 2);
    l.taxAmount = resolvedTaxSummary.totalNonWithholdingTax;
    l.taxCodeId = tax.selectedTaxCodeId || null;
    l.taxDetails = tax.components;
    subtotalCents += taxableCents;
    taxTotalCents += parseDecimalToBigInt(l.taxAmount, 2);
  }
  return {
    subtotal: bigIntToDecimalString(subtotalCents, 2),
    tax_total: bigIntToDecimalString(taxTotalCents, 2),
    total: bigIntToDecimalString(subtotalCents + taxTotalCents, 2)
  };
}

async function getTaxSettings({ orgId, client }) {
  const db = client || pool;
  const { rows } = await db.query(`SELECT * FROM tax_settings WHERE organization_id=$1`, [orgId]);
  return rows[0] || null;
}

async function getDebitNoteBalances({ orgId, debitNoteId, client }) {
  const db = client || pool;
  const { rows } = await db.query(
    `SELECT
        dn.total,
        COALESCE((SELECT SUM(td.tax_amount) FROM debit_note_line_tax_details td JOIN debit_note_lines tl ON tl.id = td.line_id WHERE tl.debit_note_id = dn.id AND UPPER(td.tax_type) = 'WITHHOLDING'), 0) AS withholding,
        COALESCE(SUM(dna.amount_applied),0) AS applied,
        ${refundedAmountSql("debit_note", "dn")} AS refunded
     FROM debit_notes dn
     LEFT JOIN debit_note_applications dna ON dna.debit_note_id = dn.id AND dna.organization_id=dn.organization_id
     WHERE dn.organization_id=$1 AND dn.id=$2
     GROUP BY dn.id, dn.total`,
    [orgId, debitNoteId]
  );
  if (!rows.length) throw new AppError(404, "Debit note not found");
  const total = Number(rows[0].total || 0);
  const applied = Number(rows[0].applied || 0);
  const refunded = Number(rows[0].refunded || 0);
  // Withholding on the note reverses through its own ledger account, so only the
  // net amount can be applied to the partner balance.
  const remaining = Number((total - Number(rows[0].withholding || 0) - applied - refunded).toFixed(2));
  return { total, total_amount: total, applied, applied_amount: applied, refunded, refunded_amount: refunded, remaining, remaining_amount: remaining };
}

async function getBillOpenBalance({ orgId, billId, client }) {
  const db = client || pool;
  const { rows } = await db.query(
    `WITH palloc AS (
      SELECT vpa.bill_id, SUM(vpa.amount_applied) AS allocated
      FROM vendor_payment_allocations vpa
      JOIN vendor_payments vp ON vp.id = vpa.vendor_payment_id
      WHERE vp.organization_id=$1 AND vp.status='posted'
      GROUP BY vpa.bill_id
    ), dnalloc AS (
      SELECT dna.bill_id, SUM(dna.amount_applied) AS applied
      FROM debit_note_applications dna
      JOIN debit_notes dn ON dn.id = dna.debit_note_id
      WHERE dna.organization_id=$1 AND dn.status='issued'
      GROUP BY dna.bill_id
    )
    SELECT COALESCE(b.net_settlement_total, b.total) AS total,
           COALESCE(palloc.allocated,0) AS payments_allocated,
           COALESCE(dnalloc.applied,0) AS debit_applied
      FROM bills b
      LEFT JOIN palloc ON palloc.bill_id = b.id
      LEFT JOIN dnalloc ON dnalloc.bill_id = b.id
     WHERE b.organization_id=$1 AND b.id=$2`,
    [orgId, billId]
  );
  if (!rows.length) throw new AppError(404, "Bill not found");
  const total = Number(rows[0].total || 0);
  const allocated = Number(rows[0].payments_allocated || 0);
  const debit = Number(rows[0].debit_applied || 0);
  return Number((total - allocated - debit).toFixed(2));
}

async function refreshBillPaidStatus({ orgId, billId, client }) {
  const open = await getBillOpenBalance({ orgId, billId, client });
  await client.query(
    `UPDATE bills
        SET status = CASE
              WHEN status='issued' AND $3::numeric <= 0::numeric THEN 'paid'
              WHEN status='paid' AND $3::numeric > 0::numeric THEN 'issued'
              ELSE status
            END,
            updated_at=NOW()
      WHERE organization_id=$1 AND id=$2`,
    [orgId, billId, open]
  );
}

async function createDraftDebitNote({ orgId, actorUserId, payload }) {
  const vendor = await partnerIF.getPartnerForOrg({ orgId, partnerId: payload.vendorId });
  if (vendor.type !== 'vendor') throw new AppError(400, "Partner is not a vendor");
  if (vendor.status !== 'active') throw new AppError(400, "Vendor is inactive");
  if (!vendor.default_payable_account_id) throw new AppError(400, "Vendor missing defaultPayableAccountId");

  return withTransaction(async (client) => {
    const totals = await calcTotals({ client, orgId, lines: payload.lines, payload });
    return repo.createDraft({ orgId, actorUserId, payload, totals, client });
  });
}

async function updateDraftDebitNote({ orgId, actorUserId, id, payload }) {
  const vendor = await partnerIF.getPartnerForOrg({ orgId, partnerId: payload.vendorId });
  if (vendor.type !== 'vendor') throw new AppError(400, "Partner is not a vendor");
  if (vendor.status !== 'active') throw new AppError(400, "Vendor is inactive");
  if (!vendor.default_payable_account_id) throw new AppError(400, "Vendor missing defaultPayableAccountId");

  return withTransaction(async (client) => {
    const { rows } = await client.query(`SELECT * FROM debit_notes WHERE organization_id=$1 AND id=$2 FOR UPDATE`, [orgId, id]);
    if (!rows.length) throw new AppError(404, "Debit Note not found");
    const before = rows[0];
    if (!['draft', 'rejected'].includes(before.status)) throw new AppError(409, "Only draft or rejected debit notes can be edited");

    const totals = await calcTotals({ client, orgId, lines: payload.lines, payload });
    const { rows: updatedRows } = await client.query(
      `UPDATE debit_notes
          SET vendor_id=$3, debit_note_date=$4, memo=$5, subtotal=$6, tax_total=$7, total=$8, updated_at=NOW()
        WHERE organization_id=$1 AND id=$2 RETURNING *`,
      [orgId, id, payload.vendorId, payload.debitNoteDate, payload.memo || null, totals.subtotal, totals.tax_total, totals.total]
    );
    await client.query(`DELETE FROM debit_note_lines WHERE debit_note_id=$1`, [id]);
    for (let i = 0; i < payload.lines.length; i++) {
      const l = payload.lines[i];
      const { rows: lineRows } = await client.query(
        `INSERT INTO debit_note_lines(
           debit_note_id, line_no, description, quantity, unit_price, line_total, expense_account_id, tax_code_id, tax_amount, taxable_amount
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [id, i + 1, l.description, l.quantity ?? 1, l.unitPrice, l.lineTotal, l.expenseAccountId, l.taxCodeId || null, l.taxAmount || 0, l.taxableAmount ?? l.lineTotal ?? 0]
      );
      await require("../../../shared/tax/multiTax").insertLineTaxDetails({ client, tableName: 'debit_note_line_tax_details', lineId: lineRows[0].id, details: l.taxDetails || [] });
    }
    await writeAudit({ organizationId: orgId, actorUserId, action: 'debit_note.draft_updated', entityType: 'debit_notes', entityId: id, before, after: updatedRows[0], client });
    return updatedRows[0];
  });
}

async function listDebitNotes({ orgId, query }) {
  const client = await pool.connect();
  try {
    return await repo.list({ orgId, query, client });
  } finally {
    client.release();
  }
}

async function getDebitNoteDetails({ orgId, id, currentUserId }) {
  const client = await pool.connect();
  try {
    const dn = await repo.getById({ orgId, id, client, currentUserId});
    if (!dn) throw new AppError(404, "Debit note not found");
    const lines = await repo.getLines({ id, client });
    const taxMap = await loadLineTaxDetails({ client, tableName: 'debit_note_line_tax_details', lineIds: lines.map((l) => l.id) });
    const applications = await repo.getApplications({ orgId, id, client });
    const bal = await getDebitNoteBalances({ orgId, debitNoteId: id, client });
    const enrichedLines = await enrichLines({ client, lines: lines.map((l) => ({ ...l, taxes: taxMap.get(l.id) || [] })) });
    return {
      ...dn,
      lines: enrichedLines,
      applications,
      balance: bal,
      refund: await getRefundSummary({ client, orgId, sourceType: "debit_note", sourceId: id }),
      detail_meta: buildDetailMeta({
        header: { ...dn, unapplied_amount: Number((bal?.remaining_amount ?? bal?.remaining ?? 0)) },
        lines: enrichedLines,
        extra: {
          paid: Number((bal?.applied_amount ?? bal?.applied ?? 0)),
          outstanding: Number((bal?.remaining_amount ?? bal?.remaining ?? 0)),
          unapplied_amount: Number((bal?.remaining_amount ?? bal?.remaining ?? 0))
        }
      })
    };
  } finally {
    client.release();
  }
}



async function assertDebitNoteApprovalStateAllowsIssue({ orgId, debitNote, client }) {
  return documentableSvc.assertEntityApprovedForAction({
    orgId,
    entityType: "debit_note",
    workflowDocumentId: debitNote.workflow_document_id,
    client,
    actionLabel: "issue"
  });
}

async function submitDebitNoteForApproval({ orgId, actorUserId, id }) {
  return withTransaction(async (client) => {
    const docEntity = await repo.getById({ orgId, id, client });
    if (!docEntity) throw new AppError(404, "Debit note not found");
    if (!["draft", "rejected"].includes(docEntity.status)) throw new AppError(409, "Only draft or rejected debit notes can be submitted");
    const lines = await repo.getLines({ id, client });
    const taxMap = await loadLineTaxDetails({ client, tableName: 'debit_note_line_tax_details', lineIds: lines.map((l) => l.id) });
    const applications = await repo.getApplications ? await repo.getApplications({ orgId, id, client }) : [];
    await documentableSvc.submitEntityForApproval({
      orgId,
      actorUserId,
      entityType: "debit_note",
      entity: docEntity,
      workflowDocumentId: docEntity.workflow_document_id,
      snapshot: {
        header: docEntity,
        lines,
        applications,
        totals: {
          subtotal: docEntity.subtotal,
          tax_total: docEntity.tax_total,
          total: docEntity.total
        },
        meta: {
          status: docEntity.status,
          journal_entry_id: docEntity.journal_entry_id || null,
          period_id: docEntity.period_id || null
        }
      },
      client,
      persistWorkflowDocumentId: async (workflowDocumentId) => {
        await client.query(
          `UPDATE debit_notes SET workflow_document_id=$3, updated_at=NOW() WHERE organization_id=$1 AND id=$2`,
          [orgId, id, workflowDocumentId]
        );
      }
    });

    const { rows } = await client.query(`UPDATE debit_notes SET status='submitted', submitted_at=NOW(), submitted_by=$3, approved_at=NULL, approved_by=NULL, rejected_at=NULL, rejected_by=NULL, rejection_reason=NULL, updated_at=NOW() WHERE organization_id=$1 AND id=$2 RETURNING *`, [orgId, id, actorUserId]);
    return rows[0];
  });
}

async function approveDebitNoteWorkflow({ orgId, actorUserId, id, comment }) {
  return withTransaction(async (client) => {
    const docEntity = await repo.getById({ orgId, id, client });
    if (!docEntity) throw new AppError(404, "Debit note not found");
    // Notes submitted before the status fix still carry "draft".
    if (!["submitted", "draft"].includes(docEntity.status)) throw new AppError(409, "Only submitted debit notes can be approved");
    if (!docEntity.workflow_document_id) throw new AppError(409, "Debit note has no workflow document");

    const approved = await documentableSvc.approveEntityDocument({
      orgId,
      actorUserId,
      entityType: "debit_note",
      workflowDocumentId: docEntity.workflow_document_id,
      creatorUserId: docEntity.created_by,
      comment,
      client
    });

    if (approved?.next) {
      const { rows } = await client.query(`UPDATE debit_notes SET status='submitted', updated_at=NOW() WHERE organization_id=$1 AND id=$2 RETURNING *`, [orgId, id]);
      return rows[0];
    }

    const { rows } = await client.query(`UPDATE debit_notes SET status='approved', approved_at=NOW(), approved_by=$3, updated_at=NOW() WHERE organization_id=$1 AND id=$2 RETURNING *`, [orgId, id, actorUserId]);
    return rows[0];
  });
}

async function rejectDebitNoteWorkflow({ orgId, actorUserId, id, comment }) {
  return withTransaction(async (client) => {
    const docEntity = await repo.getById({ orgId, id, client });
    if (!docEntity) throw new AppError(404, "Debit note not found");
    // Notes submitted before the status fix still carry "draft".
    if (!["submitted", "draft"].includes(docEntity.status)) throw new AppError(409, "Only submitted debit notes can be rejected");
    if (!docEntity.workflow_document_id) throw new AppError(409, "Debit note has no workflow document");

    const rejected = await documentableSvc.rejectEntityDocument({
      orgId,
      actorUserId,
      entityType: "debit_note",
      workflowDocumentId: docEntity.workflow_document_id,
      creatorUserId: docEntity.created_by,
      comment,
      client
    });

    await client.query(
      `UPDATE debit_notes SET status='rejected', rejected_at=NOW(), rejected_by=$3, rejection_reason=$4, updated_at=NOW() WHERE organization_id=$1 AND id=$2`,
      [orgId, id, actorUserId, comment || null]
    );

    const { rows } = await client.query(`UPDATE debit_notes SET status='rejected', rejected_at=NOW(), rejected_by=$3, rejection_reason=$4, updated_at=NOW() WHERE organization_id=$1 AND id=$2 RETURNING *`, [orgId, id, actorUserId, comment || null]);
    return rows[0];
  });
}

async function issueDebitNote({ orgId, actorUserId, id }) {
  return withTransaction(async (client) => {
    const dn = await repo.getById({ orgId, id, client });
    if (!dn) throw new AppError(404, "Debit note not found");
    if (!['draft','approved'].includes(dn.status)) throw new AppError(409, "Only draft/approved debit notes can be issued");

    await assertDebitNoteApprovalStateAllowsIssue({ orgId, debitNote: dn, client });

    const vendor = await partnerIF.getPartnerForOrg({ orgId, partnerId: dn.vendor_id, client });
    if (vendor.type !== 'vendor') throw new AppError(400, "Partner is not a vendor");
    if (vendor.status !== 'active') throw new AppError(400, "Vendor is inactive");
    if (!vendor.default_payable_account_id) throw new AppError(400, "Vendor missing defaultPayableAccountId");

    const lines = await repo.getLines({ id, client });
    const taxMap = await loadLineTaxDetails({ client, tableName: 'debit_note_line_tax_details', lineIds: lines.map((l) => l.id) });
    if (!lines.length) throw new AppError(400, "Debit note has no lines");

    const taxSettings = await getTaxSettings({ orgId, client });
    const inputTaxAccountId = taxSettings?.input_tax_account_id || null;
    const reverseChargeTaxAccountId = taxSettings?.reverse_charge_tax_account_id || inputTaxAccountId || null;
    const withholdingPayableAccountId = taxSettings?.withholding_tax_payable_account_id || null;

    const period = await periodIF.findOpenPeriodForDate({ orgId, date: dn.debit_note_date, client });

    const postingLines = lines.map((l) => ({ ...l, taxDetails: taxMap.get(l.id) || [] }));
    const { summarizeLineTaxDetails } = require("../../../shared/tax/posting");
    const taxSummary = summarizeLineTaxDetails(postingLines, { side: 'purchase' });

    const expenseMap = new Map();
    for (const l of postingLines) {
      const lineTax = taxSummary.byLineId.get(l.id) || { nonRecoverable: 0 };
      const expenseAmount = Number((Number(l.taxable_amount ?? l.line_total ?? 0) + Number(lineTax.nonRecoverable || 0)).toFixed(2));
      expenseMap.set(l.expense_account_id, (expenseMap.get(l.expense_account_id) || 0) + expenseAmount);
    }

    const journalLines = [];
    for (const [accountId, amt] of expenseMap.entries()) {
      journalLines.push({ accountId, debit: 0, credit: Number(amt.toFixed(2)), description: `Expense reversal for ${dn.debit_note_no}` });
    }

    if (taxSummary.recoverableInputTax > 0) {
      if (!inputTaxAccountId) throw new AppError(409, "Input tax account is not configured (tax_settings.input_tax_account_id)");
      journalLines.push({ accountId: inputTaxAccountId, debit: 0, credit: taxSummary.recoverableInputTax, description: `Recoverable input tax reversal for ${dn.debit_note_no}` });
    }
    if (taxSummary.reverseChargeTax > 0 && reverseChargeTaxAccountId) {
      journalLines.push({ accountId: reverseChargeTaxAccountId, debit: taxSummary.reverseChargeTax, credit: 0, description: `Reverse charge tax debit reversal for ${dn.debit_note_no}` });
      journalLines.push({ accountId: reverseChargeTaxAccountId, debit: 0, credit: taxSummary.reverseChargeTax, description: `Reverse charge tax credit reversal for ${dn.debit_note_no}` });
    }
    if (taxSummary.withholdingPayable > 0) {
      if (!withholdingPayableAccountId) {
        throw new AppError(409, 'Withholding tax payable account is not configured (tax_settings.withholding_tax_payable_account_id)');
      }
      journalLines.push({ accountId: withholdingPayableAccountId, debit: taxSummary.withholdingPayable, credit: 0, description: `Withholding tax payable reversal for ${dn.debit_note_no}` });
    }

    const computedPayableReduction = Number((journalLines.reduce((sum, line) => sum + Number(line.credit || 0), 0) - journalLines.reduce((sum, line) => sum + Number(line.debit || 0), 0)).toFixed(2));
    if (computedPayableReduction <= 0) {
      throw new AppError(400, `Computed payable reduction is invalid for ${dn.debit_note_no}`);
    }
    journalLines.unshift({ accountId: vendor.default_payable_account_id, debit: computedPayableReduction, credit: 0, description: `A/P reversal for ${dn.debit_note_no}` });

    const idempotencyKey = `debit_note:${id}:issue`;
    const draft = await journalIF.createDraftJournal({
      orgId,
      actorUserId,
      client,
      payload: {
        periodId: period.id,
        entryDate: dn.debit_note_date,
        typeCode: 'GENERAL',
        memo: `Debit Note ${dn.debit_note_no}` + (dn.memo ? `: ${dn.memo}` : ''),
        idempotencyKey,
        lines: journalLines
      }
    });

    await propagateDocumentWorkflowToJournal({
      client,
      journalId: draft.journalId,
      source: {
        orgId,
        workflowDocumentId: dn.workflow_document_id || null,
        createdBy: dn.created_by || actorUserId,
        submittedAt: dn.submitted_at || null,
        submittedBy: dn.submitted_by || null,
        approvedAt: dn.approved_at || null,
        approvedBy: dn.approved_by || null,
        updatedBy: actorUserId
      }
    });

    const posted = await journalIF.postDraftJournal({ orgId, journalId: draft.journalId, actorUserId, client });

    const issued = await repo.setIssued({
      orgId,
      id,
      periodId: period.id,
      journalEntryId: posted.journalId,
      actorUserId,
      client
    });
    await writeAudit({
      organizationId: orgId, actorUserId, action: "debit_note.issued",
      entityType: "debit_notes", entityId: id, before: dn, after: issued, client
    });
    return issued;
  });
}

async function applyDebitNote({ orgId, actorUserId, id, payload }) {
  return withTransaction(async (client) => {
    const amountAppliedCents = parseDecimalToBigInt(payload?.amountApplied ?? payload?.amount_applied ?? payload?.amount ?? '0', 2);
    const normalizedPayload = {
      billId: String(payload?.billId ?? payload?.bill_id ?? '').trim(),
      amountApplied: bigIntToDecimalString(amountAppliedCents, 2)
    };
    if (!normalizedPayload.billId) throw new AppError(400, "billId is required");
    if (amountAppliedCents <= 0n) {
      throw new AppError(400, "amountApplied must be > 0", null, "validation_error");
    }

    const dn = await repo.getById({ orgId, id, client });
    if (!dn) throw new AppError(404, "Debit note not found");
    if (dn.status !== 'issued') throw new AppError(409, "Only issued debit notes can be applied");
    await client.query(`SELECT id FROM debit_notes WHERE organization_id=$1 AND id=$2 FOR UPDATE`, [orgId, id]);

    const { rows: billRows } = await client.query(
      `SELECT * FROM bills WHERE organization_id=$1 AND id=$2`,
      [orgId, normalizedPayload.billId]
    );
    if (!billRows.length) throw new AppError(404, "Bill not found");
    const bill = billRows[0];
    if (bill.vendor_id !== dn.vendor_id) throw new AppError(409, "Bill vendor does not match debit note vendor");
    if (bill.status === 'voided') throw new AppError(409, "Cannot apply to voided bill");

    const dnBal = await getDebitNoteBalances({ orgId, debitNoteId: id, client });
    if (amountAppliedCents > parseDecimalToBigInt(dnBal.remaining ?? '0', 2)) throw new AppError(409, "Amount exceeds debit note remaining balance");

    const billOpen = await getBillOpenBalance({ orgId, billId: normalizedPayload.billId, client });
    if (amountAppliedCents > parseDecimalToBigInt(billOpen ?? '0', 2)) throw new AppError(409, "Amount exceeds bill open balance");

    const app = await repo.insertApplication({
      orgId,
      debitNoteId: id,
      billId: normalizedPayload.billId,
      amountApplied: normalizedPayload.amountApplied,
      actorUserId,
      client
    });

    await refreshBillPaidStatus({ orgId, billId: normalizedPayload.billId, client });
    const balance = await getDebitNoteBalances({ orgId, debitNoteId: id, client });
    const result = { ...app, balance, is_available_for_application: balance.remaining > 0 };
    await writeAudit({
      organizationId: orgId, actorUserId, action: "debit_note.applied",
      entityType: "debit_notes", entityId: id, before: dn, after: result, client
    });
    return result;
  });
}

async function voidDebitNote({ orgId, actorUserId, id, reason }) {
  return withTransaction(async (client) => {
    const dn = await repo.getById({ orgId, id, client });
    if (!dn) throw new AppError(404, "Debit note not found");
    if (dn.status !== 'issued') throw new AppError(409, "Only issued debit notes can be voided");

    const { rows: apps } = await client.query(
      `SELECT 1 FROM debit_note_applications WHERE organization_id=$1 AND debit_note_id=$2 LIMIT 1`,
      [orgId, id]
    );
    if (apps.length) throw new AppError(409, "Cannot void a debit note that has been applied");
    await assertNoPostedRefunds({ client, orgId, sourceType: "debit_note", sourceId: id });

    await assertSourceNotInFinalizedTaxReturn({ client, orgId, sourceType: "debit_note", sourceId: id });
    await fiscalizationSvc.prepareSourceForVoid({ db: client, orgId, actorUserId, sourceType: "debit_note", sourceId: id });

    if (!dn.journal_entry_id) throw new AppError(409, "Debit note has no journal entry to reverse");
    const rev = await journalIF.voidPostedJournal({
      orgId,
      journalId: dn.journal_entry_id,
      actorUserId,
      reason: reason || "Void debit note",
      client
    });

    const out = await repo.setVoided({
      orgId,
      id,
      reversalJournalEntryId: rev.reversalJournalId,
      actorUserId,
      reason: reason || null,
      client
    });
    await writeAudit({
      organizationId: orgId, actorUserId, action: "debit_note.voided",
      entityType: "debit_notes", entityId: id, before: dn, after: out, client
    });
    return out;
  });
}

module.exports = {
  createDraftDebitNote,
  updateDraftDebitNote,
  listDebitNotes,
  getDebitNoteDetails,
  submitDebitNoteForApproval,
  approveDebitNoteWorkflow,
  rejectDebitNoteWorkflow,
  assertDebitNoteApprovalStateAllowsIssue,
  issueDebitNote,
  applyDebitNote,
  voidDebitNote
};
