ALTER TABLE taxonomy.rubric_updates ADD COLUMN manager_edits jsonb NOT NULL DEFAULT '{}'
  CHECK(jsonb_typeof(manager_edits)='object');
