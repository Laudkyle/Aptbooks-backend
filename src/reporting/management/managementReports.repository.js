const { pool } = require("../../db/pool");

/** The period asked for, or the one that covers today, or else the latest one to have started. */
async function findPeriod({ organizationId, periodId }) {
  const { rows } = await pool.query(
    `
    SELECT id, code, start_date::text AS start_date, end_date::text AS end_date
    FROM accounting_periods
    WHERE organization_id=$1
      AND CASE WHEN $2::text IS NULL THEN start_date <= CURRENT_DATE ELSE id::text=$2 END
    ORDER BY start_date DESC
    LIMIT 1
    `,
    [organizationId, periodId || null]
  );
  return rows[0] || null;
}

const NAMED_TABLES = new Set(["chart_of_accounts", "cost_centers"]);

async function namesById({ organizationId, table, ids }) {
  if (!NAMED_TABLES.has(table)) throw new Error(`Unsupported table: ${table}`);
  if (!ids.length) return [];
  const { rows } = await pool.query(
    `SELECT id::text AS id, code, name FROM ${table} WHERE organization_id=$1 AND id::text = ANY($2::text[])`,
    [organizationId, ids]
  );
  return rows;
}

module.exports = { findPeriod, namesById };
