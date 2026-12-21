-- Only reviewed wording goes into the dictionary. Model proposals remain in the run history.
CREATE TABLE content.card_translations (
  phrase_key text PRIMARY KEY CHECK (phrase_key ~ '^[0-9a-f]{64}$'),
  part_id uuid REFERENCES catalog.parts(id) ON DELETE CASCADE,
  context text NOT NULL,
  source text NOT NULL CHECK (length(source)>0),
  value text NOT NULL CHECK (length(value)<=2400),
  revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
  updated_by uuid NOT NULL REFERENCES staff.users(id),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX card_translations_part ON content.card_translations(part_id) WHERE part_id IS NOT NULL;
ALTER TABLE enrichment.runs DROP CONSTRAINT runs_block_check,
  ADD CHECK(block IN ('classification','text','translation','specifications','media','fitment','relations','locate','localization')),
  ADD COLUMN phrase_token text,
  ADD CHECK ((block='localization')=(phrase_token IS NOT NULL));
CREATE INDEX card_localization_history ON enrichment.runs(part_id,started_at DESC)
  WHERE block='localization';
