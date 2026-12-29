BEGIN;

-- Lists are read page by page, newest first, so the order of each list and the
-- columns it joins on need an index.

-- Journals: by period, by date, and account activity.
CREATE INDEX IF NOT EXISTS idx_journal_entries_org_period_date ON journal_entries(organization_id, period_id, entry_date DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_journal_entries_org_date ON journal_entries(organization_id, entry_date DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_journal_lines_account ON journal_entry_lines(account_id, journal_entry_id);

-- Invoices and bills without a status filter.
CREATE INDEX IF NOT EXISTS idx_invoices_org_date ON invoices(organization_id, invoice_date DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bills_org_date ON bills(organization_id, bill_date DESC, created_at DESC);

COMMIT;
