/**
 * Seeds a demo organization with ~10 months of realistic Ghanaian trading data
 * (Feb 20 to Dec 20, 2026 by default) for testing dashboards, reports and
 * every module. Local development only.
 *
 *   npm run db:seed:demo              (removes any previous demo org first, then seeds)
 *   npm run db:seed:demo:remove       (removes the demo org and all its data)
 *
 * Options (env vars):
 *   SEED_START=2026-02-20 SEED_END=2026-12-20   date range
 *   SEED_MIN_JOURNALS_PER_DAY=60                minimum posted journal entries per day
 *   SEED_KEEP_EXISTING=1                        do not remove an existing demo org first
 *   SEED_VERBOSE=1                              print every failed call
 *
 * Sign in as demo.admin@aptbooks.local (password in demo.constants.js).
 */
const harness = require("./lib/harness");
const { R, D } = require("./lib/rand");
const C = require("./demo.constants");
const { removeDemoOrg } = require("./remove-demo-org");
const { setup } = require("./phases/setup");
const { runDay } = require("./phases/daily");

const PHASES = [
  // Each phase may export prepare(ctx) (masters, run before the daily loop, may register
  // ctx.onDay hooks) and finish(ctx) (run after the last day, in this order).
  "./phases/inventory",
  "./phases/assets",
  "./phases/hr",
  "./phases/compliance",
  "./phases/commerce",
  "./phases/planning",
  "./phases/banking",
  "./phases/automation",
];

async function main() {
  const t0 = Date.now();
  if (!process.env.SEED_KEEP_EXISTING) await removeDemoOrg({ quiet: true });
  await harness.start();

  const ctx = {
    start: process.env.SEED_START || C.DEMO_START,
    end: process.env.SEED_END || C.DEMO_END,
    count: { invoices: 0, receipts: 0, bills: 0, vendorPayments: 0, journals: 0 },
    openInvoices: [], openBills: [], onDay: [], afterAll: [],
    warnings: 0,
    warn(e) { ctx.warnings++; if (process.env.SEED_VERBOSE || ctx.warnings <= 40) console.warn("  !", e.message || e); },
  };

  try {
    console.log(`Seeding "${C.DEMO_ORG_NAME}" from ${ctx.start} to ${ctx.end}`);
    console.log("Setup...");
    await setup(ctx);

    const modules = [];
    for (const p of PHASES) {
      let mod;
      try { mod = require(p); } catch (e) { if (e.code === "MODULE_NOT_FOUND" && e.message.includes(p.slice(2))) continue; throw e; }
      modules.push([p, mod]);
    }
    for (const [p, mod] of modules) {
      if (mod.prepare) {
        console.log(`Prepare ${p.split("/").pop()}...`);
        try { await mod.prepare(ctx); } catch (e) { ctx.warn(e); }
      }
    }

    const days = D.range(ctx.start, ctx.end);
    for (let i = 0; i < days.length; i++) {
      const day = days[i];
      R.reseed(Number(day.replace(/-/g, "")));
      await runDay(ctx, day);
      if (i % 7 === 6 || i === days.length - 1) {
        const mins = ((Date.now() - t0) / 60000).toFixed(1);
        console.log(`  ${day}  ${JSON.stringify(ctx.count)}  warnings=${ctx.warnings}  ${mins} min`);
      }
    }

    for (const [p, mod] of modules) {
      if (mod.finish) {
        console.log(`Finish ${p.split("/").pop()}...`);
        try { await mod.finish(ctx); } catch (e) { ctx.warn(e); }
      }
    }

    console.log("\nDone in", ((Date.now() - t0) / 60000).toFixed(1), "min");
    console.log("Counts:", ctx.count);
    console.log("API calls:", harness.stats.calls, "failed:", harness.stats.failures);
    if (harness.stats.failures) console.log("Failures by endpoint:", harness.stats.failuresByPath);
    console.log(`\nSign in as ${C.DEMO_ADMIN_EMAIL} / ${C.DEMO_ADMIN_PASSWORD}`);
  } finally {
    await harness.stop();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
