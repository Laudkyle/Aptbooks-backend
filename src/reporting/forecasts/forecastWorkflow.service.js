const { AppError } = require("../../shared/errors/AppError");
const repo = require("./forecasts.repository");
const { writeAudit } = require("../../core/foundation/audit-logs/audit.service");
const { assertUuid } = require("../_util");
const { withTransaction } = require("../../db/tx");
const documentableSvc = require("../../workflow/documents/documentable.service");

async function getForecastVersionSnapshot({ orgId, forecastId, versionId }) {
  const version = await repo.getVersionById({ orgId, id: versionId, forecastId });
  if (!version) throw new AppError(404, "Forecast version not found");
  const forecast = await repo.getForecast({ orgId, id: forecastId });
  const lines = await repo.listLines({ orgId, forecastId, forecastVersionId: versionId });
  return { version: { ...version, forecast_name: forecast?.name || null }, forecast, lines };
}

async function auditVersionWorkflow({ orgId, versionId, actorUserId, req, action, before, after }) {
  await writeAudit({
    organizationId: orgId,
    actorUserId,
    action: `reporting.forecast.version.${action}`,
    entityType: "forecast_version",
    entityId: versionId,
    ip: req?.ip,
    userAgent: req?.headers?.["user-agent"],
    before,
    after,
  });
}

async function submitVersion({ orgId, forecastId, versionId, actorUserId, req }) {
  assertUuid(forecastId, "forecastId");
  assertUuid(versionId, "versionId");
  const { version, forecast, lines } = await getForecastVersionSnapshot({ orgId, forecastId, versionId });
  if (!["draft", "rejected"].includes(version.workflow_status)) {
    throw new AppError(409, "Only draft/rejected versions can be submitted");
  }
  const updated = await withTransaction(async (client) => {
    await documentableSvc.submitEntityForApproval({
      orgId,
      actorUserId,
      entityType: "forecast",
      entity: version,
      workflowDocumentId: version.workflow_document_id,
      snapshot: { header: version, lines, related: { forecast }, meta: { workflow_status: version.workflow_status, status: version.status } },
      client,
      persistWorkflowDocumentId: async (workflowDocumentId) => {
        await client.query(
          `UPDATE forecast_versions SET workflow_document_id=$4, updated_at=NOW() WHERE organization_id=$1 AND forecast_id=$2 AND id=$3`,
          [orgId, forecastId, versionId, workflowDocumentId]
        );
      },
    });
    return repo.updateVersionWorkflow({
      orgId,
      forecastId,
      versionId,
      patch: { workflowStatus: "in_review", submittedAt: new Date().toISOString(), submittedByUserId: actorUserId },
      client,
    });
  });
  await auditVersionWorkflow({ orgId, versionId, actorUserId, req, action: "submit", before: version, after: updated });
  return updated;
}

// Versions submitted before forecasts used the approval levels have no workflow
// document. Rejecting one lets it be resubmitted through the levels.
async function approveVersion({ orgId, forecastId, versionId, comment = null, actorUserId, req }) {
  let before;
  const updated = await withTransaction(async (client) => {
    before = await repo.getVersionById({ orgId, id: versionId, forecastId, client });
    if (!before) throw new AppError(404, "Forecast version not found");
    if (before.workflow_status !== "in_review") throw new AppError(409, "Only in_review versions can be approved");
    if (!before.workflow_document_id) {
      throw new AppError(409, "This version was submitted before forecasts used approval levels. Reject it and submit it again.");
    }
    const approval = await documentableSvc.approveEntityDocument({
      orgId,
      actorUserId,
      entityType: "forecast",
      workflowDocumentId: before.workflow_document_id,
      creatorUserId: before.created_by_user_id,
      comment,
      client,
    });
    const patch = approval?.next
      ? { workflowStatus: "in_review" }
      : { workflowStatus: "approved", approvedAt: new Date().toISOString(), approvedByUserId: actorUserId };
    return repo.updateVersionWorkflow({ orgId, forecastId, versionId, patch, client });
  });
  await auditVersionWorkflow({ orgId, versionId, actorUserId, req, action: updated.workflow_status === "approved" ? "approve" : "approval_step", before, after: updated });
  return updated;
}

async function rejectVersion({ orgId, forecastId, versionId, reason, actorUserId, req }) {
  let before;
  const updated = await withTransaction(async (client) => {
    before = await repo.getVersionById({ orgId, id: versionId, forecastId, client });
    if (!before) throw new AppError(404, "Forecast version not found");
    if (before.workflow_status !== "in_review") throw new AppError(409, "Only in_review versions can be rejected");
    if (before.workflow_document_id) {
      await documentableSvc.rejectEntityDocument({
        orgId,
        actorUserId,
        entityType: "forecast",
        workflowDocumentId: before.workflow_document_id,
        creatorUserId: before.created_by_user_id,
        comment: reason || "Rejected",
        client,
      });
    }
    return repo.updateVersionWorkflow({
      orgId,
      forecastId,
      versionId,
      patch: { workflowStatus: "rejected", rejectedAt: new Date().toISOString(), rejectedByUserId: actorUserId, rejectionReason: reason || "Rejected" },
      client,
    });
  });
  await auditVersionWorkflow({ orgId, versionId, actorUserId, req, action: "reject", before, after: updated });
  return updated;
}

module.exports = { submitVersion, approveVersion, rejectVersion };
