ALTER TABLE enrichment.settings
  DROP CONSTRAINT settings_daily_limit_check,
  ALTER COLUMN daily_limit TYPE bigint,
  ADD CONSTRAINT settings_daily_limit_positive CHECK (daily_limit > 0);
