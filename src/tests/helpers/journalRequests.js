const context = require('./accountingTestContext');
const { env } = require('../../config/env');

const { request, app, auth, suffix } = context;

/** Sends a change the way the app does: signed in, with an Idempotency-Key of its own. */
function send(ctx, method, path, body = {}, key = `test-${suffix()}`) {
  return auth(request(app)[method](path), ctx).set('Idempotency-Key', key).send(body);
}

function createBalancedJournal(ctx, { amount = '100.00', memo = 'Test journal' } = {}) {
  return send(ctx, 'post', '/core/accounting/journals', {
    periodId: ctx.periodId,
    entryDate: ctx.entryDate,
    memo,
    typeCode: 'GENERAL',
    lines: [
      { accountId: ctx.cashAccountId, description: 'Cash', debit: amount },
      { accountId: ctx.revenueAccountId, description: 'Revenue', credit: amount },
    ],
  });
}

/** Takes a draft journal through submit and approval, so that it may be posted. */
async function approveJournal(ctx, journalId) {
  for (const step of ['submit', 'approve']) {
    const reply = await send(ctx, 'post', `/core/accounting/journals/${journalId}/${step}`);
    if (reply.status !== 200) throw new Error(`Journal ${step} failed (${reply.status}): ${JSON.stringify(reply.body)}`);
  }
}

/**
 * Posts an accounting entry that needs approval: the first try sends its journal for
 * approval, and once that is approved a second try posts it.
 */
async function postWithApproval(ctx, path, body) {
  const first = await send(ctx, 'post', path, body);
  if (first.status !== 409 || first.body.code !== 'journal_approval_pending') return first;
  const { rows } = await context.pool.query(
    `SELECT id FROM journal_entries WHERE organization_id=$1 AND status='submitted'`, [ctx.orgId]);
  for (const { id } of rows) {
    const reply = await send(ctx, 'post', `/core/accounting/journals/${id}/approve`);
    if (reply.status !== 200) throw new Error(`Journal approval failed (${reply.status}): ${JSON.stringify(reply.body)}`);
  }
  return send(ctx, 'post', path, body);
}

/** Calls /auth/refresh or /auth/logout with a refresh token, in the cookie or the body as configured. */
function withRefreshToken(path, token) {
  const call = request(app).post(path);
  return env.REFRESH_TOKEN_USE_COOKIE
    ? call.set('Cookie', `${env.REFRESH_TOKEN_COOKIE_NAME}=${encodeURIComponent(token)}`).send({})
    : call.send({ refreshToken: token });
}

/**
 * A company of its own, with only the given periods open, so that a test does not
 * depend on the seeded company or on what other tests left in it.
 */
async function bootstrapWithPeriods(periods) {
  const ctx = await context.bootstrapTenant();
  await context.pool.query('DELETE FROM accounting_periods WHERE organization_id=$1', [ctx.orgId]);
  ctx.periodIds = [];
  for (const [code, startDate, endDate] of periods) {
    const reply = await send(ctx, 'post', '/core/accounting/periods', { code, startDate, endDate });
    if (reply.status !== 201) throw new Error(`Period ${code} failed (${reply.status}): ${JSON.stringify(reply.body)}`);
    ctx.periodIds.push(reply.body.id);
  }
  [ctx.periodId] = ctx.periodIds;
  return ctx;
}

module.exports = { ...context, send, bootstrapWithPeriods, createBalancedJournal, approveJournal, postWithApproval, withRefreshToken };
