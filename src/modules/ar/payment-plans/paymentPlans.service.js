const { pool } = require('../../../db/pool');
const { withTransaction } = require('../../../db/tx');
const { AppError } = require('../../../shared/errors/AppError');
const repo = require('./paymentPlans.repository');

// Dates are worked out in UTC so the server's time zone cannot move them.
function addDays(d, days) {
  const dt = new Date(d);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0,10);
}
// A plan that starts on the 31st falls on the last day of shorter months.
function addMonths(d, months) {
  const dt = new Date(d);
  const day = dt.getUTCDate();
  dt.setUTCDate(1);
  dt.setUTCMonth(dt.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  dt.setUTCDate(Math.min(day, lastDay));
  return dt.toISOString().slice(0,10);
}

const DUE_DATE = {
  weekly: (start, index) => addDays(start, 7 * index),
  biweekly: (start, index) => addDays(start, 14 * index),
  monthly: (start, index) => addMonths(start, index),
  quarterly: (start, index) => addMonths(start, 3 * index)
};

function buildSchedule({ start_date, frequency, installment_count, total_amount }) {
  const dueDate = Object.hasOwn(DUE_DATE, frequency) ? DUE_DATE[frequency] : null;
  if (!dueDate) throw new AppError(400, `frequency must be one of: ${Object.keys(DUE_DATE).join(', ')}`);
  if (Number.isNaN(new Date(start_date ?? '').getTime())) throw new AppError(400, 'start_date must be a valid date');
  const n = Number(installment_count);
  const total = Number(total_amount);
  if (!n || n < 1) throw new AppError(400, 'installment_count must be >=1');
  const base = Math.floor((total / n) * 100) / 100;
  const schedule = [];
  let allocated = 0;
  for (let i = 0; i < n; i++) {
    let amount = base;
    if (i === n - 1) amount = Number((total - allocated).toFixed(2));
    allocated = Number((allocated + amount).toFixed(2));
    schedule.push({ due_date: dueDate(start_date, i), amount });
  }
  return schedule;
}

async function listPlans({ orgId, status }) {
  const client = await pool.connect();
  try { return await repo.listPlans({ orgId, status, client }); } finally { client.release(); }
}
async function getPlan({ orgId, id }) {
  const client = await pool.connect();
  try { return await repo.getPlan({ orgId, id, client }); } finally { client.release(); }
}

async function createPlan({ orgId, actorUserId, payload }) {
  const schedule = buildSchedule(payload);
  return withTransaction(async (client) => repo.createPlan({ orgId, actorUserId, payload, installments: schedule, client }));
}

async function cancelPlan({ orgId, id, actorUserId }) {
  return withTransaction(async (client) => repo.cancelPlan({ orgId, id, actorUserId, client }));
}

async function markInstallmentPaid({ orgId, planId, installmentId, settlement_ref }) {
  return withTransaction(async (client) => {
    await repo.markInstallmentPaid({ orgId, planId, installmentId, settlement_ref, client });
    await repo.completePlanWhenSettled({ orgId, planId, client });
    return repo.getPlan({ orgId, id: planId, client });
  });
}

module.exports = {
  buildSchedule,
  listPlans,
  getPlan,
  createPlan,
  cancelPlan,
  markInstallmentPaid
};
