const { pool } = require("../../db/pool");
const { queryOne } = require("./repositoryStandard");

async function getBaseCurrencyCode({ orgId, client = pool }) {
  const row = await queryOne(client, `SELECT base_currency_code FROM organizations WHERE id=$1`, [orgId]);
  return row?.base_currency_code || "GHS";
}

module.exports = { getBaseCurrencyCode };
