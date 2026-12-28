const { deprecatedAlias } = require("../../middleware/deprecatedAlias.middleware");
const router = require("express").Router();
const treasuryRouter = require("express").Router();

const accountsRoutes = require("./bank-accounts/bankAccounts.routes");
const statementsRoutes = require("./statements/statements.routes");
const reconciliationsRoutes = require("./reconciliations/reconciliations.routes");
const cashbookRoutes = require("./cashbook/cashbook.routes");
const matchingRoutes = require("./matching/matching.routes");
const overviewRoutes = require("./overview/overview.routes");

const paymentRunsRoutes = require("./treasury/payment-runs/paymentRuns.routes");
const bankTransfersRoutes = require("./treasury/bank-transfers/bankTransfers.routes");
const approvalBatchesRoutes = require("./treasury/approval-batches/approvalBatches.routes");
const chequesRoutes = require("./treasury/cheques/cheques.routes");
const cashForecastRoutes = require("./treasury/cash-forecast/cashForecast.routes");
const treasuryDashboardRoutes = require("./treasury/dashboard/dashboard.routes");
const treasuryControlsRoutes = require("./treasury/controls/treasuryControls.routes");

router.use("/workspace", overviewRoutes);
router.use("/accounts", accountsRoutes);
router.use("/statements", statementsRoutes);
router.use("/reconciliations", reconciliationsRoutes);
router.use("/cashbook", cashbookRoutes);
router.use("/matching", matchingRoutes);

// Treasury
treasuryRouter.use("/payment-runs", paymentRunsRoutes);
treasuryRouter.use("/bank-transfers", bankTransfersRoutes);
treasuryRouter.use("/approval-batches", approvalBatchesRoutes);
treasuryRouter.use("/cheques", chequesRoutes);
treasuryRouter.use("/cash-forecast", cashForecastRoutes);
treasuryRouter.use("/dashboard", treasuryDashboardRoutes);
treasuryRouter.use("/controls", treasuryControlsRoutes);
router.use("/treasury", treasuryRouter);

// Older addresses for the same routes, kept for existing clients
router.use("/payment-runs", deprecatedAlias("/modules/banking/treasury/payment-runs"), paymentRunsRoutes);
router.use("/bank-transfers", deprecatedAlias("/modules/banking/treasury/bank-transfers"), bankTransfersRoutes);
router.use("/approval-batches", deprecatedAlias("/modules/banking/treasury/approval-batches"), approvalBatchesRoutes);
router.use("/cheques", deprecatedAlias("/modules/banking/treasury/cheques"), chequesRoutes);
router.use("/cash-forecast", deprecatedAlias("/modules/banking/treasury/cash-forecast"), cashForecastRoutes);
router.use("/treasury-dashboard", deprecatedAlias("/modules/banking/treasury/dashboard"), treasuryDashboardRoutes);
router.use("/treasury-controls", deprecatedAlias("/modules/banking/treasury/controls"), treasuryControlsRoutes);

module.exports = router;
