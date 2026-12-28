const { AppError } = require("../../../shared/errors/AppError");
const partnerIF = require("../../../interfaces/partnerManagement.interface");
const { createOpsDocService } = require("../_shared/opsDocs.service");
const { assertRefundFitsSource } = require("../_shared/refundSources.service");

const PARTNER_TYPE = { customer_refund: "customer", vendor_refund: "vendor" };

async function assertRefundPartner({ client, orgId, refundType, partnerId }) {
  const partner = await partnerIF.getPartnerForOrg({ orgId, partnerId, client });
  const expected = PARTNER_TYPE[refundType];
  if (partner.type !== expected) throw new AppError(400, `A ${expected} refund needs a ${expected}`);
}

module.exports = createOpsDocService({
  moduleCode: "refund",
  entityType: "refund",
  prefix: "RFD",
  partnerRole: null,
  finalAction: "post",
  defaultMeta: payload => ({
    refundType: payload.refundType,
    refundSourceType: payload.refundSourceType || null,
    refundSourceId: payload.refundSourceId || null
  }),
  validateDraft: async ({ client, orgId, payload }) => {
    await assertRefundPartner({ client, orgId, ...payload });
    await assertRefundFitsSource({ client, orgId, ...payload, sourceType: payload.refundSourceType, sourceId: payload.refundSourceId });
  },
  // Checked again with the source locked: its balance may have been used since the draft was saved.
  validatePosting: ({ client, orgId, header }) => assertRefundFitsSource({
    client,
    orgId,
    sourceType: header.meta?.refundSourceType,
    sourceId: header.meta?.refundSourceId,
    refundType: header.meta?.refundType,
    partnerId: header.counterparty_partner_id,
    amountTotal: header.amount_total,
    currencyCode: header.currency_code,
    lock: true
  })
});
