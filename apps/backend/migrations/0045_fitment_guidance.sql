-- Per-source rationale and structured buyer checks are not vehicle attributes.
ALTER TABLE fitment.claims ADD COLUMN guidance jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(guidance)='object');
