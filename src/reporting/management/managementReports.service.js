const { pool } = require("../../db/pool");
const { AppError } = require("../../shared/errors/AppError");
const repo = require("./managementReports.repository");

async function assertDimensionLedgerAvailable() {
  // This checks for the existence of the dimension ledger table.
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='general_ledger_dimension_balances' LIMIT 1`
  );
  if (!rows.length) {
    throw new AppError(409, "Dimensional ledger not available. Apply Stage 1/Stage 3 migrations.");
  }
}

async function departmentalPnL({ organizationId, periodId, costCenterId = null, profitCenterId = null, projectId = null }) {
  await assertDimensionLedgerAvailable();

  const filters = [];
  const params = [organizationId, periodId];

  if (costCenterId) {
    params.push(costCenterId);
    filters.push(`dimension_json->>'costCenterId' = $${params.length}`);
  }
  if (profitCenterId) {
    params.push(profitCenterId);
    filters.push(`dimension_json->>'profitCenterId' = $${params.length}`);
  }
  if (projectId) {
    params.push(projectId);
    filters.push(`dimension_json->>'projectId' = $${params.length}`);
  }

  const extra = filters.length ? ` AND ${filters.join(" AND ")}` : "";

  const { rows } = await pool.query(
    `
    SELECT
      account_id,
      SUM(debit_total) AS debit_total,
      SUM(credit_total) AS credit_total,
      SUM(credit_total - debit_total) AS net_total
    FROM general_ledger_dimension_balances
    WHERE organization_id=$1 AND period_id=$2
      ${extra}
    GROUP BY account_id
    ORDER BY account_id
    `,
    params
  );

  return rows;
}

async function costCenterSummary({ organizationId, periodId }) {
  await assertDimensionLedgerAvailable();
  const { rows } = await pool.query(
    `
    SELECT
      dimension_json->>'costCenterId' AS cost_center_id,
      SUM(debit_total) AS debit_total,
      SUM(credit_total) AS credit_total,
      SUM(credit_total - debit_total) AS net_total
    FROM general_ledger_dimension_balances
    WHERE organization_id=$1 AND period_id=$2
      AND COALESCE(dimension_json->>'costCenterId','') <> ''
    GROUP BY dimension_json->>'costCenterId'
    ORDER BY net_total DESC
    `,
    [organizationId, periodId]
  );
  return rows;
}

/** Adds the code and name of the record each row is about. */
async function withNames({ organizationId, rows, table, key }) {
  const records = await repo.namesById({ organizationId, table, ids: rows.map((row) => row[key]) });
  const byId = new Map(records.map((record) => [record.id, record]));
  return rows.map((row) => ({ ...row, code: byId.get(row[key])?.code ?? null, name: byId.get(row[key])?.name ?? null }));
}

const TEMPLATES = {
  "departmental-pnl": async ({ organizationId, periodId, costCenterId, profitCenterId, projectId }) => withNames({
    organizationId,
    rows: await departmentalPnL({ organizationId, periodId, costCenterId, profitCenterId, projectId }),
    table: "chart_of_accounts",
    key: "account_id",
  }),
  "cost-center-summary": async ({ organizationId, periodId }) => withNames({
    organizationId,
    rows: await costCenterSummary({ organizationId, periodId }),
    table: "cost_centers",
    key: "cost_center_id",
  }),
};

/** Runs the report a saved report points to and returns what is kept with the run. */
async function runTemplate({ organizationId, templateKey, parameters }) {
  if (!Object.hasOwn(TEMPLATES, templateKey ?? "")) {
    throw new AppError(400, "This saved report points to a report that is not available. Create it again.", { templateKey }, "unknown_report_template");
  }
  const { periodId, costCenterId, profitCenterId, projectId } = parameters || {};
  const period = await repo.findPeriod({ organizationId, periodId });
  if (!period) {
    throw new AppError(400, "Please select an accounting period and try again.", { field: "periodId" }, "missing_period_id");
  }
  const used = {
    periodId: period.id,
    costCenterId: costCenterId || null,
    profitCenterId: profitCenterId || null,
    projectId: projectId || null,
  };
  const rows = await TEMPLATES[templateKey]({ organizationId, ...used });
  return { kind: "management", templateKey, parameters: used, period, rows };
}

module.exports = {
  runTemplate,
  departmentalPnL,
  costCenterSummary,
};
