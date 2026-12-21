// Fixed assets: categories, a register of assets (some brought forward, some bought during
// the year), monthly depreciation runs, one disposal.
const { api, tryApi, list } = require("../lib/harness");
const { R, D } = require("../lib/rand");

const CATEGORIES = [
  ["FURN", "Furniture and Fittings", "1500", 60],
  ["MV", "Motor Vehicles", "1510", 60],
  ["IT", "Computer Equipment", "1520", 36],
  ["PLANT", "Plant and Machinery", "1530", 96],
];

// [category, name, acquisition date, cost, funding account code, manufacturer, model]
const ASSETS = [
  ["MV", "Toyota Hilux Pickup GR 2241-22", "2025-06-15", 385000, null, "Toyota", "Hilux 2.4D"],
  ["MV", "Nissan Urvan Delivery Van GT 8812-23", "2025-09-01", 235000, null, "Nissan", "Urvan"],
  ["FURN", "Head office furniture set", "2025-03-10", 145000, null, "Woodin Interiors", "Executive"],
  ["IT", "Dell laptops x 12", "2025-08-20", 98000, null, "Dell", "Latitude 5440"],
  ["IT", "HP LaserJet printers x 3", "2026-03-12", 18600, "1010", "HP", "M404dn"],
  ["PLANT", "Perkins 60kVA standby generator", "2026-04-08", 142000, "1011", "Perkins", "60kVA"],
  ["IT", "Server and networking upgrade", "2026-05-21", 64500, "1010", "Cisco", "Catalyst"],
  ["FURN", "Kumasi branch shelving and counters", "2026-06-17", 38900, "1011", "Local fabricator", "Steel racking"],
  ["MV", "Yamaha delivery motorbikes x 4", "2026-07-09", 72000, "1010", "Yamaha", "Crux 110"],
  ["PLANT", "Forklift (warehouse)", "2026-08-25", 168000, "1011", "Toyota", "8FG25"],
  ["IT", "POS terminals and barcode scanners", "2026-09-15", 26400, "1010", "Sunmi", "T2s"],
  ["FURN", "Air conditioners x 6", "2026-10-06", 45600, "1010", "LG", "Dual Inverter"],
  ["IT", "MacBook Pro for finance team x 3", "2026-11-18", 58500, "1011", "Apple", "MBP 14"],
];

async function prepare(ctx) {
  const a = (ctx.assets = { cats: {}, items: [] });
  for (const [code, name, acct, life] of CATEGORIES) {
    const c = await api("POST", "/modules/assets/categories", {
      code, name, assetAccountId: ctx.acct[acct], accumDeprAccountId: ctx.acct["1590"], deprExpenseAccountId: ctx.acct["5500"],
      disposalGainAccountId: ctx.acct["4200"], disposalLossAccountId: ctx.acct["5000"],
      defaultDepreciationMethod: "straight_line", defaultUsefulLifeMonths: life, defaultDepreciationConvention: "full_month",
    });
    a.cats[code] = { id: c.id, life };
  }
  ctx.onDay.push(onDay);
}

async function createAsset(ctx, [cat, name, date, cost, funding, manufacturer, model], idx) {
  const a = ctx.assets;
  const fa = await api("POST", "/modules/assets/fixed-assets", {
    categoryId: a.cats[cat].id, code: `FA-${String(idx + 1).padStart(4, "0")}`, name, acquisitionDate: date, inServiceDate: date,
    cost: cost.toFixed(2), salvageValue: (cost * 0.05).toFixed(2), assetTag: `KTL-${1000 + idx}`, serialNumber: `SN${R.int(100000, 999999)}`,
    manufacturer, model,
  });
  const id = fa.id || fa.asset?.id;
  // Brought-forward assets are capitalised on the first day against retained earnings (opening balance).
  const acqDate = date < ctx.start ? ctx.start : date;
  await api("POST", `/modules/assets/fixed-assets/${id}/acquire`, {
    periodId: ctx.periodFor(acqDate), entryDate: acqDate, fundingAccountId: ctx.acct[funding || "3100"],
    memo: funding ? `Purchase of ${name}` : `Opening balance - ${name} (acquired ${date})`,
  });
  // Opening balances already include depreciation up to the first month end.
  const start = D.add(D.monthEnd(date < ctx.start ? ctx.start : date), 1);
  await tryApi("POST", "/modules/assets/depreciation/schedules", {
    assetId: id, method: "straight_line", usefulLifeMonths: a.cats[cat].life, effectiveStartDate: start,
    basisAmount: cost.toFixed(2), residualValue: (cost * 0.05).toFixed(2), // "full_month" posts one month per accounting period, which is too little for six-month periods.
    depreciationConvention: "daily_prorata",
  });
  a.items.push({ id, name, cost });
  ctx.count.fixedAssets = (ctx.count.fixedAssets || 0) + 1;
}

async function onDay(ctx, day) {
  for (let i = 0; i < ASSETS.length; i++) {
    const asset = ASSETS[i];
    if ((asset[2] < ctx.start && day === ctx.start) || asset[2] === day) await createAsset(ctx, asset, i);
  }
  // Depreciation is posted once per accounting period: on 30 June, and on the last seeded day.
  if (day === ctx.periodEnd(day) || day === ctx.end) {
    const out = await api("POST", "/modules/assets/depreciation/run/period-end", {
      periodId: ctx.periodFor(day), entryDate: day, memo: `Depreciation for ${ctx.halfOf(day.slice(0, 7))}`,
    });
    if (out?.status !== "skipped") ctx.count.depreciationRuns = (ctx.count.depreciationRuns || 0) + 1;
  }
  // Sell the motorbikes at the end, after their depreciation for the period has been posted.
  if (day === "2026-12-20") {
    const bike = ctx.assets.items.find((x) => /motorbikes/.test(x.name));
    if (bike) await tryApi("POST", `/modules/assets/fixed-assets/${bike.id}/dispose`, {
      periodId: ctx.periodFor(day), entryDate: day, proceeds: "52000.00", proceedsAccountId: ctx.acct["1010"], memo: "Sold delivery motorbikes (fleet change)",
    });
  }
}

module.exports = { prepare };
