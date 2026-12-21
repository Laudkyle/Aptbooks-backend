// Seeded random numbers, so each run of the seed produces the same data.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let rnd = mulberry32(Number(process.env.SEED_RANDOM || 20260220));

const R = {
  reseed(n) { rnd = mulberry32(n); },
  float: () => rnd(),
  int: (min, max) => Math.floor(rnd() * (max - min + 1)) + min,
  pick: (arr) => arr[Math.floor(rnd() * arr.length)],
  chance: (p) => rnd() < p,
  /** Money with 2 decimals between min and max, rounded to a "nice" step. */
  money: (min, max, step = 1) => {
    const v = min + rnd() * (max - min);
    return (Math.round(v / step) * step).toFixed(2);
  },
  weighted(items) { // [[value, weight], ...]
    const total = items.reduce((s, [, w]) => s + w, 0);
    let x = rnd() * total;
    for (const [v, w] of items) { if ((x -= w) <= 0) return v; }
    return items[items.length - 1][0];
  },
  shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  },
};

// Date helpers (dates are YYYY-MM-DD strings, UTC).
const D = {
  parse: (s) => new Date(`${s}T00:00:00Z`),
  fmt: (d) => d.toISOString().slice(0, 10),
  add(s, days) { const d = D.parse(s); d.setUTCDate(d.getUTCDate() + days); return D.fmt(d); },
  dow: (s) => D.parse(s).getUTCDay(), // 0 = Sunday
  range(from, to) { const out = []; for (let d = from; d <= to; d = D.add(d, 1)) out.push(d); return out; },
  monthEnd(s) { const d = D.parse(s); return D.fmt(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0))); },
  monthStart: (s) => `${s.slice(0, 7)}-01`,
  min: (a, b) => (a < b ? a : b),
  max: (a, b) => (a > b ? a : b),
};

module.exports = { R, D };
