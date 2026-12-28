const { withTransaction } = require("../../db/tx");
const { AppError } = require("../../shared/errors/AppError");
const { DEFAULT_CATEGORIES, suggestCategory, defaultCategory } = require("./cashFlowRules");
const repo = require("./cashFlowMapping.repository");

const SECTIONS = ["operating", "investing", "financing"];

async function getMapping({ orgId }) {
  const { categories, accounts } = await repo.getMappingRows({ orgId });

  const saved = new Set(categories.map((row) => `${row.section}:${row.code}`));
  const all = [
    ...categories,
    ...DEFAULT_CATEGORIES.filter((row) => !saved.has(`${row.section}:${row.code}`)).map((row) => ({ id: null, ...row }))
  ]
    .map((row) => ({ ...row, is_default: Boolean(defaultCategory(row.code)) }))
    .sort((a, b) => SECTIONS.indexOf(a.section) - SECTIONS.indexOf(b.section) || a.sort_order - b.sort_order || a.name.localeCompare(b.name));

  return {
    categories: all,
    accounts: accounts.map(({ mapped_section, mapped_code, is_registered_cash, ...account }) => {
      const suggested = suggestCategory(account);
      return {
        ...account,
        is_cash: account.is_bank_account || is_registered_cash,
        category: mapped_code ? { section: mapped_section, code: mapped_code } : null,
        suggested_category: { section: suggested.section, code: suggested.code, name: suggested.name }
      };
    })
  };
}

async function assertAccount(client, { orgId, accountId }) {
  const { rows } = await client.query(`SELECT 1 FROM chart_of_accounts WHERE organization_id=$1 AND id=$2`, [orgId, accountId]);
  if (!rows.length) throw new AppError(404, "Account not found");
}

async function resolveCategoryId(client, { orgId, section, code }) {
  const { rows } = await client.query(
    `SELECT id FROM cash_flow_categories WHERE organization_id=$1 AND section=$2 AND code=$3`,
    [orgId, section, code]
  );
  if (rows.length) return rows[0].id;
  const standard = defaultCategory(code);
  if (!standard || standard.section !== section) throw new AppError(404, "Cash flow category not found");
  const created = await client.query(
    `INSERT INTO cash_flow_categories (organization_id, section, code, name, sort_order)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [orgId, standard.section, standard.code, standard.name, standard.sort_order]
  );
  return created.rows[0].id;
}

/** A null category returns the account to its automatic place. */
async function setAccountCategory({ orgId, accountId, category }) {
  return withTransaction(async (client) => {
    await assertAccount(client, { orgId, accountId });
    if (!category) {
      await client.query(`DELETE FROM cash_flow_account_mappings WHERE organization_id=$1 AND account_id=$2`, [orgId, accountId]);
      return { ok: true };
    }
    const categoryId = await resolveCategoryId(client, { orgId, ...category });
    await client.query(
      `INSERT INTO cash_flow_account_mappings (organization_id, account_id, category_id)
       VALUES ($1,$2,$3)
       ON CONFLICT (organization_id, account_id) DO UPDATE SET category_id=EXCLUDED.category_id, updated_at=NOW()`,
      [orgId, accountId, categoryId]
    );
    return { ok: true };
  });
}

async function setCashAccount({ orgId, accountId, isCash }) {
  return withTransaction(async (client) => {
    await assertAccount(client, { orgId, accountId });
    if (isCash) {
      await client.query(
        `INSERT INTO cash_flow_cash_accounts (organization_id, account_id, source) VALUES ($1,$2,'manual') ON CONFLICT DO NOTHING`,
        [orgId, accountId]
      );
      return { ok: true };
    }
    const { rows } = await client.query(`SELECT 1 FROM bank_accounts WHERE organization_id=$1 AND gl_account_id=$2 LIMIT 1`, [orgId, accountId]);
    if (rows.length) throw new AppError(409, "This account belongs to a bank account, so it always counts as cash");
    await client.query(`DELETE FROM cash_flow_cash_accounts WHERE organization_id=$1 AND account_id=$2`, [orgId, accountId]);
    return { ok: true };
  });
}

async function createCategory({ orgId, section, name }) {
  const code = name.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40);
  if (!code) throw new AppError(400, "The name needs at least one letter or number");
  if (code === "UNCLASSIFIED" || defaultCategory(code)) throw new AppError(409, "A category with this name already exists");
  const category = await repo.insertCategory({ orgId, section, code, name });
  if (!category) throw new AppError(409, "A category with this name already exists");
  return category;
}

async function deleteCategory({ orgId, id }) {
  return withTransaction(async (client) => {
    // Remove the mappings first: the audit trigger cannot read the company
    // from rows that go through the foreign key's cascade.
    await client.query(`DELETE FROM cash_flow_account_mappings WHERE organization_id=$1 AND category_id=$2`, [orgId, id]);
    const { rowCount } = await client.query(`DELETE FROM cash_flow_categories WHERE organization_id=$1 AND id=$2`, [orgId, id]);
    if (!rowCount) throw new AppError(404, "Cash flow category not found");
    return { ok: true };
  });
}

module.exports = { getMapping, setAccountCategory, setCashAccount, createCategory, deleteCategory };
