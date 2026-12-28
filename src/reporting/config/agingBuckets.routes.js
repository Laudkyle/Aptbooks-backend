const { createModuleBodyContract } = require("../../shared/http/requestValidation");
const express = require('express');
const { requirePermission, requireAnyPermission } = require('../../middleware/permission.middleware');
const svc = require('./agingBuckets.service');

const router = express.Router();
router.use(createModuleBodyContract(['buckets', 'end_days', 'is_default', 'label', 'name', 'sort_order', 'start_days']));
const { resolveOrgId } = require("../_util");
// The aging reports read the bucket sets; only configuration managers change them.
router.get('/bucket-sets', requireAnyPermission(['reporting.config.manage', 'reporting.ar.read', 'reporting.ap.read']), async (req,res,next)=>{
  try{
    const orgId = resolveOrgId(req);
    res.json({ data: await svc.listBucketSets({ orgId }) });
  }catch(e){ next(e); }
});

router.use(requirePermission('reporting.config.manage'));

router.post('/bucket-sets', async (req,res,next)=>{
  try{
    const orgId = resolveOrgId(req);
    res.status(201).json({ data: await svc.createBucketSet({ orgId, payload: req.body }) });
  }catch(e){ next(e); }
});

router.patch('/bucket-sets/:id', async (req,res,next)=>{
  try{
    const orgId = resolveOrgId(req);
    res.json({ data: await svc.updateBucketSet({ orgId, id: req.params.id, payload: req.body }) });
  }catch(e){ next(e); }
});

router.delete('/bucket-sets/:id', async (req,res,next)=>{
  try{
    const orgId = resolveOrgId(req);
    res.json({ data: await svc.deleteBucketSet({ orgId, id: req.params.id }) });
  }catch(e){ next(e); }
});

router.get('/bucket-sets/:id/buckets', async (req,res,next)=>{
  try{
    const orgId = resolveOrgId(req);
    res.json({ data: await svc.listBuckets({ orgId, bucketSetId: req.params.id }) });
  }catch(e){ next(e); }
});

router.put('/bucket-sets/:id/buckets', async (req,res,next)=>{
  try{
    const orgId = resolveOrgId(req);
    res.json({ data: await svc.replaceBuckets({ orgId, bucketSetId: req.params.id, buckets: req.body.buckets || [] }) });
  }catch(e){ next(e); }
});

module.exports = router;
