const { pool } = require('../../../db/pool');

/** The journal saved for an idempotency key, read outside any open transaction. */
async function findByIdempotencyKey({ orgId, idempotencyKey }) {
  const { rows } = await pool.query(
    `SELECT id, status FROM journal_entries WHERE organization_id=$1 AND idempotency_key=$2`, [orgId, idempotencyKey]);
  return rows[0] || null;
}

module.exports = { findByIdempotencyKey };
