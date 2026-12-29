const { AppError } = require('../../../shared/errors/AppError');
const { listQuery } = require('../../../shared/db/listPage');

async function listReasonCodes({ orgId, client }) {
  const { rows } = await client.query(`SELECT * FROM writeoff_reason_codes WHERE organization_id=$1 ORDER BY code ASC`, [orgId]);
  return rows;
}

async function upsertReasonCode({ orgId, payload, client }) {
  const { rows } = await client.query(
    `INSERT INTO writeoff_reason_codes (organization_id, code, description, is_active)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (organization_id, code) DO UPDATE
       SET description=EXCLUDED.description,
           is_active=EXCLUDED.is_active,
           updated_at=NOW()
     RETURNING *`,
    [orgId, payload.code, payload.description||null, payload.is_active !== false]
  );
  return rows[0];
}

async function deleteReasonCode({ orgId, code, client }) {
  await client.query(`DELETE FROM writeoff_reason_codes WHERE organization_id=$1 AND code=$2`, [orgId, code]);
  return { ok: true };
}

async function getSettings({ orgId, client }) {
  const { rows } = await client.query(`SELECT * FROM writeoff_settings WHERE organization_id=$1`, [orgId]);
  return rows[0] || null;
}

async function upsertSettings({ orgId, payload, client }) {
  const { rows } = await client.query(
    `INSERT INTO writeoff_settings (organization_id, ar_bad_debt_expense_account_id, ap_writeoff_income_account_id)
     VALUES ($1,$2,$3)
     ON CONFLICT (organization_id) DO UPDATE
       SET ar_bad_debt_expense_account_id=EXCLUDED.ar_bad_debt_expense_account_id,
           ap_writeoff_income_account_id=EXCLUDED.ap_writeoff_income_account_id,
           updated_at=NOW()
     RETURNING *`,
    [orgId, payload.ar_bad_debt_expense_account_id||null, payload.ap_writeoff_income_account_id||null]
  );
  return rows[0];
}

async function listWriteoffs({ orgId, status, client }) {
  const { rows } = await listQuery(client, `SELECT w.*, rc.code AS reason_code,
            COALESCE(inv.invoice_no, bl.bill_no) AS document_no,
            COALESCE(inv.currency_code, bl.currency_code) AS currency_code,
            p.name AS partner_name
       FROM writeoffs w
       LEFT JOIN writeoff_reason_codes rc ON rc.id=w.reason_code_id
       LEFT JOIN invoices inv ON w.entity_type='invoice' AND inv.id=w.entity_id AND inv.organization_id=w.organization_id
       LEFT JOIN bills bl ON w.entity_type='bill' AND bl.id=w.entity_id AND bl.organization_id=w.organization_id
       LEFT JOIN business_partners p ON p.id=w.partner_id AND p.organization_id=w.organization_id
      WHERE w.organization_id=$1 AND ($2::text IS NULL OR w.status=$2)
      ORDER BY w.created_at DESC, w.id DESC`, [orgId, status||null], { search: ['COALESCE(inv.invoice_no, bl.bill_no)', 'p.name'], status: 'w.status' });
  return rows;
}

async function getWriteoff({ orgId, id, client }) {
  const { rows } = await client.query(
    `SELECT w.*, rc.code AS reason_code,
            COALESCE(inv.invoice_no, bl.bill_no) AS document_no,
            COALESCE(inv.currency_code, bl.currency_code) AS currency_code,
            p.name AS partner_name
       FROM writeoffs w
       LEFT JOIN writeoff_reason_codes rc ON rc.id=w.reason_code_id
       LEFT JOIN invoices inv ON w.entity_type='invoice' AND inv.id=w.entity_id AND inv.organization_id=w.organization_id
       LEFT JOIN bills bl ON w.entity_type='bill' AND bl.id=w.entity_id AND bl.organization_id=w.organization_id
       LEFT JOIN business_partners p ON p.id=w.partner_id AND p.organization_id=w.organization_id
      WHERE w.organization_id=$1 AND w.id=$2`,
    [orgId, id]
  );
  if (!rows.length) throw new AppError(404,'Write-off not found');
  const actions = await client.query(
    `SELECT * FROM writeoff_actions WHERE organization_id=$1 AND writeoff_id=$2 ORDER BY created_at ASC, id ASC`,
    [orgId, id]
  );
  return { ...rows[0], actions: actions.rows };
}

async function createDraft({ orgId, actorUserId, payload, client }) {
  const rcId = payload.reason_code
    ? (await client.query(`SELECT id FROM writeoff_reason_codes WHERE organization_id=$1 AND code=$2`, [orgId, payload.reason_code])).rows[0]?.id
    : null;

  const { rows } = await client.query(
    `INSERT INTO writeoffs (organization_id, entity_type, entity_id, partner_id, amount, reason_code_id, status, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,'draft',$7,$8)
     RETURNING *`,
    [orgId, payload.entity_type, payload.entity_id, payload.partner_id, payload.amount, rcId||null, payload.notes||null, actorUserId]
  );
  const w = rows[0];
  await client.query(
    `INSERT INTO writeoff_actions (organization_id, writeoff_id, action_type, payload, actor_user_id)
     VALUES ($1,$2,'created',$3,$4)`,
    [orgId, w.id, { notes: payload.notes||null }, actorUserId]
  );
  return w;
}

async function transitionStatus({ orgId, id, fromStatuses, toStatus, actorUserId, actionType, payload, client }) {
  const { rows } = await client.query(
    `UPDATE writeoffs
        SET status=$3, updated_at=NOW()
      WHERE organization_id=$1 AND id=$2 AND status = ANY($4)
      RETURNING *`,
    [orgId, id, toStatus, fromStatuses]
  );
  if (!rows.length) throw new AppError(400, 'Invalid status transition');
  await client.query(
    `INSERT INTO writeoff_actions (organization_id, writeoff_id, action_type, payload, actor_user_id)
     VALUES ($1,$2,$3,$4,$5)`,
    [orgId, id, actionType, payload||null, actorUserId]
  );
  return rows[0];
}

async function setWorkflowDocument({ orgId, id, workflowDocumentId, client }) {
  await client.query(
    `UPDATE writeoffs SET workflow_document_id=$3, updated_at=NOW() WHERE organization_id=$1 AND id=$2`,
    [orgId, id, workflowDocumentId]
  );
}

async function recordPosting({ orgId, id, journalId, actorUserId, client }) {
  const { rows } = await client.query(
    `UPDATE writeoffs SET posted_journal_id=$3, status='posted', updated_at=NOW()
      WHERE organization_id=$1 AND id=$2 AND status='approved'
      RETURNING id`,
    [orgId, id, journalId]
  );
  if (!rows.length) throw new AppError(400, 'Write-off not approved');
  await client.query(
    `INSERT INTO writeoff_actions (organization_id, writeoff_id, action_type, payload, actor_user_id)
     VALUES ($1,$2,'posted',$3,$4)`,
    [orgId, id, { journal_id: journalId }, actorUserId]
  );
}

const TARGETS = {
  invoice: {
    sql: `SELECT i.id, i.invoice_no AS entity_no, i.customer_id AS partner_id, COALESCE(oi.outstanding, 0) AS outstanding
            FROM invoices i
            LEFT JOIN reporting_ar_open_items oi ON oi.organization_id=i.organization_id AND oi.invoice_id=i.id
           WHERE i.organization_id=$1 AND i.id=$2`,
    lock: 'SELECT id FROM invoices WHERE organization_id=$1 AND id=$2 FOR UPDATE'
  },
  bill: {
    sql: `SELECT b.id, b.bill_no AS entity_no, b.vendor_id AS partner_id, COALESCE(oi.outstanding, 0) AS outstanding
            FROM bills b
            LEFT JOIN reporting_ap_open_items oi ON oi.organization_id=b.organization_id AND oi.bill_id=b.id
           WHERE b.organization_id=$1 AND b.id=$2`,
    lock: 'SELECT id FROM bills WHERE organization_id=$1 AND id=$2 FOR UPDATE'
  }
};

async function getTarget({ orgId, entityType, entityId, forUpdate = false, client }) {
  const target = TARGETS[entityType];
  if (!target) throw new AppError(400, 'Write-offs apply to an invoice or a bill');
  if (forUpdate) await client.query(target.lock, [orgId, entityId]);
  const { rows } = await client.query(target.sql, [orgId, entityId]);
  if (!rows.length) throw new AppError(404, `${entityType === 'bill' ? 'Bill' : 'Invoice'} not found`);
  return rows[0];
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
  transitionStatus,
  setWorkflowDocument,
  recordPosting,
  getTarget
};
