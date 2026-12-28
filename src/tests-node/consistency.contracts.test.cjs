process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:1/test';
process.env.JWT_SECRET ||= 'test-secret-that-is-long-enough-for-the-config-check';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.resolve(__dirname, '..');

test('new migrations take a number that is not used yet', () => {
  // These were applied before the rule existed. The ledger stores file names, so renaming
  // them would make existing databases run them again.
  const alreadyShared = ['039', '047', '048', '061', '086', '116'];
  const numbers = fs.readdirSync(path.join(SRC, 'db/migrations/sql')).filter((name) => name.endsWith('.sql')).map((name) => name.split('_')[0]);
  const shared = [...new Set(numbers.filter((number, index) => numbers.indexOf(number) !== index))];
  assert.deepEqual(shared.filter((number) => !alreadyShared.includes(number)), []);
});

test('openapi.yaml lists every route (run `npm run docs:openapi` after adding one)', () => {
  const app = require('../app');
  const { listRoutes, toOpenApiPath, pathShape } = require('../docs/routeInventory');
  const { swaggerDocument } = require('../docs/swagger');
  const documented = new Set(Object.entries(swaggerDocument.paths).flatMap(([route, operations]) =>
    Object.keys(operations).map((method) => `${method} ${pathShape(route).replace(/(.)\/$/, '$1')}`)));
  const missing = listRoutes(app).map(({ method, path: route }) => `${method} ${pathShape(toOpenApiPath(route))}`).filter((entry) => !documented.has(entry));
  assert.deepEqual(missing, []);
});

test('manage permissions include read, and nothing else', () => {
  const { acceptedCodes } = require('../middleware/permission.middleware');
  assert.deepEqual(acceptedCodes(['partners.read']), ['partners.read', 'partners.manage']);
  assert.deepEqual(acceptedCodes(['partners.manage']), ['partners.manage']);
  assert.deepEqual(acceptedCodes(['writeoffs.approve']), ['writeoffs.approve']);
});

test('WORKFLOW_DISALLOW_SELF_APPROVAL removes the administrator exception', async () => {
  const rules = require('../workflow/documents/documentWorkflowRules.service');
  const client = { query: async () => ({ rows: [{}] }) }; // the user is an administrator
  const before = process.env.WORKFLOW_DISALLOW_SELF_APPROVAL;
  try {
    process.env.WORKFLOW_DISALLOW_SELF_APPROVAL = 'false';
    assert.equal(await rules.mayBypassCreatorRules({ orgId: 'o', userId: 'u', client }), true);
    process.env.WORKFLOW_DISALLOW_SELF_APPROVAL = 'true';
    assert.equal(await rules.mayBypassCreatorRules({ orgId: 'o', userId: 'u', client }), false);
  } finally {
    if (before === undefined) delete process.env.WORKFLOW_DISALLOW_SELF_APPROVAL;
    else process.env.WORKFLOW_DISALLOW_SELF_APPROVAL = before;
  }
});

test.after(() => setImmediate(() => process.exit()));
