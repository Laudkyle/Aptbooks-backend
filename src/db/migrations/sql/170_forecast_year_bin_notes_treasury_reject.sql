BEGIN;

-- Columns that the forecast and bin forms already collect.

ALTER TABLE forecasts ADD COLUMN IF NOT EXISTS fiscal_year INTEGER;
ALTER TABLE warehouse_bins ADD COLUMN IF NOT EXISTS notes TEXT;

-- An approver can now turn down a treasury instruction and say why.
DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      ('payment_runs', ARRAY['draft','submitted','approved','rejected','executed','reversed','cancelled']),
      ('bank_transfers', ARRAY['draft','submitted','approved','rejected','posted','cancelled']),
      ('payment_approval_batches', ARRAY['draft','submitted','approved','rejected','cancelled'])
    ) AS t(table_name, statuses)
  LOOP
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I', target.table_name, target.table_name || '_status_check');
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (status = ANY (%L::text[]))', target.table_name, target.table_name || '_status_check', target.statuses);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS rejected_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL', target.table_name);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ', target.table_name);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS rejection_reason TEXT', target.table_name);
  END LOOP;
END $$;

-- Cash accounts that have no bank account record, such as petty cash, were
-- missing from the cash flow statement. They can be changed on the
-- "Cash flow setup" page.
INSERT INTO cash_flow_cash_accounts (organization_id, account_id, source)
SELECT a.organization_id, a.id, 'heuristic'
  FROM chart_of_accounts a
  JOIN account_types t ON t.id = a.account_type_id
 WHERE t.code = 'ASSET'
   AND a.name ~* '^(cash|bank|petty cash|cash (on|in|at) .*|undeposited funds)$'
ON CONFLICT DO NOTHING;

COMMIT;
