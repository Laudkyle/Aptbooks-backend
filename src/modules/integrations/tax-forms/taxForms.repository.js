const { pool } = require("../../../db/pool");

async function listRuns({ orgId }) {
  const { rows } = await pool.query(
    `SELECT r.*, (SELECT COUNT(*)::int FROM tax_forms f WHERE f.organization_id=r.organization_id AND f.run_id=r.id) AS form_count
       FROM tax_form_runs r
      WHERE r.organization_id=$1
      ORDER BY r.tax_year DESC, r.form_type`,
    [orgId]
  );
  return rows;
}

module.exports = { listRuns };
