-- Imported work always arrives complete. It never becomes dispatchable by the API queue.
ALTER TABLE enrichment.runs DROP CONSTRAINT research_origin,
  ADD CONSTRAINT research_origin CHECK (
    (origin='api' AND import_key IS NULL) OR
    (origin='codex_mcp' AND import_key IS NOT NULL AND length(import_key)=64
      AND block IN ('text','classification','specifications','media','fitment','relations')
      AND (language='ru' OR (block='text' AND language='uk'))
      AND status='completed' AND model='Codex (MCP)' AND prompt_version=0
      AND dispatched_at IS NULL AND usage IS NULL)
  );
