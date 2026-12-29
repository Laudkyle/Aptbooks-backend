const { pool } = require("../../../../db/pool");
const { listQuery } = require('../../../../shared/db/listPage');

async function nextReceiptNo(client, orgId) {
  await client.query(
    `INSERT INTO customer_receipt_sequences(organization_id, next_no)
     VALUES ($1, 1) ON CONFLICT (organization_id) DO NOTHING`,
    [orgId]
  );

  const { rows } = await client.query(
    `UPDATE customer_receipt_sequences
     SET next_no = next_no + 1, updated_at=NOW()
     WHERE organization_id=$1
     RETURNING next_no`,
    [orgId]
  );

  const no = BigInt(rows[0].next_no) - 1n;
  return `RCPT-${String(no).padStart(6, "0")}`;
}

async function insertCustomerReceipt(client, {
  orgId,
  customerId,
  receiptNo,
  receiptDate,
  paymentMethodId,
  cashAccountId,
  amountTotal,
  currencyCode,
  memo
}) {
  const { rows } = await client.query(
    `
    INSERT INTO customer_receipts(
      organization_id, customer_id, receipt_no, receipt_date,
      payment_method_id, cash_account_id,
      amount_total, currency_code, fx_rate, status, memo,
      unapplied_amount, discount_total, settlement_total
    )
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,'draft',$9,0,0,0)
    RETURNING *
    `,
    [orgId, customerId, receiptNo, receiptDate, paymentMethodId || null, cashAccountId, amountTotal, currencyCode, memo || null]
  );
  return rows[0];
}

async function upsertAllocation(client, { customerReceiptId, invoiceId, amountApplied, discountTaken }) {
  await client.query(
    `
    INSERT INTO customer_receipt_allocations(customer_receipt_id, invoice_id, amount_applied, discount_taken)
    VALUES ($1,$2,$3,$4)
    ON CONFLICT (customer_receipt_id, invoice_id)
    DO UPDATE SET amount_applied=EXCLUDED.amount_applied, discount_taken=EXCLUDED.discount_taken
    `,
    [customerReceiptId, invoiceId, amountApplied, discountTaken || "0.00"]
  );
}

async function deleteAllocations(client, customerReceiptId) {
  await client.query(
    `DELETE FROM customer_receipt_allocations WHERE customer_receipt_id=$1`,
    [customerReceiptId]
  );
}

async function recordAllocationEvent(client, { orgId, customerReceiptId, actorUserId, action, before, after }) {
  await client.query(
    `
    INSERT INTO customer_receipt_allocation_events(
      organization_id, customer_receipt_id, actor_user_id, action, before, after
    )
    VALUES ($1,$2,$3,$4,$5,$6)
    `,
    [orgId, customerReceiptId, actorUserId || null, action, before || null, after || null]
  );
}
async function getCustomerReceiptById(orgId, receiptId, currentUserId) {
  const { rows } = await pool.query(
    `SELECT 
      cr.*,
      bp.name AS customer_name,
      bp.email AS customer_email,
      bp.phone AS customer_phone,
      addr.label AS customer_address_label,
      addr.line1 AS customer_address_line1,
      addr.line2 AS customer_address_line2,
      addr.city AS customer_address_city,
      addr.region AS customer_address_region,
      addr.postal_code AS customer_address_postal_code,
      addr.country AS customer_address_country,
      pm.name AS payment_method_name,
      coa.name AS cash_account_name,
      coa.code AS cash_account_code,
      LOWER(d.workflow_state_code) AS workflow_status,
      CASE
        WHEN d.id IS NOT NULL
         AND LOWER(d.workflow_state_code) = 'submitted'
         AND (
           EXISTS (
             SELECT 1 FROM user_roles ur_admin
             JOIN roles r_admin ON r_admin.id = ur_admin.role_id
             WHERE ur_admin.user_id = $3::uuid
               AND r_admin.organization_id = cr.organization_id
               AND LOWER(r_admin.name) IN ('admin','administrator','super admin','owner')
           )
           OR d.created_by_user_id IS NULL
           OR d.created_by_user_id IS DISTINCT FROM $3::uuid
           OR COALESCE(dws.allow_self_approval, FALSE)
           OR COALESCE(dws.creator_can_approve, FALSE)
         )
         AND EXISTS (
           SELECT 1
           FROM user_roles ur
           JOIN roles r ON r.id = ur.role_id
           JOIN role_permissions rp ON rp.role_id = r.id
           JOIN permissions p ON p.id = rp.permission_id
           WHERE ur.user_id = $3::uuid
             AND r.organization_id = cr.organization_id
             AND p.code = 'approvals.act'
         )
         AND EXISTS (
           SELECT 1
           FROM document_approvals da
           WHERE da.document_id = d.id
             AND da.status = 'PENDING'
             AND (
               EXISTS (
                 SELECT 1
                 FROM approval_level_users alu_me
                 WHERE alu_me.approval_level_id = da.approval_level_id
                   AND alu_me.user_id = $3::uuid
               )
               OR EXISTS (
                 SELECT 1 FROM user_roles ur_admin2
                 JOIN roles r_admin2 ON r_admin2.id = ur_admin2.role_id
                 WHERE ur_admin2.user_id = $3::uuid
                   AND r_admin2.organization_id = cr.organization_id
                   AND LOWER(r_admin2.name) IN ('admin','administrator','super admin','owner')
               )
             )
         )
        THEN TRUE
        ELSE FALSE
      END AS can_approve,
      CASE
        WHEN EXISTS (
          SELECT 1 FROM user_roles ur_admin_post
          JOIN roles r_admin_post ON r_admin_post.id = ur_admin_post.role_id
          WHERE ur_admin_post.user_id = $3::uuid
            AND r_admin_post.organization_id = cr.organization_id
            AND LOWER(r_admin_post.name) IN ('admin','administrator','super admin','owner')
        ) THEN TRUE
        WHEN d.created_by_user_id = $3
        THEN COALESCE(dws.creator_can_post, FALSE)
        ELSE FALSE
      END AS can_post
     FROM customer_receipts cr
     LEFT JOIN business_partners bp 
       ON cr.customer_id = bp.id
     LEFT JOIN business_partner_addresses addr 
       ON bp.id = addr.partner_id 
      AND addr.is_primary = TRUE
     LEFT JOIN payment_methods pm 
       ON cr.payment_method_id = pm.id
     LEFT JOIN chart_of_accounts coa 
       ON cr.cash_account_id = coa.id
     LEFT JOIN documents d
       ON d.id = cr.workflow_document_id
      AND d.organization_id = cr.organization_id
     LEFT JOIN LATERAL (
       SELECT
         s.creator_can_approve,
         s.creator_can_post,
         s.allow_self_approval
       FROM document_workflow_statics s
       WHERE s.organization_id = cr.organization_id
         AND (
           (d.document_type_id IS NOT NULL AND s.document_type_id = d.document_type_id)
           OR s.document_type_id IS NULL
         )
       ORDER BY
         CASE
           WHEN s.document_type_id = d.document_type_id THEN 0
           ELSE 1
         END
       LIMIT 1
     ) dws ON TRUE
     WHERE cr.organization_id = $1 
       AND cr.id = $2`,
    [orgId, receiptId, currentUserId]
  );

  return rows[0] || null;
}
async function getAllocations(customerReceiptId) {
  const { rows } = await pool.query(
    `SELECT * FROM customer_receipt_allocations WHERE customer_receipt_id=$1 ORDER BY created_at ASC`,
    [customerReceiptId]
  );
  return rows;
}

async function listCustomerReceipts({ orgId, query }) {
  const params = [orgId];
  const where = ["cr.organization_id=$1"];
  let i = 2;

  if (query?.status) { 
    where.push(`cr.status=$${i++}`); 
    params.push(query.status); 
  }
  if (query?.customerId) { 
    where.push(`cr.customer_id=$${i++}`); 
    params.push(query.customerId); 
  }

  const { rows } = await listQuery(pool,
    `SELECT 
      cr.*,
      bp.name as customer_name,
      addr.line1 as customer_address_line1,
      addr.city as customer_address_city,
      addr.country as customer_address_country
     FROM customer_receipts cr
     LEFT JOIN business_partners bp ON cr.customer_id = bp.id
     LEFT JOIN business_partner_addresses addr ON bp.id = addr.partner_id AND addr.is_primary = TRUE
     WHERE ${where.join(" AND ")}
     ORDER BY cr.receipt_date DESC, cr.created_at DESC`, params, { key: 'cr.id', search: ['cr.receipt_no', 'bp.name', 'cr.memo'], status: 'cr.status' });
  return rows;
}
module.exports = {
  nextReceiptNo,
  insertCustomerReceipt,
  upsertAllocation,
  deleteAllocations,
  recordAllocationEvent,
  getCustomerReceiptById,
  getAllocations,
  listCustomerReceipts
};
