// The same figure as reporting_ar_open_items, worked out for the listed invoices only.
const invoiceOutstanding = `CASE WHEN i.status IN ('issued','paid') THEN
              COALESCE(i.net_settlement_total, i.total)
              - COALESCE((SELECT SUM(cra.amount_applied + COALESCE(cra.discount_taken,0)) FROM customer_receipt_allocations cra
                  JOIN customer_receipts cr ON cr.id=cra.customer_receipt_id AND cr.status='posted' WHERE cra.invoice_id=i.id),0)
              - COALESCE((SELECT SUM(cna.amount_applied) FROM credit_note_applications cna
                  JOIN credit_notes cn ON cn.id=cna.credit_note_id AND cn.status='issued' WHERE cna.organization_id=i.organization_id AND cna.invoice_id=i.id),0)
              - COALESCE((SELECT SUM(w.amount) FROM writeoffs w WHERE w.organization_id=i.organization_id AND w.entity_type='invoice' AND w.status='posted' AND w.entity_id=i.id),0)
            END`;

// The same figure as reporting_ap_open_items, worked out for the listed bills only.
const billOutstanding = `CASE WHEN b.status IN ('issued','paid') THEN
              COALESCE(b.net_settlement_total, b.total)
              - COALESCE((SELECT SUM(vpa.amount_applied + COALESCE(vpa.discount_taken,0) + COALESCE(vpa.vat_withholding_applied,0)) FROM vendor_payment_allocations vpa
                  JOIN vendor_payments vp ON vp.id=vpa.vendor_payment_id AND vp.status='posted' WHERE vpa.bill_id=b.id),0)
              - COALESCE((SELECT SUM(dna.amount_applied) FROM debit_note_applications dna
                  JOIN debit_notes dn ON dn.id=dna.debit_note_id AND dn.status='issued' WHERE dna.organization_id=b.organization_id AND dna.bill_id=b.id),0)
              - COALESCE((SELECT SUM(w.amount) FROM writeoffs w WHERE w.organization_id=b.organization_id AND w.entity_type='bill' AND w.status='posted' AND w.entity_id=b.id),0)
            END`;

module.exports = { invoiceOutstanding, billOutstanding };
