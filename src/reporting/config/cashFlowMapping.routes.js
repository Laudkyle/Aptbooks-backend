const express = require("express");
const { z } = require("zod");
const { requirePermission, requireAnyPermission } = require("../../middleware/permission.middleware");
const { validate } = require("../../shared/validators/validate");
const { resolveOrgId } = require("../_util");
const svc = require("./cashFlowMapping.service");

const router = express.Router();

const sectionSchema = z.enum(["operating", "investing", "financing"]);
const accountSchema = z.object({
  category: z.object({ section: sectionSchema, code: z.string().min(1) }).nullable().optional(),
  isCash: z.boolean().optional()
}).strict();
const categorySchema = z.object({ section: sectionSchema, name: z.string().trim().min(1).max(120) }).strict();
const idSchema = z.string().uuid();

router.get("/", requireAnyPermission(["reporting.config.manage", "accounting.balances.read"]), async (req, res, next) => {
  try {
    res.json({ data: await svc.getMapping({ orgId: resolveOrgId(req) }) });
  } catch (e) { next(e); }
});

router.use(requirePermission("reporting.config.manage"));

router.put("/accounts/:accountId", async (req, res, next) => {
  try {
    const orgId = resolveOrgId(req);
    const accountId = validate(idSchema, req.params.accountId);
    const body = validate(accountSchema, req.body || {});
    if (body.isCash !== undefined) await svc.setCashAccount({ orgId, accountId, isCash: body.isCash });
    if (body.category !== undefined) await svc.setAccountCategory({ orgId, accountId, category: body.category });
    res.json({ data: { ok: true } });
  } catch (e) { next(e); }
});

router.post("/categories", async (req, res, next) => {
  try {
    const body = validate(categorySchema, req.body || {});
    res.status(201).json({ data: await svc.createCategory({ orgId: resolveOrgId(req), ...body }) });
  } catch (e) { next(e); }
});

router.delete("/categories/:id", async (req, res, next) => {
  try {
    res.json({ data: await svc.deleteCategory({ orgId: resolveOrgId(req), id: validate(idSchema, req.params.id) }) });
  } catch (e) { next(e); }
});

module.exports = router;
