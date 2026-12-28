const express = require("express");

const { authRequired } = require("../../../middleware/auth.middleware");
const { requirePermission, requireLookupPermission } = require("../../../middleware/permission.middleware");
const workspaceRoutes = require("./tax-workspace.routes");
const setupRoutes = require("./tax-setup.routes");
const complianceRoutes = require("./tax-compliance.routes");
const returnsRoutes = require("./tax-returns.routes");
const withholdingRoutes = require("./tax-withholding.routes");

const router = express.Router();
router.use(authRequired);

// The workspace summary is readable by either the general tax reader or the
// dedicated Ghana-readiness role. Remaining tax APIs retain tax.read.
router.use(workspaceRoutes);

// Document forms choose from these lists, so they are open to the people who
// fill in those forms; everything else needs tax.read.
const LOOKUP_PATHS = new Set(["/codes", "/jurisdictions", "/catalog-profiles"]);
const taxRead = requirePermission("tax.read");
const taxLookup = requireLookupPermission("tax.read");
function taxGuard(req, res, next) {
  const isLookup = req.method === "GET" && LOOKUP_PATHS.has(req.path);
  return (isLookup ? taxLookup : taxRead)(req, res, next);
}
taxGuard.permissionCodes = taxRead.permissionCodes; // read when the API description is generated
router.use(taxGuard);
router.use(setupRoutes);
router.use(complianceRoutes);
router.use(returnsRoutes);
router.use(withholdingRoutes);

module.exports = router;
