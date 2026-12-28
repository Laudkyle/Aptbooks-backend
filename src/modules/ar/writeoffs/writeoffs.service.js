const { pool } = require('../../../db/pool');
const { withTransaction } = require('../../../db/tx');
const { AppError } = require('../../../shared/errors/AppError');
const periodIF = require('../../../interfaces/periodManagement.interface');
const partnerIF = require('../../../interfaces/partnerManagement.interface');
const journalIF = require('../../../interfaces/journalPosting.interface');

const documentableSvc = require('../../../workflow/documents/documentable.service');
const { moneyUnits, moneyStringFromUnits } = require('../../../shared/utils/financialMath');

const repo = require('./writeoffs.repository');

const ENTITY_TYPE = 'writeoff';

async function listReasonCodes({ orgId }) {
  const client = await pool.connect();
  try { return await repo.listReasonCodes({ orgId, client }); } finally { client.release(); }
}
async function upsertReasonCode({ orgId, payload }) {
  return withTransaction(async (client) => repo.upsertReasonCode({ orgId, payload, client }));
}
async function deleteReasonCode({ orgId, code }) {
  return withTransaction(async (client) => repo.deleteReasonCode({ orgId, code, client }));
}

async function getSettings({ orgId }) {
  const client = await pool.connect();
  try { return await repo.getSettings({ orgId, client }); } finally { client.release(); }
}
async function upsertSettings({ orgId, payload }) {
  return withTransaction(async (client) => repo.upsertSettings({ orgId, payload, client }));
}

async function listWriteoffs({ orgId, status }) {
  const client = await pool.connect();
  try { return await repo.listWriteoffs({ orgId, status, client }); } finally { client.release(); }
}
async function getWriteoff({ orgId, id }) {
  const client = await pool.connect();
  try { return await repo.getWriteoff({ orgId, id, client }); } finally { client.release(); }
}

function assertWithinOutstanding({ amount, target, entityType }) {
  const units = moneyUnits(amount ?? '0');
  if (units <= 0n) throw new AppError(400, 'Write-off amount must be greater than zero');
  if (units > moneyUnits(target.outstanding)) {
    throw new AppError(409, `Write-off is more than the ${target.outstanding} still open on ${entityType} ${target.entity_no}`);
  }
}

async function createDraft({ orgId, actorUserId, payload }) {
  return withTransaction(async (client) => {
    const target = await repo.getTarget({ orgId, entityType: payload.entity_type, entityId: payload.entity_id, client });
    assertWithinOutstanding({ amount: payload.amount, target, entityType: payload.entity_type });
    return repo.createDraft({ orgId, actorUserId, payload: { ...payload, partner_id: target.partner_id }, client });
  });
}

async function submit({ orgId, id, actorUserId }) {
  return withTransaction(async (client) => {
    const wo = await repo.getWriteoff({ orgId, id, client });
    if (!['draft', 'rejected'].includes(wo.status)) throw new AppError(409, 'Only draft or rejected write-offs can be submitted');
    const target = await repo.getTarget({ orgId, entityType: wo.entity_type, entityId: wo.entity_id, client });
    await documentableSvc.submitEntityForApproval({
      orgId,
      actorUserId,
      entityType: ENTITY_TYPE,
      entity: { ...wo, entity_no: target.entity_no },
      workflowDocumentId: wo.workflow_document_id,
      snapshot: { header: wo, related: { target } },
      client,
      persistWorkflowDocumentId: (workflowDocumentId) => repo.setWorkflowDocument({ orgId, id, workflowDocumentId, client })
    });
    return repo.transitionStatus({ orgId, id, fromStatuses: ['draft', 'rejected'], toStatus: 'submitted', actorUserId, actionType: 'submitted', client });
  });
}

async function approve({ orgId, id, actorUserId, comment = null }) {
  return withTransaction(async (client) => {
    const wo = await repo.getWriteoff({ orgId, id, client });
    if (wo.status !== 'submitted') throw new AppError(409, 'Only submitted write-offs can be approved');
    // Write-offs submitted before they used the approval levels have no workflow document.
    if (!wo.workflow_document_id) throw new AppError(409, 'This write-off was submitted before approval levels applied. Reject it and submit it again.');
    const approval = await documentableSvc.approveEntityDocument({
      orgId, actorUserId, entityType: ENTITY_TYPE, workflowDocumentId: wo.workflow_document_id,
      creatorUserId: wo.created_by, comment, client
    });
    return repo.transitionStatus({
      orgId, id, fromStatuses: ['submitted'], toStatus: approval?.next ? 'submitted' : 'approved',
      actorUserId, actionType: approval?.next ? 'approval_step' : 'approved', payload: comment ? { comment } : null, client
    });
  });
}

async function reject({ orgId, id, actorUserId, reason }) {
  return withTransaction(async (client) => {
    const wo = await repo.getWriteoff({ orgId, id, client });
    if (wo.status !== 'submitted') throw new AppError(409, 'Only submitted write-offs can be rejected');
    if (wo.workflow_document_id) {
      await documentableSvc.rejectEntityDocument({
        orgId, actorUserId, entityType: ENTITY_TYPE, workflowDocumentId: wo.workflow_document_id,
        creatorUserId: wo.created_by, comment: reason, client
      });
    }
    return repo.transitionStatus({ orgId, id, fromStatuses: ['submitted'], toStatus: 'rejected', actorUserId, actionType: 'rejected', payload: { reason: reason || null }, client });
  });
}

async function voidWriteoff({ orgId, id, actorUserId, reason = null }) {
  return withTransaction(async (client) => {
    const wo = await repo.getWriteoff({ orgId, id, client });
    if (wo.status === 'submitted') throw new AppError(409, 'Reject this write-off before voiding it');
    let payload = null;
    if (wo.posted_journal_id) {
      const reversal = await journalIF.voidPostedJournal({
        orgId, journalId: wo.posted_journal_id, actorUserId, reason: reason || 'Write-off voided', client
      });
      payload = { reversal_journal_id: reversal.reversalJournalId };
    }
    return repo.transitionStatus({ orgId, id, fromStatuses: ['draft', 'rejected', 'approved', 'posted'], toStatus: 'void', actorUserId, actionType: 'voided', payload, client });
  });
}

async function resolvePostingAccounts({ orgId, writeoff, settings, client }) {
  if (writeoff.entity_type === 'invoice') {
    if (!settings.ar_bad_debt_expense_account_id) throw new AppError(400, 'Missing AR bad debt expense account in write-off settings');
    const customer = await partnerIF.getPartnerForOrg({ orgId, partnerId: writeoff.partner_id, client });
    if (!customer.default_receivable_account_id) throw new AppError(400, 'Customer missing default receivable account');
    return { debitAccountId: settings.ar_bad_debt_expense_account_id, creditAccountId: customer.default_receivable_account_id };
  }
  if (!settings.ap_writeoff_income_account_id) throw new AppError(400, 'Missing AP write-off income account in write-off settings');
  const vendor = await partnerIF.getPartnerForOrg({ orgId, partnerId: writeoff.partner_id, client });
  if (!vendor.default_payable_account_id) throw new AppError(400, 'Vendor missing default payable account');
  return { debitAccountId: vendor.default_payable_account_id, creditAccountId: settings.ap_writeoff_income_account_id };
}

async function post({ orgId, id, actorUserId, postingDate, memo }) {
  return withTransaction(async (client) => {
    const wo = await repo.getWriteoff({ orgId, id, client });
    if (wo.status !== 'approved') throw new AppError(400, 'Write-off must be approved before posting');
    const settings = await repo.getSettings({ orgId, client });
    if (!settings) throw new AppError(400, 'Write-off settings not configured');

    const target = await repo.getTarget({ orgId, entityType: wo.entity_type, entityId: wo.entity_id, forUpdate: true, client });
    assertWithinOutstanding({ amount: wo.amount, target, entityType: wo.entity_type });

    const entryDate = postingDate || new Date().toISOString().slice(0, 10);
    const period = await periodIF.findOpenPeriodForDate({ orgId, date: entryDate, client });
    const { debitAccountId, creditAccountId } = await resolvePostingAccounts({ orgId, writeoff: wo, settings, client });
    const amount = moneyStringFromUnits(moneyUnits(wo.amount));
    const description = `Write-off ${wo.entity_type} ${target.entity_no}`;
    const source = {
      type: ENTITY_TYPE, id: wo.id, action: 'post', reference: target.entity_no,
      module: wo.entity_type === 'invoice' ? 'receivables' : 'payables'
    };

    const draft = await journalIF.createDraftJournal({
      orgId, actorUserId, client, source,
      payload: {
        periodId: period.id,
        entryDate,
        typeCode: 'GENERAL',
        memo: memo || description,
        idempotencyKey: `writeoff:${wo.id}:post`,
        lines: [
          { accountId: debitAccountId, debit: amount, credit: '0.00', description },
          { accountId: creditAccountId, debit: '0.00', credit: amount, description }
        ]
      }
    });
    const posted = await journalIF.postDraftJournal({
      orgId, journalId: draft.journalId, actorUserId, client, source,
      sourceApproval: { entityType: ENTITY_TYPE, entityId: wo.id, workflowDocumentId: wo.workflow_document_id }
    });
    await repo.recordPosting({ orgId, id: wo.id, journalId: posted.journalId, actorUserId, client });
    return repo.getWriteoff({ orgId, id: wo.id, client });
  });
}

module.exports = {
  listReasonCodes,
  upsertReasonCode,
  deleteReasonCode,
  getSettings,
  upsertSettings,
  listWriteoffs,
  getWriteoff,
  createDraft,
  submit,
  approve,
  reject,
  voidWriteoff,
  post
};
