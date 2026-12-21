const repo = require('./documentMatching.repository');
const { AppError } = require('../../../shared/errors/AppError');
const { withTransaction } = require('../../../db/tx');

// pg returns DATE columns as local-midnight Date objects; text dates are also accepted.
function dayNumber(value) {
  if (value instanceof Date) return Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()) / 86400000;
  return Date.parse(`${String(value).slice(0, 10)}T00:00:00Z`) / 86400000;
}

function scoreCandidate(c) {
  let score = 0.5;
  const amountDiff = Math.abs(Number(c.source_amount || 0) - Number(c.target_amount || 0));
  if (amountDiff === 0) score += 0.25;
  else score += Math.max(0, 0.25 - Math.min(amountDiff / Math.max(Number(c.source_amount || 1), 1), 0.25));
  const dayDiff = Math.abs(dayNumber(c.source_date) - dayNumber(c.target_date));
  score += Math.max(0, 0.2 - Math.min(dayDiff * 0.03, 0.2));
  if ((c.customer_id && c.customer_id === c.target_customer_id) || (c.vendor_id && c.vendor_id === c.target_vendor_id)) score += 0.05;
  return Math.min(score, 0.99);
}

// Supported matching pairs, keyed by the document type the UI filters on.
const DOCUMENT_TYPES = {
  invoice_receipt: { sourceType: 'invoice', targetType: 'customer_receipt', name: 'Invoices to customer receipts' },
  bill_payment: { sourceType: 'bill', targetType: 'vendor_payment', name: 'Bills to vendor payments' }
};

function resolveDocumentType(documentType) {
  if (!documentType) return null;
  const pair = DOCUMENT_TYPES[documentType];
  if (!pair) throw new AppError(400, `Unknown documentType. Use one of: ${Object.keys(DOCUMENT_TYPES).join(', ')}`);
  return pair;
}

async function listProfiles(orgId) { return { data: await repo.listProfiles(orgId) }; }
async function createProfile(orgId, userId, payload) {
  if (!payload?.name) throw new AppError(400, 'name is required');
  if (!payload?.sourceType || !payload?.targetType) throw new AppError(400, 'sourceType and targetType are required');
  return { data: await repo.createProfile(orgId, userId, payload) };
}
async function updateProfile(orgId, id, payload) {
  const row = await repo.updateProfile(orgId, id, payload || {});
  if (!row) throw new AppError(404, 'Document matching profile not found');
  return { data: row };
}
async function getProfile(orgId, id) {
  const row = await repo.getProfile(orgId, id);
  if (!row) throw new AppError(404, 'Document matching profile not found');
  return { data: row };
}
async function runProfile(orgId, id) {
  return withTransaction(async (client) => {
    const profile = await repo.getProfile(orgId, id, client);
    if (!profile) throw new AppError(404, 'Document matching profile not found');
    const run = await repo.createRun(orgId, id, new Date().toISOString().slice(0, 10), client);
    const candidates = await repo.getCandidates(orgId, profile, client);
    let stored = 0;
    for (const c of candidates) {
      const confidence = scoreCandidate(c);
      if (confidence < Number(profile.min_confidence_score || 0.7)) continue;
      await repo.addResult(orgId, run.id, {
        sourceEntityType: profile.source_type,
        sourceEntityId: c.source_id,
        targetEntityType: profile.target_type,
        targetEntityId: c.target_id,
        confidenceScore: confidence,
        reason: `amount/date/entity similarity (${c.source_code} → ${c.target_code})`
      }, client);
      stored += 1;
    }
    const finished = await repo.finishRun(orgId, run.id, 'completed', { candidates: candidates.length, suggestionsStored: stored }, client);
    return { data: finished };
  });
}
async function listLatestResults(orgId, query = {}) {
  const pair = resolveDocumentType(query.documentType);
  const minScore = query.minScore === undefined || query.minScore === '' ? null : Number(query.minScore);
  if (minScore !== null && !Number.isFinite(minScore)) throw new AppError(400, 'minScore must be a number');
  return { data: await repo.listLatestResults(orgId, { sourceType: pair?.sourceType || null, targetType: pair?.targetType || null, minScore, limit: query.limit }) };
}

// Runs one profile, or every enabled profile for the requested document type (all types when none is given).
// A supported pair with no profile yet gets a default profile, so a first run works without setup.
async function runNow(orgId, userId, payload = {}) {
  if (payload.profileId) {
    const run = await runProfile(orgId, payload.profileId);
    return { data: { processed: 1, createdProfiles: [], runs: [run.data] } };
  }
  const pair = resolveDocumentType(payload.documentType);
  const wanted = pair ? [pair] : Object.values(DOCUMENT_TYPES);
  const existing = await repo.listProfiles(orgId);
  const createdProfiles = [];
  for (const w of wanted) {
    const hasAny = existing.some((p) => p.source_type === w.sourceType && p.target_type === w.targetType);
    if (!hasAny) {
      const created = await repo.createProfile(orgId, userId, { name: `${w.name} (default)`, sourceType: w.sourceType, targetType: w.targetType });
      existing.push(created);
      createdProfiles.push(created);
    }
  }
  const targets = existing.filter((p) => p.is_enabled && wanted.some((w) => w.sourceType === p.source_type && w.targetType === p.target_type));
  const runs = [];
  for (const p of targets) runs.push((await runProfile(orgId, p.id)).data);
  return { data: { processed: runs.length, createdProfiles, runs } };
}

async function listRuns(orgId, profileId) { return { data: await repo.listRuns(orgId, profileId) }; }
async function listResults(orgId, runId) { return { data: await repo.listResults(orgId, runId) }; }
module.exports = { scoreCandidate, listProfiles, createProfile, updateProfile, getProfile, runProfile, runNow, listRuns, listResults, listLatestResults };
