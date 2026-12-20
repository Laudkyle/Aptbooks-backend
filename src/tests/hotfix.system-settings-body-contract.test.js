const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createModuleBodyContract } = require('../shared/http/requestValidation');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'core/foundation/system-settings/system-settings.routes.js'), 'utf8');

function contractFromSource() {
  const match = source.match(/createModuleBodyContract\((\[[^\]]*\])\)/);
  assert.ok(match, 'system settings router declares a body contract');
  const keys = JSON.parse(match[1].replace(/'/g, '"'));
  return createModuleBodyContract(keys);
}

function run(middleware, body) {
  let error = null;
  middleware({ body }, {}, (e) => { error = e || null; });
  return error;
}

test('system settings contract accepts the onboarding journal workflow fields', () => {
  const error = run(contractFromSource(), {
    fullName: 'Ama Mensah', contactEmail: 'ops@example.com', contactPhone: '0200000000',
    addressLine1: '1 Main St', city: 'Accra', country: 'Ghana', inventoryCostMethod: 'FIFO',
    approvalRequired: true, creatorCanApprove: false, creatorCanPost: false,
    requireCommentOnRejection: true, notifyCreatorOnApproval: true, notifyCreatorOnRejection: true,
  });
  assert.equal(error, null);
});

test('system settings contract accepts document workflow rule fields', () => {
  const error = run(contractFromSource(), {
    document_type_id: null, entity_type: 'journal_entry',
    creator_can_approve: false, creator_can_post: true, allow_self_approval: false,
    require_comment_on_rejection: true, notify_creator_on_approval: true, notify_creator_on_rejection: false,
  });
  assert.equal(error, null);
});

test('system settings contract still rejects unknown keys', () => {
  const error = run(contractFromSource(), { approvalRequired: true, somethingElse: 1 });
  assert.ok(error);
  assert.equal(error.code, 'validation_error');
});
