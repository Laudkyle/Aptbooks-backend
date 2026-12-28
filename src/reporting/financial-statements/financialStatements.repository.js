const { pool } = require("../../db/pool");
const logger = require("../../config/logger");

async function insertFinancialStatement({ orgId, periodId, statementType, templateId, asOfDate, comparePeriodId, mode, parameters, generatedByUserId, payload }) {
  const { rows } =  await pool.query(
  `
  INSERT INTO financial_statements(
    organization_id,
    period_id,
    template_id,
    statement_type,
    as_of_date,
    compare_period_id,
    mode,
    parameters_json,
    generated_by_user_id,
    generated_by,
    payload_json
  )
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$9,$10::jsonb)
  RETURNING id, organization_id, period_id, template_id, statement_type, as_of_date,
            compare_period_id, mode, generated_by_user_id, generated_by, generated_at, payload_json
  `,
  [
    orgId,
    periodId || null,
    templateId || null,
    statementType,
    asOfDate || null,
    comparePeriodId || null,
    mode || "period",
    JSON.stringify(parameters || {}),  // Convert to JSON string
    generatedByUserId || null,
    JSON.stringify(payload || {})      // Convert to JSON string
  ]
);
  return rows[0];
}

async function listFinancialStatements({ orgId, periodId, statementType, limit = 50 }) {
  const params = [orgId];
  let where = `WHERE organization_id=$1`;
  if (periodId) {
    params.push(periodId);
    where += ` AND period_id=$${params.length}`;
  }
  if (statementType) {
    params.push(statementType);
    where += ` AND statement_type=$${params.length}`;
  }
  params.push(Math.min(Number(limit || 50) || 50, 200));

  const { rows } = await pool.query(
    `
    SELECT id, period_id, statement_type, template_id, as_of_date, compare_period_id, mode,
           COALESCE(generated_by_user_id, generated_by) AS generated_by,
           generated_at, payload_json
    FROM financial_statements
    ${where}
    ORDER BY generated_at DESC
    LIMIT $${params.length}
    `,
    params
  );
  return rows;
}

async function getDefaultTemplate({ orgId, statementType, db = pool }) {
  const { rows } = await db.query(
    `
    SELECT *
    FROM statement_templates
    WHERE organization_id=$1 AND statement_type=$2 AND is_default=true AND status='active'
    ORDER BY updated_at DESC
    LIMIT 1
    `,
    [orgId, statementType]
  );
  return rows[0] || null;
}

async function createTemplate({ orgId, statementType, name, description, db = pool }) {
  const { rows } = await db.query(
    `
    INSERT INTO statement_templates(organization_id, name, statement_type, description, is_default, status)
    VALUES ($1,$2,$3,$4,true,'active')
    RETURNING id, organization_id, name, statement_type, description, is_default, status, created_at, updated_at
    `,
    [orgId, name, statementType, description || null]
  );
  return rows[0];
}
async function bulkInsertLines({ orgId, templateId, lines, db = pool }) {
  if (!lines.length) return [];
  
  logger.debug({ orgId, templateId, lineCount: lines.length }, "Bulk inserting statement lines");

  const values = [];
  const params = [];
  let i = 1;
  
  for (const ln of lines) {
    params.push(
      orgId,
      templateId,
      ln.line_no,
      ln.label,
      ln.line_type,
      ln.expression || null,
      ln.sort_order || 0,
      ln.parent_line_id || null,
      ln.is_visible ?? true,
      ln.dr_cr_normal || null,
      ln.section_code || null
    );
    
    values.push(`($${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++},$${i++})`);
  }
  
  const query = `
    INSERT INTO statement_lines(
      organization_id, 
      template_id, 
      line_no, 
      label, 
      line_type, 
      expression, 
      sort_order,
      parent_line_id, 
      is_visible, 
      dr_cr_normal, 
      section_code
    )
    VALUES ${values.join(",")}
    RETURNING id, line_no, template_id, label, line_type
  `;
  
  try {
    const { rows } = await db.query(query, params);
    logger.debug({ orgId, templateId, insertedCount: rows.length }, "Statement lines inserted");
    return rows;
  } catch (error) {
    logger.error({ err: error?.message, orgId, templateId, lineCount: lines.length }, "Failed to bulk insert statement lines");
    throw error;
  }
}

async function bulkInsertLineAccounts({ mappings, db = pool }) {
  if (!mappings.length) return [];

  const values = [];
  const params = [];
  let i = 1;

  for (const m of mappings) {
    if (!m.line_id || !m.account_id) continue;

    params.push(
      m.line_id,
      m.account_id,
      m.weight ?? 1,
      m.sign_override || null
    );
    values.push(`($${i++},$${i++},$${i++},$${i++})`);
  }

  if (values.length === 0) return [];

  const query = `
    INSERT INTO statement_line_accounts(line_id, account_id, weight, sign_override)
    VALUES ${values.join(",")}
    ON CONFLICT (line_id, account_id) DO UPDATE
      SET weight = EXCLUDED.weight,
          sign_override = EXCLUDED.sign_override
    RETURNING line_id, account_id
  `;

  const { rows } = await db.query(query, params);
  return rows;
}
async function getTemplateGraph({ orgId, templateId }) {
  // Explicitly select columns - don't use SELECT *
  const { rows: lines } = await pool.query(
    `
    SELECT 
      id,
      organization_id,
      template_id,
      line_no,
      label,
      line_type,
      expression,
      sort_order,
      parent_line_id,
      is_visible,
      dr_cr_normal,
      section_code,
      created_at,
      updated_at
    FROM statement_lines
    WHERE organization_id=$1 AND template_id=$2
    ORDER BY sort_order, line_no
    `,
    [orgId, templateId]
  );
  
  if (!lines.length) {
    logger.debug({ orgId, templateId }, "No statement lines found for template");
    return { lines: [], mappings: [] };
  }
  
  const lineIds = lines.map((l) => l.id);
  logger.debug({ orgId, templateId, lineCount: lines.length }, "Loading statement line mappings");
  
  const { rows: maps } = await pool.query(
    `
    SELECT 
      sla.line_id, 
      sla.account_id, 
      sla.weight, 
      sla.sign_override,
      coa.code AS account_code, 
      coa.name AS account_name,
      at.normal_balance
    FROM statement_line_accounts sla
    JOIN chart_of_accounts coa ON coa.id = sla.account_id
    JOIN account_types at ON at.id = coa.account_type_id
    WHERE coa.organization_id=$1 AND sla.line_id = ANY($2::uuid[])
    `,
    [orgId, lineIds]
  );
  
  logger.debug({ orgId, templateId, mappingCount: maps.length }, "Loaded statement line mappings");
  
  return { lines, mappings: maps };
}

// Accounts in use, plus closed ones that still hold posted amounts: leaving
// those out would make the statement disagree with the ledger.
async function listStatementAccounts({ orgId, db = pool }) {
  const { rows } = await db.query(
    `
    SELECT
      coa.id,
      coa.code,
      coa.name,
      coa.parent_account_id,
      coa.is_postable,
      at.code AS account_type,
      at.normal_balance,
      ac.name AS category_name
    FROM chart_of_accounts coa
    JOIN account_types at ON at.id = coa.account_type_id
    LEFT JOIN account_categories ac ON ac.id = coa.category_id
    WHERE coa.organization_id=$1
      AND (
        (coa.status='active' AND coa.archived_at IS NULL)
        OR EXISTS (
          SELECT 1 FROM accounting_posted_ledger_totals src
          WHERE src.organization_id = coa.organization_id AND src.account_id = coa.id
        )
      )
    ORDER BY coa.code
    `,
    [orgId]
  );
  return rows;
}

module.exports = {
  listStatementAccounts,
  insertFinancialStatement,
  listFinancialStatements,
  getDefaultTemplate,
  createTemplate,
  bulkInsertLines,
  bulkInsertLineAccounts,
  getTemplateGraph
};
