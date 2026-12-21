/**
 * Removes the demo organization created by seed-demo-org.js, and every row that
 * belongs to it. Local development only.
 *
 *   node src/db/seeds/demo/remove-demo-org.js            (asks for nothing, prints what it removed)
 *
 * It finds the org by DEMO_ORG_NAME and the demo admin email, deletes every
 * row with that organization_id in every table, then sweeps child rows that
 * have no organization_id but pointed at a deleted parent. Triggers and FK
 * checks are paused for the session (session_replication_role = replica),
 * which needs a superuser, so this refuses to run with NODE_ENV=production.
 */
require("dotenv").config();
const { Client } = require("pg");
const { DEMO_ORG_NAME, DEMO_ADMIN_EMAIL } = require("./demo.constants");

async function removeDemoOrg({ quiet = false, orgName = DEMO_ORG_NAME } = {}) {
  if (process.env.NODE_ENV === "production") throw new Error("Refusing to run with NODE_ENV=production");
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const log = (...a) => { if (!quiet) console.log(...a); };
  try {
    const { rows: orgs } = await c.query(`SELECT id, name FROM organizations WHERE name = $1`, [orgName]);
    if (!orgs.length) { log("No demo organization found; nothing to remove."); return; }
    const orgIds = orgs.map((o) => o.id);
    log(`Removing demo org(s): ${orgs.map((o) => `${o.name} (${o.id})`).join(", ")}`);

    await c.query("BEGIN");
    await c.query("SET LOCAL session_replication_role = replica");

    const { rows: tables } = await c.query(`
      SELECT DISTINCT table_name FROM information_schema.columns
       WHERE table_schema='public' AND column_name='organization_id'
         AND table_name IN (SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE')`);
    let total = 0;
    for (const { table_name: t } of tables) {
      if (t === "organizations" || t === "users") continue;
      const r = await c.query(`DELETE FROM "${t}" WHERE organization_id = ANY($1::uuid[])`, [orgIds]);
      if (r.rowCount) { total += r.rowCount; log(`  ${t}: ${r.rowCount}`); }
    }

    // Users that belong only to the demo org (the seed creates its own admin).
    const users = await c.query(
      `DELETE FROM users u WHERE (u.organization_id = ANY($1::uuid[]) OR u.email = $2)
         AND NOT EXISTS (SELECT 1 FROM user_organizations uo WHERE uo.user_id = u.id AND NOT (uo.organization_id = ANY($1::uuid[])))
       RETURNING id`, [orgIds, DEMO_ADMIN_EMAIL]);
    log(`  users: ${users.rowCount}`);
    await c.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [orgIds]);

    // Sweep orphans in tables that have no organization_id column.
    const { rows: fks } = await c.query(`
      SELECT con.conrelid::regclass::text AS child, a.attname AS col,
             con.confrelid::regclass::text AS parent, pa.attname AS pcol
        FROM pg_constraint con
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
        JOIN pg_attribute pa ON pa.attrelid = con.confrelid AND pa.attnum = con.confkey[1]
       WHERE con.contype = 'f' AND array_length(con.conkey,1) = 1
         AND con.connamespace = 'public'::regnamespace
         AND NOT EXISTS (SELECT 1 FROM information_schema.columns ic
                          WHERE ic.table_schema='public' AND ic.table_name = con.conrelid::regclass::text
                            AND ic.column_name='organization_id')`);
    for (let pass = 0; pass < 10; pass++) {
      let removed = 0;
      for (const fk of fks) {
        const r = await c.query(
          `DELETE FROM ${fk.child} ch WHERE ch."${fk.col}" IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM ${fk.parent} p WHERE p."${fk.pcol}" = ch."${fk.col}")`);
        if (r.rowCount) { removed += r.rowCount; log(`  ${fk.child} (orphans): ${r.rowCount}`); }
      }
      total += removed;
      if (!removed) break;
    }
    await c.query("COMMIT");
    log(`Done. Removed ${total} rows plus the organization.`);
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
}

if (require.main === module) {
  removeDemoOrg({ orgName: process.argv[2] || DEMO_ORG_NAME }).catch((e) => { console.error(e); process.exit(1); });
}
module.exports = { removeDemoOrg };
