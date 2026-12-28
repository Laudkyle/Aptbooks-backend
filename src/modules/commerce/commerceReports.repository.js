const { pool } = require('../../db/pool');

// Read-only sales reports. commerce.service normalises the query and the response.
async function dailySalesReport({ orgId, query = {} }) {
  const from = query.from || new Date().toISOString().slice(0,10); const to = query.to || from;
  const { rows } = await pool.query(
    `SELECT sale_date, COUNT(*)::int sale_count, COALESCE(SUM(subtotal_amount),0)::text subtotal, COALESCE(SUM(discount_amount),0)::text discounts, COALESCE(SUM(tax_amount),0)::text tax, COALESCE(SUM(total_amount),0)::text total, COALESCE(SUM(cogs_amount),0)::text cogs, COALESCE(SUM(total_amount-cogs_amount),0)::text gross_margin
       FROM pos_sales WHERE organization_id=$1 AND sale_date BETWEEN $2 AND $3 AND status NOT IN ('voided') GROUP BY sale_date ORDER BY sale_date`, [orgId, from, to]);
  return { from, to, data: rows };
}

async function productSalesReport({ orgId, query = {} }) {
  const from = query.from || '1900-01-01'; const to = query.to || '2999-12-31';
  const { rows } = await pool.query(
    `SELECT i.sku, i.name, COALESCE(SUM(l.quantity),0)::text quantity, COALESCE(SUM(l.total_amount),0)::text sales, COALESCE(SUM(l.cogs_amount),0)::text cogs, COALESCE(SUM(l.total_amount-l.cogs_amount),0)::text gross_margin
       FROM pos_sale_lines l JOIN pos_sales s ON s.id=l.sale_id JOIN inventory_items i ON i.id=l.item_id
      WHERE l.organization_id=$1 AND s.sale_date BETWEEN $2 AND $3 AND s.status NOT IN ('voided')
      GROUP BY i.sku, i.name ORDER BY SUM(l.total_amount) DESC LIMIT 200`, [orgId, from, to]);
  return { from, to, data: rows };
}

async function paymentReconciliationReport({ orgId, query = {} }) {
  const from = query.from || '1900-01-01'; const to = query.to || '2999-12-31';
  const { rows } = await pool.query(
    `SELECT pm.code, pm.name, COUNT(*)::int payment_count, COALESCE(SUM(p.amount),0)::text amount
       FROM pos_sale_payments p JOIN pos_sales s ON s.id=p.sale_id JOIN payment_methods pm ON pm.id=p.payment_method_id
      WHERE p.organization_id=$1 AND s.sale_date BETWEEN $2 AND $3 AND p.status='captured'
      GROUP BY pm.code, pm.name ORDER BY pm.code`, [orgId, from, to]);
  return { from, to, data: rows };
}

async function taxSummaryReport({ orgId, query = {} }) {
  const from = query.from || '1900-01-01'; const to = query.to || '2999-12-31';
  const { rows } = await pool.query(
    `SELECT COALESCE(tc.code, tle.metadata->>'taxCode') AS tax_code,
            COALESCE(tc.name, tle.metadata->>'taxName') AS tax_name,
            tle.tax_rate::text AS rate,
            COALESCE(tle.tax_type,tc.tax_type) AS tax_type,
            COALESCE(tle.box_code,tc.box_code) AS box_code,
            COALESCE(tle.metadata->>'reportingGroup',tc.reporting_group) AS reporting_group,
            COALESCE(SUM(tle.taxable_amount * tle.sign_factor),0)::text AS taxable_amount,
            COALESCE(SUM(tle.tax_amount * tle.sign_factor),0)::text AS tax_amount
       FROM tax_ledger_entries tle
       LEFT JOIN tax_codes tc ON tc.id=tle.tax_code_id
      WHERE tle.organization_id=$1
        AND tle.document_date BETWEEN $2::date AND $3::date
        AND (
          (tle.source_type='pos_sale' AND EXISTS (
            SELECT 1 FROM pos_sales s WHERE s.organization_id=tle.organization_id AND s.id=tle.source_id
              AND s.status IN ('completed','posted','partially_returned','returned','partially_refunded','refunded')
          )) OR
          (tle.source_type='pos_return' AND EXISTS (
            SELECT 1 FROM pos_return_authorizations r WHERE r.organization_id=tle.organization_id AND r.id=tle.source_id AND r.status='received'
          ))
        )
      GROUP BY 1, 2, tle.tax_rate, 4, 5, 6
      ORDER BY tax_code`, [orgId, from, to]);
  return { from, to, data: rows };
}

async function categorySalesReport({ orgId, query = {} }) {
  const from = query.from || '1900-01-01'; const to = query.to || '2999-12-31';
  const { rows } = await pool.query(`SELECT COALESCE(c.name,'Uncategorised') AS category, COALESCE(SUM(l.quantity),0)::text quantity, COALESCE(SUM(l.total_amount),0)::text sales FROM pos_sale_lines l JOIN pos_sales s ON s.id=l.sale_id JOIN inventory_items i ON i.id=l.item_id LEFT JOIN item_categories c ON c.id=i.category_id WHERE l.organization_id=$1 AND s.sale_date BETWEEN $2 AND $3 AND s.status NOT IN ('voided') GROUP BY c.name ORDER BY SUM(l.total_amount) DESC`, [orgId, from, to]);
  return { from, to, data: rows };
}

async function grossMarginReport(args) { return productSalesReport(args); }

async function refundsReturnsReport({ orgId, query = {} }) {
  const { rows } = await pool.query(`SELECT s.sale_no, r.amount::text, r.status, r.reason, r.created_at FROM pos_refunds r JOIN pos_sales s ON s.id=r.sale_id WHERE r.organization_id=$1 ORDER BY r.created_at DESC LIMIT 200`, [orgId]);
  return { data: rows };
}

async function discountsReport({ orgId, query = {} }) {
  const from = query.from || '1900-01-01'; const to = query.to || '2999-12-31';
  const { rows } = await pool.query(`SELECT sale_date, COUNT(*)::int sale_count, COALESCE(SUM(discount_amount),0)::text discount_amount FROM pos_sales WHERE organization_id=$1 AND sale_date BETWEEN $2 AND $3 AND discount_amount > 0 GROUP BY sale_date ORDER BY sale_date`, [orgId, from, to]);
  return { from, to, data: rows };
}

async function customerSalesReport({ orgId, query = {} }) {
  const { rows } = await pool.query(`SELECT bp.name AS customer_name, COUNT(s.id)::int sale_count, COALESCE(SUM(s.total_amount),0)::text total_sales FROM pos_sales s LEFT JOIN business_partners bp ON bp.id=s.customer_id WHERE s.organization_id=$1 GROUP BY bp.name ORDER BY SUM(s.total_amount) DESC LIMIT 200`, [orgId]);
  return { data: rows };
}

async function ecommerceOrdersReport({ orgId, query = {} }) {
  const { rows } = await pool.query(`SELECT status, COUNT(*)::int order_count, COALESCE(SUM(total_amount),0)::text total_amount FROM commerce_orders WHERE organization_id=$1 GROUP BY status ORDER BY status`, [orgId]);
  return { data: rows };
}

module.exports = {
  dailySalesReport,
  productSalesReport,
  paymentReconciliationReport,
  taxSummaryReport,
  categorySalesReport,
  grossMarginReport,
  refundsReturnsReport,
  discountsReport,
  customerSalesReport,
  ecommerceOrdersReport,
};
