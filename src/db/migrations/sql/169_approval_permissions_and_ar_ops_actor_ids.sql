BEGIN;

-- Approving gets its own permission in these modules. Every role that can already
-- manage (and so approve) today is granted it, so nobody loses access.
INSERT INTO permissions (code, description) VALUES
  ('writeoffs.approve', 'Approve or reject write-offs'),
  ('hr.leave.approve', 'Approve or reject leave requests'),
  ('hr.payroll.approve', 'Approve or reject payroll runs'),
  ('reporting.budgets.approve', 'Approve or reject budget versions'),
  ('reporting.forecasts.approve', 'Approve or reject forecast versions')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT rp.role_id, approve.id
FROM (VALUES
  ('writeoffs.manage', 'writeoffs.approve'),
  ('hr.leave.manage', 'hr.leave.approve'),
  ('hr.payroll.manage', 'hr.payroll.approve'),
  ('reporting.budgets.manage', 'reporting.budgets.approve'),
  ('reporting.forecasts.manage', 'reporting.forecasts.approve')
) AS pair(manage_code, approve_code)
JOIN permissions manage ON manage.code = pair.manage_code
JOIN permissions approve ON approve.code = pair.approve_code
JOIN role_permissions rp ON rp.permission_id = manage.id
ON CONFLICT DO NOTHING;

-- User ids are UUIDs, but these columns were created as BIGINT, so every insert that
-- recorded who created the row failed. No BIGINT value here can be a user id.
DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['collections_cases','disputes','dunning_runs','payment_plans','writeoffs']
  LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='public' AND table_name=target AND column_name='created_by' AND data_type='bigint'
    ) THEN
      EXECUTE format('ALTER TABLE public.%I ALTER COLUMN created_by TYPE uuid USING NULL::uuid', target);
    END IF;
  END LOOP;
END $$;

COMMIT;
