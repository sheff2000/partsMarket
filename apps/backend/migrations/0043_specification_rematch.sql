-- A rematch creates revision 1. It has no previous value to point at.
ALTER TABLE specs.actions DROP CONSTRAINT actions_kind_check,
  ADD CHECK (kind IN ('stage','publish','revoke','restore','rollback','rematch'));
ALTER TABLE specs.action_items ALTER COLUMN revision_before DROP NOT NULL,
  ADD CONSTRAINT rematch_first_revision CHECK (
    CASE WHEN kind='rematch' THEN revision_before IS NULL AND revision_after=1
      AND evidence_level IS NOT NULL AND evidence_level='exact' AND run_id IS NOT NULL
    ELSE revision_before IS NOT NULL END);
