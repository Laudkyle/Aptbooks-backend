const express = require("express");
const { requirePermission } = require("../../middleware/permission.middleware");
const { createModuleBodyContract } = require("../../shared/http/requestValidation");
const svc = require("./ar.service");
const statementEmail = require("./customerStatementEmail.service");

const router = express.Router();
const { resolveOrgId } = require("../_util");

router.use(createModuleBodyContract(["customerId", "from", "to"]));
router.use(requirePermission("reporting.ar.read"));

router.get("/aged-receivables", async (req, res, next) => {
  try {
    const orgId = resolveOrgId(req);
    const { asOfDate, bucketSetId } = req.query;
    
    // Handle bucketSetId properly - don't convert to number, just pass undefined if it's "undefined" or empty
    const validBucketSetId = bucketSetId && bucketSetId !== 'undefined' && bucketSetId.trim() !== '' 
      ? bucketSetId 
      : undefined;
    
    const data = await svc.agedReceivables({ 
      orgId, 
      asOfDate, 
      bucketSetId: validBucketSetId
    });
    res.json({ data });
  } catch (err) {
    next(err);
  }
});

// Drill-down / open items - Fixed UUID handling
router.get("/open-items", async (req, res, next) => {
  try {
    const orgId = resolveOrgId(req);
    const { customerId } = req.query;
    
    // Use UUID type instead of bigint
    const { rows } = await require("../../db/pool").pool.query(
      `SELECT * FROM reporting_ar_open_items 
       WHERE organization_id=$1 
         AND outstanding > 0 
         AND ($2::uuid IS NULL OR customer_id=$2::uuid) 
       ORDER BY due_date NULLS LAST, invoice_id`,
      [orgId, customerId || null]
    );
    res.json({ data: rows });
  } catch (err) {
    next(err);
  }
});

router.get("/customer-statement", async (req, res, next) => {
  try {
    const orgId = resolveOrgId(req);
    const { customerId, from, to } = req.query;
    const data = await svc.customerStatement({ 
      orgId, 
      customerId, 
      fromDate: from, 
      toDate: to 
    });
    res.json({ data });
  } catch (err) {
    next(err);
  }
});

router.post("/customer-statement/email", async (req, res, next) => {
  try {
    const { customerId, from, to } = req.body || {};
    const data = await statementEmail.emailCustomerStatement({ orgId: resolveOrgId(req), customerId, fromDate: from, toDate: to });
    res.json({ data });
  } catch (err) {
    next(err);
  }
});

module.exports = router;