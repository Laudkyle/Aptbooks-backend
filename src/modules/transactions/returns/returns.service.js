
const { createOpsDocService } = require("../_shared/opsDocs.service");

module.exports = createOpsDocService({
  moduleCode: "return",
  entityType: "return",
  prefix: "RTN",
  partnerRole: null,
  partnerRoleFor: payload => (payload.returnType === "sales_return" ? "customer" : "vendor"),
  finalAction: "post",
  defaultMeta: payload => ({ returnType: payload.returnType })
});
