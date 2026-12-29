const { AsyncLocalStorage } = require('node:async_hooks');

const storage = new AsyncLocalStorage();

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const PAGE_KEYS = ['page_size', 'page_offset', 'page_search', 'page_status'];

/**
 * One way to page every list.
 *
 * A screen adds page_size (and page_offset, page_search, page_status) to the
 * request of any list endpoint. The query behind the list is run through
 * listQuery, which then reads only that page and counts the rest. The reply keeps
 * the shape it always had, with fewer rows, and one more header:
 *   X-Paging: { limit, offset, total, counts: { all, draft, ... } }
 * A request without page_size gets the whole list, so forms and integrations that
 * need it keep working.
 */
function pageRequest(req, res, next) {
  if (req.method !== 'GET' || req.query?.page_size === undefined) return next();

  const text = (value) => (typeof value === 'string' ? value.trim().slice(0, 200) : '');
  const whole = (value, fallback) => (/^\d{1,9}$/.test(String(value)) ? Number(value) : fallback);
  const page = {
    limit: Math.min(Math.max(whole(req.query.page_size, DEFAULT_PAGE_SIZE), 1), MAX_PAGE_SIZE),
    offset: whole(req.query.page_offset, 0),
    search: text(req.query.page_search),
    status: text(req.query.page_status),
    total: null,
    counts: null
  };
  // Endpoints with a strict query contract must not see these.
  for (const key of PAGE_KEYS) delete req.query[key];

  // writeHead sends the headers, whichever way the reply is made.
  const writeHead = res.writeHead;
  res.writeHead = function (...args) {
    if (page.total !== null && res.statusCode < 400 && !res.headersSent) {
      const { limit, offset, total, counts } = page;
      res.setHeader('X-Paging', JSON.stringify({ limit, offset, total, ...(counts && { counts }) }));
    }
    return writeHead.apply(this, args);
  };
  return storage.run(page, () => next());
}

/** Positions of a keyword in the statement itself, not inside brackets. */
function topLevel(sql, keyword) {
  const found = [];
  let depth = 0;
  for (let i = 0; i < sql.length; i += 1) {
    if (sql[i] === '(') depth += 1;
    else if (sql[i] === ')') depth -= 1;
    else if (depth === 0 && (i === 0 || /\s/.test(sql[i - 1])) && keyword.test(sql.slice(i, i + 20))) found.push(i);
  }
  return found;
}

function splitOrderBy(sql) {
  const at = topLevel(sql, /^ORDER\s+BY\b/i).pop();
  if (at === undefined) throw new Error('A list query needs an ORDER BY');
  return { body: sql.slice(0, at).trimEnd(), orderBy: sql.slice(at).trim() };
}

function withStatusColumn(body, status) {
  const [from] = topLevel(body, /^FROM\b/i);
  return `${body.slice(0, from)}, ${status} AS list_status ${body.slice(from)}`;
}

const escapeLike = (value) => value.replace(/[\\%_]/g, '\\$&');

/**
 * Runs the query of a list. `text` must end in "WHERE ... ORDER BY ...", with
 * neither LIMIT nor OFFSET.
 *
 * key     unique column; keeps rows that share a date in the same order on every page
 * search  SQL expressions that page_search looks in
 * status  SQL expression that page_status filters on; also gives a count per status
 * limit, offset  apply when the request does not ask for a page
 */
async function listQuery(db, text, params = [], { key, search = [], status = null, limit = null, offset = 0 } = {}) {
  const { body, orderBy } = splitOrderBy(text);
  const order = key ? `${orderBy}, ${key} DESC` : orderBy;
  const page = storage.getStore();

  if (!page || page.total !== null) {
    if (limit === null) return db.query(`${body} ${order}`, params);
    return db.query(`${body} ${order} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);
  }

  const values = [...params];
  let filtered = body;
  if (page.search && search.length) {
    values.push(`%${escapeLike(page.search)}%`);
    filtered += ` AND (${search.map((expression) => `(${expression})::text ILIKE $${values.length}`).join(' OR ')})`;
  }
  if (page.status && status) {
    values.push(page.status);
    filtered += ` AND ${status} = $${values.length}`;
  }

  if (status) {
    // Counts cover every status, so the cards above a list stay put while it is filtered.
    const { rows } = await db.query(
      `SELECT list_status AS status, COUNT(*)::int AS count FROM (${withStatusColumn(body, status)}) counted GROUP BY 1`,
      params
    );
    page.counts = { all: 0 };
    for (const row of rows) {
      page.counts[row.status] = row.count;
      page.counts.all += row.count;
    }
  }
  if (filtered === body && page.counts) {
    page.total = page.counts.all;
  } else {
    const { rows } = await db.query(`SELECT COUNT(*)::int AS total FROM (${filtered}) counted`, values);
    page.total = rows[0].total;
  }
  return db.query(`${filtered} ${order} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, page.limit, page.offset]);
}

module.exports = { pageRequest, listQuery, splitOrderBy };
