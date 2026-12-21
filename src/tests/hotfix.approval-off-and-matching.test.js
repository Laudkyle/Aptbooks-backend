const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const docsRepo = require('../workflow/documents/documents.repository');
const rulesSvc = require('../workflow/documents/documentWorkflowRules.service');
const documentable = require('../workflow/documents/documentable.service');
const kpiRepo = require('../reporting/kpis/kpis.repository');
const matching = require('../modules/automation/document-matching/documentMatching.service');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

function stubWorkflow(t, { ladder = [], state = 'SUBMITTED', pending = null }) {
  const calls = [];
  t.mock.method(docsRepo, 'getDocumentTypeByCode', async () => ({ id: 'type-1' }));
  t.mock.method(docsRepo, 'listApprovalLadderForDocumentType', async () => ladder);
  t.mock.method(rulesSvc, 'getRules', async () => ({}));
  t.mock.method(docsRepo, 'getDocumentById', async () => ({ id: 'doc-1', workflow_state_code: state }));
  t.mock.method(docsRepo, 'getCurrentPendingApproval', async () => pending);
  t.mock.method(docsRepo, 'setDocumentState', async ({ stateCode }) => { calls.push(stateCode); return { id: 'doc-1', workflow_state_code: stateCode }; });
  return calls;
}
const args = { orgId: 'org-1', entityType: 'payroll_run', workflowDocumentId: 'doc-1' };

test('approval off: a submitted document is finalized as approved', async (t) => {
  const calls = stubWorkflow(t, {});
  const doc = await documentable.finalizeWhenApprovalNotRequired(args);
  assert.equal(doc.workflow_state_code, 'APPROVED');
  assert.deepEqual(calls, ['APPROVED']);
});

test('approval on: the document is never finalized without an approver', async (t) => {
  const calls = stubWorkflow(t, { ladder: [{ id: 'level-1' }] });
  assert.equal(await documentable.finalizeWhenApprovalNotRequired(args), null);
  assert.deepEqual(calls, []);
});

test('approval steps still open from an earlier ladder are not skipped', async (t) => {
  const calls = stubWorkflow(t, { pending: { id: 'approval-1' } });
  assert.equal(await documentable.finalizeWhenApprovalNotRequired(args), null);
  assert.deepEqual(calls, []);
});

test('draft and rejected documents are not finalized', async (t) => {
  const calls = stubWorkflow(t, { state: 'REJECTED' });
  assert.equal(await documentable.finalizeWhenApprovalNotRequired(args), null);
  assert.deepEqual(calls, []);
});

test('document matching scores pg Date values and text dates alike', () => {
  const base = { source_amount: '100.00', target_amount: '100.00', customer_id: 'c1', target_customer_id: 'c1' };
  const fromPg = matching.scoreCandidate({ ...base, source_date: new Date(2026, 2, 1), target_date: new Date(2026, 2, 3) });
  const fromText = matching.scoreCandidate({ ...base, source_date: '2026-03-01', target_date: '2026-03-03' });
  assert.ok(Math.abs(fromPg - 0.94) < 1e-9);
  assert.equal(fromPg, fromText);
});

test('document matching only reads amount columns that exist on invoices and bills', () => {
  assert.doesNotMatch(read('modules/automation/document-matching/documentMatching.repository.js'), /\b[ib]\.total_amount\b/);
});

test('item category parent_id is backed by a migration', () => {
  assert.match(read('db/migrations/sql/168_item_category_parent.sql'), /ADD COLUMN IF NOT EXISTS parent_id UUID/);
});

test('expression KPIs compute from the JSON text stored in the database', async (t) => {
  const { pool } = require('../db/pool');
  const id = '11111111-1111-4111-8111-111111111111';
  const sales = '22222222-2222-4222-8222-222222222222';
  const cogs = '33333333-3333-4333-8333-333333333333';
  const node = (accountId) => ({ kind: 'account_balance', accountId });
  t.mock.method(pool, 'query', async () => ({ rows: [{}] }));
  t.mock.method(kpiRepo, 'getDefinition', async () => ({ id, code: 'GM', status: 'active', kpi_type: 'EXPRESSION', expression: JSON.stringify({ kind: 'sub', a: node(sales), b: node(cogs) }) }));
  t.mock.method(kpiRepo, 'getNormalisedAccountActual', async ({ accountId }) => (accountId === sales ? 1000 : 640));
  t.mock.method(kpiRepo, 'getApplicableTarget', async () => null);
  t.mock.method(kpiRepo, 'upsertValue', async (row) => row);
  const out = await require('../reporting/kpis/kpis.service').computeValues({ orgId: id, actorUserId: id, req: { headers: {} }, periodId: id, kpiDefinitionIds: [id] });
  assert.equal(out.values[0].value, '360.00');
});

test('money parsing accepts zero-padded NUMERIC(18,6) values but still rejects real extra precision', () => {
  const { moneyUnits } = require('../shared/utils/financialMath');
  assert.equal(moneyUnits('5.000000'), 500n);
  assert.equal(moneyUnits('-0.010000'), -1n);
  assert.throws(() => moneyUnits('5.001000'), /Too many decimal places/);
});

test('idempotency outcome is stored as JSON text so list responses can be saved', () => {
  assert.match(read('middleware/idempotency.middleware.js'), /JSON\.stringify\(responseBody\)/);
});
