ALTER TABLE enrichment.runs ADD COLUMN classification_refinement_started_at timestamptz;
ALTER TABLE enrichment.runs ADD CONSTRAINT classification_refinement_api_run CHECK (
  classification_refinement_started_at IS NULL OR
    (origin='api' AND block='classification' AND dispatched_at IS NOT NULL)
);
CREATE INDEX runs_classification_refinement_idx ON enrichment.runs(classification_refinement_started_at)
  WHERE classification_refinement_started_at IS NOT NULL;
