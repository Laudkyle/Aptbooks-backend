const { assertCanApprove, getRules, mayBypassCreatorRules } = require('./documentWorkflowRules.service');

/** For records with their own approve step: the preparer may not approve, unless the settings or an admin role allow it. */
async function assertIndependentApprover({ orgId, creatorUserId, actorUserId, noun, client = null }) {
  if (await mayBypassCreatorRules({ orgId, userId: actorUserId, client })) return;
  assertCanApprove({ rules: await getRules({ orgId, client }), creatorUserId, actorUserId, noun });
}

module.exports = { assertIndependentApprover };
