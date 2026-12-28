const { pool } = require("../../db/pool");

async function getMappingRows({ orgId }) {
  const [categories, accounts] = await Promise.all([
    pool.query(
      `SELECT id, section, code, name, sort_order
         FROM cash_flow_categories
        WHERE organization_id=$1 AND is_active=true AND code<>'UNCLASSIFIED'`,
      [orgId]
    ),
    pool.query(
      `SELECT a.id, a.code, a.name, t.code AS type,
              cat.section AS mapped_section, cat.code AS mapped_code,
              (cash.account_id IS NOT NULL) AS is_registered_cash,
              EXISTS (SELECT 1 FROM bank_accounts b WHERE b.organization_id=a.organization_id AND b.gl_account_id=a.id) AS is_bank_account
         FROM chart_of_accounts a
         JOIN account_types t ON t.id=a.account_type_id
         LEFT JOIN cash_flow_account_mappings m ON m.organization_id=a.organization_id AND m.account_id=a.id
         LEFT JOIN cash_flow_categories cat ON cat.id=m.category_id
         LEFT JOIN cash_flow_cash_accounts cash ON cash.organization_id=a.organization_id AND cash.account_id=a.id
        WHERE a.organization_id=$1 AND a.is_postable=true AND a.status='active'
        ORDER BY a.code`,
      [orgId]
    )
  ]);
  return { categories: categories.rows, accounts: accounts.rows };
}

/** Returns null when the section already has a category with this code. */
async function insertCategory({ orgId, section, code, name }) {
  const { rows } = await pool.query(
    `INSERT INTO cash_flow_categories (organization_id, section, code, name, sort_order)
     VALUES ($1,$2,$3,$4,100)
     ON CONFLICT (organization_id, section, code) DO NOTHING
     RETURNING id, section, code, name, sort_order`,
    [orgId, section, code, name]
  );
  return rows[0] || null;
}

module.exports = { getMappingRows, insertCategory };
