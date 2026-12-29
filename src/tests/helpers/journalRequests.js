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

/** Calls /auth/refresh or /auth/logout with a refresh token, in the cookie or the body as configured. */
function withRefreshToken(path, token) {
  const call = request(app).post(path);
  return env.REFRESH_TOKEN_USE_COOKIE
    ? call.set('Cookie', `${env.REFRESH_TOKEN_COOKIE_NAME}=${encodeURIComponent(token)}`).send({})
    : call.send({ refreshToken: token });
}

module.exports = { ...context, send, createBalancedJournal, approveJournal, withRefreshToken };
