// Inventory: categories, units, warehouses, items, opening stock, then each day the
// goods sold are issued from stock (COGS) and low items are restocked (bill to GRNI + receipt).
const { api, tryApi, list } = require("../lib/harness");
const { R, D } = require("../lib/rand");
const data = require("../lib/data");

const CATEGORY_OF = {
  RICE: "FOOD", OIL: "FOOD", MILO: "FOOD", SUGAR: "FOOD", TOMA: "FOOD", MILK: "FOOD", NOODLE: "FOOD", FLOUR: "FOOD",
  CEM: "BUILD", IRON: "BUILD", PAINT: "BUILD", ROOF: "BUILD",
  SOAP: "HOUSE", TISSUE: "HOUSE", WATER: "BEV", DRINK: "BEV",
};

async function txn(ctx, body) {
  const t = await api("POST", "/modules/inventory/transactions", { periodId: ctx.periodFor(body.txnDate), ...body });
  const id = t.transactionId || t.id || t.transaction?.id;
  // Approval is off for this org, so submitting is enough to make it ready to post.
  await api("POST", `/modules/inventory/transactions/${id}/submit`, {});
  await api("POST", `/modules/inventory/transactions/${id}/post`, {});
  ctx.count.inventoryTxns = (ctx.count.inventoryTxns || 0) + 1;
  return id;
}

async function prepare(ctx) {
  const inv = (ctx.inv = { items: [], wh: {} });
  const units = list(await api("GET", "/modules/inventory/units"));
  const ea = units[0].id;
  const bag = (await tryApi("POST", "/modules/inventory/units", { code: "BAG", name: "Bag", symbol: "bag", decimalPlaces: 0 }))?.id || ea;
  const ctn = (await tryApi("POST", "/modules/inventory/units", { code: "CTN", name: "Carton", symbol: "ctn", decimalPlaces: 0 }))?.id || ea;
  const acc = { inventoryAccountId: ctx.acct["1200"], cogsAccountId: ctx.acct["5200"], adjustmentAccountId: ctx.acct["5300"], clearingAccountId: ctx.acct["2100"] };
  const cats = {};
  for (const [code, name] of [["FOOD", "Food and Groceries"], ["BUILD", "Building Materials"], ["HOUSE", "Household Goods"], ["BEV", "Beverages and Water"]]) {
    cats[code] = (await api("POST", "/modules/inventory/categories", { code, name, ...acc })).id;
  }
  const whs = list(await api("GET", "/modules/inventory/warehouses"));
  inv.wh.main = whs[0].id;
  await tryApi("PATCH", `/modules/inventory/warehouses/${inv.wh.main}`, { name: "Accra Main Warehouse (Spintex)" });
  inv.wh.ksi = (await api("POST", "/modules/inventory/warehouses", { code: "KSI", name: "Kumasi Branch Store (Adum)" })).id;

  for (const [sku, name, cost, price] of data.products) {
    const prefix = sku.split("-")[0];
    const unit = /25|50|BAG/.test(sku) ? bag : /CTN|PK/.test(sku) ? ctn : ea;
    const item = await api("POST", "/modules/inventory/items", {
      categoryId: cats[CATEGORY_OF[prefix]] || cats.FOOD, unitId: unit, sku, name, barcode: `6034000${String(inv.items.length + 101)}`,
      reorderPoint: 40, reorderQty: 150, preferredWarehouseId: inv.wh.main,
    });
    inv.items.push({ id: item.id, sku, name, cost, price, onHand: { main: 0, ksi: 0 }, sold: 0 });
  }
  ctx.products = inv.items.map((i) => ({ ...i, itemId: i.id }));

  // Opening stock, recorded against GRNI then cleared to retained earnings.
  const lines = inv.items.map((i) => ({ itemId: i.id, quantity: String(R.int(150, 400)), unitCost: i.cost.toFixed(2) }));
  await txn(ctx, { txnDate: ctx.start, txnType: "receipt", destWarehouseId: inv.wh.main, reference: "OPENING-STOCK", memo: "Opening stock count", lines });
  let total = 0;
  lines.forEach((l, k) => { inv.items[k].onHand.main += Number(l.quantity); total += Number(l.quantity) * inv.items[k].cost; });
  const ksiLines = inv.items.slice(0, 10).map((i) => ({ itemId: i.id, quantity: String(R.int(30, 80)), unitCost: i.cost.toFixed(2) }));
  await txn(ctx, { txnDate: ctx.start, txnType: "receipt", destWarehouseId: inv.wh.ksi, reference: "OPENING-STOCK-KSI", memo: "Opening stock count - Kumasi", lines: ksiLines });
  ksiLines.forEach((l, k) => { inv.items[k].onHand.ksi += Number(l.quantity); total += Number(l.quantity) * inv.items[k].cost; });
  const { postJournal } = require("./daily");
  await postJournal(ctx, ctx.start, "Opening stock - clear GRNI to retained earnings", [["2100", total.toFixed(2)], ["3100", 0, total.toFixed(2)]]);

  ctx.onDay.push(onDay);
}

async function onDay(ctx, day) {
  const inv = ctx.inv;
  // 1. Issue today's sales from stock (COGS)
  const sold = ctx.soldToday || {};
  ctx.soldToday = {};
  const issue = [];
  for (const i of inv.items) {
    const q = Math.min(sold[i.id] || 0, i.onHand.main);
    if (q > 0) { issue.push({ itemId: i.id, quantity: String(q) }); i.onHand.main -= q; }
  }
  if (issue.length) await txn(ctx, { txnDate: day, txnType: "issue", sourceWarehouseId: inv.wh.main, reference: `SALES-${day}`, memo: "Goods issued for invoiced sales", lines: issue });

  // 2. Kumasi branch sells a little each weekday
  if (!ctx.pos && D.dow(day) !== 0 && R.chance(0.6)) {
    const lines = inv.items.filter((i) => i.onHand.ksi > 10).slice(0, R.int(1, 4)).map((i) => {
      const q = R.int(2, Math.min(15, i.onHand.ksi - 5)); i.onHand.ksi -= q; return { itemId: i.id, quantity: String(q) };
    });
    if (lines.length) await txn(ctx, { txnDate: day, txnType: "issue", sourceWarehouseId: inv.wh.ksi, reference: `KSI-SALES-${day}`, memo: "Kumasi branch counter sales", lines });
  }

  // 3. Restock items below the reorder point: supplier bill to GRNI, then goods receipt
  const low = inv.items.filter((i) => i.onHand.main < 60);
  if (low.length && D.dow(day) !== 0) {
    const vendor = R.pick(ctx.vendors.filter((v) => v.category === "stock"));
    const buy = low.slice(0, 5).map((i) => ({ i, q: R.int(150, 320) }));
    const bill = await api("POST", "/modules/transactions/bills", {
      vendorId: vendor.id, billDate: day, dueDate: D.add(day, 30), supplierReference: `GRN-${day.replace(/-/g, "")}-${R.int(10, 99)}`,
      pricingMode: "exclusive",
      lines: buy.map(({ i, q }) => ({ description: `${i.name} - restock`, quantity: String(q), unitPrice: i.cost.toFixed(2), expenseAccountId: ctx.acct["2100"], itemId: i.id, taxCodeId: ctx.tax.GH_VAT_EFFECTIVE_20, supplyType: "goods" })),
    });
    const issued = await api("POST", `/modules/transactions/bills/${bill.id}/issue`, {});
    ctx.count.bills++;
    ctx.openBills.push({ id: bill.id, vendorId: vendor.id, total: Number(issued.net_settlement_total || issued.total || bill.total), payOn: D.add(day, R.int(10, 35)) });
    await txn(ctx, { txnDate: day, txnType: "receipt", destWarehouseId: inv.wh.main, reference: bill.bill_no || bill.id.slice(0, 8), memo: `Goods received from ${vendor.name}`,
      lines: buy.map(({ i, q }) => ({ itemId: i.id, quantity: String(q), unitCost: i.cost.toFixed(2) })) });
    buy.forEach(({ i, q }) => { i.onHand.main += q; });
  }

  // 4. Weekly transfer to Kumasi
  if (D.dow(day) === 3) {
    const lines = inv.items.filter((i) => i.onHand.ksi < 30 && i.onHand.main > 120).slice(0, 4).map((i) => {
      const q = R.int(30, 60); i.onHand.main -= q; i.onHand.ksi += q; return { itemId: i.id, quantity: String(q) };
    });
    if (lines.length) await txn(ctx, { txnDate: day, txnType: "transfer", sourceWarehouseId: inv.wh.main, destWarehouseId: inv.wh.ksi, reference: `TRF-${day}`, memo: "Weekly replenishment to Kumasi", lines });
  }

  // 5. Month-end stock count adjustment (shrinkage / damages)
  if (day === D.monthEnd(day)) {
    const i = R.pick(inv.items.filter((x) => x.onHand.main > 20));
    if (i) {
      const q = R.int(1, 6); i.onHand.main -= q;
      await txn(ctx, { txnDate: day, txnType: "adjustment", sourceWarehouseId: inv.wh.main, reference: `COUNT-${day.slice(0, 7)}`, memo: "Month-end count variance (damaged/expired)", lines: [{ itemId: i.id, quantity: String(q), direction: "decrease" }] });
    }
  }
}

module.exports = { prepare };
