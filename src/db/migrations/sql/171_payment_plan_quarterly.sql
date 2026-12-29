BEGIN;

-- Payment plans can now be paid every quarter.
ALTER TABLE payment_plans DROP CONSTRAINT IF EXISTS payment_plans_frequency_check;
ALTER TABLE payment_plans ADD CONSTRAINT payment_plans_frequency_check
  CHECK (frequency IN ('weekly','biweekly','monthly','quarterly'));

COMMIT;
