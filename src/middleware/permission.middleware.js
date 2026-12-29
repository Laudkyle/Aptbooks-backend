const { pool } = require("../db/pool");
const { AppError } = require("../shared/errors/AppError");

/**
 * "Manage" includes "read": someone who may change a kind of record may also open it.
 * Returns the codes that satisfy a requirement, e.g. partners.read or partners.manage.
 */
function acceptedCodes(permissionCodes) {
  const codes = new Set();
  for (const code of permissionCodes || []) {
    if (!code) continue;
    codes.add(code);
    if (code.endsWith(".read")) codes.add(code.replace(/\.read$/, ".manage"));
  }
  return [...codes];
}

/**
 * Pages that record one kind of thing have to offer lists of another: a bill form
 * needs the accounts, a leave form needs the periods. Each entry names the work
 * (permission prefixes) for which the list may be read. This opens the list
 * only; the module's own pages and every change keep their normal permission.
 */
const LOOKUP_ACCESS = {
  "accounting.coa.read": ["accounting.", "assets.", "banking.", "commerce.catalog.", "compliance.", "hr.payroll.", "hr.benefits.", "hr.statutory.", "inventory.", "partners.", "payment_config.", "pos.setup.", "reporting.", "tax.", "transactions.", "writeoffs."],
  "accounting.period.read": ["accounting.", "assets.", "banking.", "collections.", "commerce.", "compliance.", "disputes.", "hr.", "inventory.", "payment_plans.", "pos.", "reporting.", "tax.", "transactions.", "writeoffs."],
  "partners.read": ["assets.", "banking.", "collections.", "commerce.", "compliance.", "disputes.", "inventory.", "payment_plans.", "pos.", "reporting.ar.", "reporting.ap.", "tax.", "taxforms.", "transactions.", "writeoffs."],
  "tax.read": ["assets.", "commerce.", "inventory.", "partners.", "pos.", "transactions."],
  "users.read": ["approvals.", "assets.", "banking.", "collections.", "commerce.", "disputes.", "hr.", "inventory.", "pos.", "reporting.", "transactions."],
  "transactions.invoice.read": ["collections.", "disputes.", "payment_plans.", "writeoffs."],
  "transactions.bill.read": ["disputes.", "payment_plans.", "writeoffs."],
  "inventory.warehouses.read": ["commerce.", "inventory.", "pos.", "transactions."],
  "inventory.items.read": ["commerce.", "inventory.", "pos.", "transactions."],
  "banking.accounts.read": ["banking.", "hr.payroll.", "tax.", "transactions."],
  "assets.fixed_assets.read": ["assets.", "compliance.", "tax."]
};

/** Guard for a plain list endpoint that other modules' forms choose from. */
function requireLookupPermission(permissionCode) {
  const prefixes = LOOKUP_ACCESS[permissionCode];
  if (!prefixes) throw new Error(`No lookup access is defined for ${permissionCode}`);
  return requireAnyPermission([permissionCode], prefixes);
}

function requirePermission(permissionCode) {
  return requireAnyPermission([permissionCode]);
}

function requireAnyPermission(permissionCodes, prefixes = []) {
  const codes = acceptedCodes(permissionCodes);
  const patterns = prefixes.map((prefix) => `${prefix.replace(/_/g, "\\_")}%`);
  const guard = async (req, _res, next) => {
    if (!req.user) return next(new AppError(401, "Unauthenticated"));
    if (!codes.length) return next(new AppError(403, "Forbidden"));
    const { id: userId, organization_id: orgId } = req.user;

    // Read with the sign-in check of this same request.
    if (Array.isArray(req.permissionCodes)) {
      const allowed = req.permissionCodes.some((code) => codes.includes(code) || prefixes.some((prefix) => code.startsWith(prefix)));
      return next(allowed ? undefined : new AppError(403, "Forbidden"));
    }

    try {
      const { rows } = await pool.query(
        `
        SELECT 1
        FROM user_roles ur
        JOIN roles r ON r.id = ur.role_id
        JOIN role_permissions rp ON rp.role_id = r.id
        JOIN permissions p ON p.id = rp.permission_id
        WHERE ur.user_id=$1 AND r.organization_id=$2 AND (p.code = ANY($3::text[]) OR p.code LIKE ANY($4::text[]))
        LIMIT 1
        `,
        [userId, orgId, codes, patterns]
      );

      if (!rows.length) return next(new AppError(403, "Forbidden"));
      next();
    } catch (err) {
      next(err);
    }
  };
  guard.permissionCodes = codes; // read when the API description is generated
  return guard;
}

module.exports = { requirePermission, requireLookupPermission, requireAnyPermission, LOOKUP_ACCESS, acceptedCodes };
