/**
 * Boots the real Express app inside this process on a random local port, so the
 * seed goes through the same routes, validators and services the frontend uses
 * (that keeps the ledger balanced), without the HTTP rate limits of the dev server.
 */
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../../../../.env") });

// Settings for this process only. They do not touch .env or the running dev server.
process.env.RATE_LIMIT_STORE = "memory";
process.env.RATE_LIMIT_MAX = "100000000";
process.env.AUTH_RATE_LIMIT_MAX = "100000";
process.env.LOGIN_RATE_LIMIT_MAX = "100000";
process.env.SCHEDULER_ENABLED = "false";
process.env.LOG_LEVEL = process.env.SEED_LOG_LEVEL || "silent";

if (process.env.NODE_ENV === "production") {
  throw new Error("Refusing to seed demo data with NODE_ENV=production");
}

let server;
let baseUrl;
let token = null;
let seq = 0;
const stats = { calls: 0, failures: 0, failuresByPath: {} };

async function start() {
  const app = require("../../../../app");
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
}

async function stop() {
  if (server) await new Promise((r) => server.close(r));
  try {
    const { pool } = require("../../../pool");
    await pool.end();
  } catch (_) {}
}

function setToken(t) { token = t; }

class ApiError extends Error {
  constructor(status, method, url, body) {
    const msg = body?.error?.message || body?.message || JSON.stringify(body).slice(0, 300);
    super(`${method} ${url} -> ${status}: ${msg}`);
    this.status = status;
    this.body = body;
  }
}

async function api(method, url, body, { raw = false, headers = {} } = {}) {
  stats.calls++;
  const res = await fetch(baseUrl + url, {
    method,
    headers: {
      "content-type": raw ? "text/csv" : "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "Idempotency-Key": `demo-seed-${process.pid}-${Date.now()}-${++seq}`,
      ...headers,
    },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch (_) { json = text; }
  if (!res.ok) {
    stats.failures++;
    const key = `${method} ${url.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ":id")}`;
    stats.failuresByPath[key] = (stats.failuresByPath[key] || 0) + 1;
    throw new ApiError(res.status, method, url, json);
  }
  return json;
}

/** Like api(), but logs and returns null on failure, so one bad record does not stop the seed. */
async function tryApi(method, url, body, opts) {
  try {
    return await api(method, url, body, opts);
  } catch (e) {
    if (process.env.SEED_VERBOSE) console.warn("  !", e.message);
    else if ((stats.failuresByPath[`${method} ${url.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ":id")}`] || 0) <= 2) console.warn("  !", e.message);
    return null;
  }
}

/** Unwrap {data: [...]}, {items: [...]}, {rows: [...]} or a bare array. */
function list(res) {
  if (Array.isArray(res)) return res;
  if (!res) return [];
  for (const k of ["data", "items", "rows", "results"]) {
    if (Array.isArray(res[k])) return res[k];
    if (res[k] && typeof res[k] === "object") {
      for (const k2 of ["data", "items", "rows"]) if (Array.isArray(res[k][k2])) return res[k][k2];
    }
  }
  return [];
}

module.exports = { start, stop, api, tryApi, setToken, list, stats, ApiError };
