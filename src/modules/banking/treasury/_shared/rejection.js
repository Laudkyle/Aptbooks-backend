const { AppError } = require('../../../../shared/errors/AppError');

/** A rejection always carries a reason, so the person who submitted knows what to change. */
function requireReason(reason) {
  const text = String(reason || '').trim();
  if (!text) throw new AppError(400, 'reason is required');
  return text.slice(0, 1000);
}

/** Shared part of rejecting one submitted treasury instruction. */
function assertCanReject(row, { label, batchMessage }) {
  if (!row) throw new AppError(404, `${label} not found`);
  if (row.status !== 'submitted') throw new AppError(409, `Only a submitted ${label.toLowerCase()} can be rejected`);
  if (row.approval_batch_id) throw new AppError(409, batchMessage);
}

module.exports = { requireReason, assertCanReject };
