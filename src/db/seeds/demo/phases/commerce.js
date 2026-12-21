// Commerce / POS: the Kumasi branch sells over the counter through a POS register on the
// Kumasi warehouse (daily shift, cash/MoMo/card sales, posted with COGS), plus a price list
// and a promotion.
const { api, tryApi, list } = require("../lib/harness");
const { R, D } = require("../lib/rand");

async function prepare(ctx) {
  if (!ctx.inv) return;
  const c = (ctx.pos = {});
  await api("POST", "/modules/commerce/pos/accounting-profiles", {
    name: "Default POS profile", isDefault: true, status: "active",
    salesRevenueAccountId: ctx.acct["4000"], cogsAccountId: ctx.acct["5200"], inventoryAccountId: ctx.acct["1200"],
    discountAccountId: ctx.acct["4900"], salesReturnsAccountId: ctx.acct["4900"], defaultCashAccountId: ctx.acct["1000"], cashOverShortAccountId: ctx.acct["5000"],
  });
  const store = await api("POST", "/modules/commerce/pos/stores", { code: "KSI-ADUM", name: "Kumasi Adum Shop", warehouseId: ctx.inv.wh.ksi, address: { line1: "Kejetia Road, Adum", city: "Kumasi", country: "Ghana" }, status: "active" });
  c.storeId = store.id || store.data?.id;
  const reg = await api("POST", "/modules/commerce/pos/registers", { storeId: c.storeId, code: "TILL-1", name: "Front counter till", deviceLabel: "Sunmi T2s #1", openingCashAmount: "500", status: "active" });
  c.registerId = reg.id || reg.data?.id;
  const pl = await tryApi("POST", "/modules/commerce/price-lists", { code: "RETAIL-2026", name: "Retail price list 2026", currencyCode: "GHS", isDefault: true, effectiveFrom: "2026-01-01" });
  const plId = pl && (pl.id || pl.data?.id);
  if (plId) for (const i of ctx.inv.items) await tryApi("POST", `/modules/commerce/price-lists/${plId}/items`, { itemId: i.id, price: (i.price * 1.05).toFixed(2) });
  await tryApi("POST", "/modules/commerce/promotions", { code: "XMAS26", name: "Christmas 5% off", promotionType: "percentage", discountValue: 5, startsAt: "2026-12-01", endsAt: "2026-12-31", status: "active" });
  ctx.onDay.push(onDay);
}

async function onDay(ctx, day) {
  if (D.dow(day) === 0) return;
  const c = ctx.pos, inv = ctx.inv;
  const shift = await api("POST", "/modules/commerce/pos/shifts/open", { registerId: c.registerId, openingCashAmount: "500" });
  const shiftId = shift.id || shift.data?.id;
  let cash = 0;
  const n = R.int(3, day.slice(5, 7) === "12" ? 12 : 7);
  for (let s = 0; s < n; s++) {
    const avail = inv.items.filter((i) => i.onHand.ksi > 5);
    if (!avail.length) break;
    // Prices in steps of 0.40 make the 15% + 2.5% + 2.5% taxes land on whole pesewas, so the payment matches.
    const lines = R.shuffle(avail).slice(0, R.int(1, 3)).map((i) => {
      const q = R.int(1, Math.min(6, i.onHand.ksi - 2)); i.onHand.ksi -= q;
      return { itemId: i.id, quantity: String(q), unitPrice: (Math.round(i.price / 0.4) * 0.4).toFixed(2), taxCodeId: ctx.tax.GH_VAT_EFFECTIVE_20 };
    });
    const gross = lines.reduce((t, l) => t + Number(l.quantity) * Number(l.unitPrice), 0) * 1.2;
    const method = R.weighted([["CASH", 4], ["MOMO", 5], ["CARD", 1]]);
    const amount = gross.toFixed(2);
    const sale = await tryApi("POST", "/modules/commerce/pos/sales", {
      shiftId, saleDate: day, channel: "pos", currencyCode: "GHS", taxInclusive: false, lines,
      payments: [{ paymentMethodId: ctx.pm[method] || ctx.pm.CASH, amount }],
    });
    const saleId = sale && (sale.id || sale.data?.id || sale.sale?.id);
    if (!saleId) { lines.forEach((l) => { inv.items.find((i) => i.id === l.itemId).onHand.ksi += Number(l.quantity); }); continue; }
    await tryApi("POST", `/modules/commerce/pos/sales/${saleId}/complete`, {});
    if (await tryApi("POST", `/modules/commerce/pos/sales/${saleId}/post`, {})) ctx.count.posSales = (ctx.count.posSales || 0) + 1;
    if (method === "CASH") cash += Number(amount);
  }
  const variance = R.chance(0.15) ? R.int(-20, 10) : 0;
  await tryApi("POST", `/modules/commerce/pos/shifts/${shiftId}/close`, { closingCashAmount: (500 + cash + variance).toFixed(2), notes: variance ? "Till count variance" : undefined });
}

module.exports = { prepare };
