const { pool } = require('../../../db/pool');
const { withTransaction } = require('../../../db/tx');

const { AppError } = require('../../../shared/errors/AppError');
const { sendOrganizationEmail, loadOrganizationSmtp } = require('../../../shared/email/smtpMailer');

const repo = require('./collections.repository');

async function queue({ orgId, asOfDate, minDaysPastDue, includeDisputed }) {
  const client = await pool.connect();
  try {
    return await repo.listQueue({ orgId, asOfDate, minDaysPastDue, includeDisputed, client });
  } finally {
    client.release();
  }
}

async function partnerOpenInvoices({ orgId, partnerId, asOfDate }) {
  const client = await pool.connect();
  try {
    return await repo.listPartnerOpenInvoices({ orgId, partnerId, asOfDate, client });
  } finally {
    client.release();
  }
}

// Templates
async function listTemplates({ orgId }) {
  const client = await pool.connect();
  try { return await repo.listTemplates({ orgId, client }); } finally { client.release(); }
}
async function createTemplate({ orgId, payload }) {
  return withTransaction(async (client) => repo.createTemplate({ orgId, payload, client }));
}
async function updateTemplate({ orgId, id, payload }) {
  return withTransaction(async (client) => repo.updateTemplate({ orgId, id, payload, client }));
}
async function deleteTemplate({ orgId, id }) {
  return withTransaction(async (client) => repo.deleteTemplate({ orgId, id, client }));
}

// Rules
async function listRules({ orgId }) {
  const client = await pool.connect();
  try { return await repo.listRules({ orgId, client }); } finally { client.release(); }
}
async function createRule({ orgId, payload }) {
  return withTransaction(async (client) => repo.createRule({ orgId, payload, client }));
}
async function updateRule({ orgId, id, payload }) {
  return withTransaction(async (client) => repo.updateRule({ orgId, id, payload, client }));
}
async function deleteRule({ orgId, id }) {
  return withTransaction(async (client) => repo.deleteRule({ orgId, id, client }));
}

// Cases
async function listCases({ orgId, status }) {
  const client = await pool.connect();
  try { return await repo.listCases({ orgId, status, client }); } finally { client.release(); }
}
async function createCase({ orgId, actorUserId, payload }) {
  return withTransaction(async (client) => {
    const created = await repo.createCase({ orgId, actorUserId, payload, client });
    await repo.addCaseAction({ orgId, caseId: created.id, actorUserId, action_type: 'case_opened', payload: { notes: payload.notes||null }, client });
    return created;
  });
}
async function updateCase({ orgId, caseId, payload }) {
  return withTransaction(async (client) => repo.updateCase({ orgId, caseId, payload, client }));
}
async function addAction({ orgId, caseId, actorUserId, action_type, payload }) {
  return withTransaction(async (client) => repo.addCaseAction({ orgId, caseId, actorUserId, action_type, payload, client }));
}

// Dunning run generation (manual)
async function generateDunningRun({ orgId, actorUserId, ruleId, asOfDate }) {
  return withTransaction(async (client) => {
    const run = await repo.generateDunningRun({ orgId, actorUserId, ruleId, asOfDate, client });
    return await repo.getDunningRun({ orgId, runId: run.id, client });
  });
}

async function listDunningRuns({ orgId }) {
  const client = await pool.connect();
  try {
    const { rows } = await client.query(`SELECT dr.*, r.name AS rule_name
         FROM dunning_runs dr
         LEFT JOIN dunning_rules r ON r.id=dr.rule_id AND r.organization_id=dr.organization_id
        WHERE dr.organization_id=$1
        ORDER BY dr.created_at DESC, dr.id DESC`, [orgId]);
    return rows;
  } finally { client.release(); }
}

async function getDunningRun({ orgId, runId }) {
  const client = await pool.connect();
  try { return await repo.getDunningRun({ orgId, runId, client }); } finally { client.release(); }
}

// Emails the reminders of a run that are still waiting. SMS, WhatsApp and letters are
// sent outside AptBooks and are recorded with markReminderSent.
async function sendDunningRun({ orgId, runId }) {
  const run = await getDunningRun({ orgId, runId });
  const waiting = run.items.filter((item) => ['pending', 'failed'].includes(item.status) && item.message_preview?.channel === 'email');
  if (!waiting.length) throw new AppError(409, 'This run has no email reminders waiting to be sent');
  await loadOrganizationSmtp(orgId);

  const result = { sent: 0, failed: 0, missingEmail: 0 };
  for (const item of waiting) {
    if (!item.partner_email) {
      result.missingEmail += 1;
      continue;
    }
    // Claimed first, so two people pressing Send cannot email a customer twice.
    const claimed = await moveItem({ orgId, runId, itemId: item.id, from: ['pending', 'failed'], to: 'sending' });
    if (!claimed) continue;
    let status = 'sent';
    try {
      const { subject, body } = item.message_preview;
      await sendOrganizationEmail({ orgId, to: item.partner_email, subject: subject.replace(/[\r\n]+/g, ' '), text: body });
    } catch (_) {
      status = 'failed';
    }
    await moveItem({ orgId, runId, itemId: item.id, from: ['sending'], to: status });
    result[status] += 1;
  }
  await withTransaction((client) => repo.refreshRunStatus({ orgId, runId, client }));
  return { ...result, run: await getDunningRun({ orgId, runId }) };
}

async function moveItem({ orgId, runId, itemId, from, to }) {
  return withTransaction((client) => repo.setRunItemStatus({ orgId, runId, itemId, from, to, client }));
}

async function markReminderSent({ orgId, runId, itemId }) {
  return withTransaction(async (client) => {
    const moved = await repo.setRunItemStatus({ orgId, runId, itemId, from: ['pending', 'failed'], to: 'sent', client });
    if (!moved) throw new AppError(409, 'Reminder not found or already sent');
    await repo.refreshRunStatus({ orgId, runId, client });
    return repo.getDunningRun({ orgId, runId, client });
  });
}

module.exports = {
  queue,
  partnerOpenInvoices,
  listTemplates,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  listRules,
  createRule,
  updateRule,
  deleteRule,
  listCases,
  createCase,
  updateCase,
  addAction,
  generateDunningRun,
  sendDunningRun,
  markReminderSent,
  listDunningRuns,
  getDunningRun
};
