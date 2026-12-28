const overview = require("../modules/inventory/overview/inventoryOverview.service");

/** The same exception count the Inventory overview shows. */
async function countInventoryExceptions({ orgId }) {
  return overview.countExceptions(orgId);
}

module.exports = { countInventoryExceptions };
