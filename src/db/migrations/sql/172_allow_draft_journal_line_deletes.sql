BEGIN;

-- Lines removed from a draft journal came back. Before a DELETE this function
-- returned NEW, which is empty there, so the database skipped the delete without
-- an error. It now returns OLD. Posted and voided journals stay locked.
CREATE OR REPLACE FUNCTION public.prevent_locked_journal_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  je_status TEXT;
BEGIN
  IF TG_TABLE_NAME = 'journal_entries' THEN

    -- Never allow deleting posted/voided journals
    IF TG_OP = 'DELETE' AND OLD.status IN ('posted','voided') THEN
      RAISE EXCEPTION 'Cannot delete journal_entries in status %', OLD.status
        USING ERRCODE = '55000';
    END IF;

    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;

    -- For UPDATE rules:
    IF TG_OP = 'UPDATE' THEN

      -- Once voided, never modify again
      IF OLD.status = 'voided' THEN
        RAISE EXCEPTION 'Cannot modify journal_entries in status voided'
          USING ERRCODE = '55000';
      END IF;

      -- If posted, allow ONLY posted -> voided, and only void fields may change
      IF OLD.status = 'posted' THEN
        IF NEW.status = 'voided' THEN
          -- Ensure all non-void fields remain identical
          IF NEW.organization_id = OLD.organization_id
             AND NEW.entry_no = OLD.entry_no
             AND NEW.journal_entry_type_id = OLD.journal_entry_type_id
             AND NEW.period_id = OLD.period_id
             AND NEW.entry_date = OLD.entry_date
             AND COALESCE(NEW.memo,'') = COALESCE(OLD.memo,'')
             AND COALESCE(NEW.posted_at, OLD.posted_at) = OLD.posted_at
             AND COALESCE(NEW.posted_by, OLD.posted_by) = OLD.posted_by
             AND COALESCE(NEW.idempotency_key,'') = COALESCE(OLD.idempotency_key,'')
             AND NEW.created_at = OLD.created_at
          THEN
            -- Allowed changes: voided_at, voided_by, void_reason, status, updated_at
            RETURN NEW;
          END IF;

          RAISE EXCEPTION 'Invalid modification to posted journal;only void fields may change'
            USING ERRCODE = '55000';
        END IF;

        -- Any other update on posted journals is blocked
        RAISE EXCEPTION 'Cannot modify journal_entries in status posted'
          USING ERRCODE = '55000';
      END IF;

      -- If draft, allow normal updates (posting is draft->posted and is allowed)
      RETURN NEW;
    END IF;

    -- For INSERT just allow
    RETURN NEW;
  END IF;

  -- journal_entry_lines: block UPDATE/DELETE if parent journal posted/voided
  IF TG_TABLE_NAME = 'journal_entry_lines' THEN
    SELECT status INTO je_status FROM journal_entries
      WHERE id = COALESCE(OLD.journal_entry_id, NEW.journal_entry_id);

    IF je_status IN ('posted','voided') THEN
      RAISE EXCEPTION 'Cannot modify journal_entry_lines for journal in status %', je_status
        USING ERRCODE = '55000';
    END IF;

    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$function$;

COMMIT;
