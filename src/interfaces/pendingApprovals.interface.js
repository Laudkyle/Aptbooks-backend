const approvals = require("../workflow/approvals/approvals.repository");

/** Everything the person would see in the Approvals Inbox, as a number. */
async function countPendingApprovals({ orgId, userId }) {
  return approvals.countInbox({ orgId, userId });
}

module.exports = { countPendingApprovals };
