-- Created on the first authorized import only. This attribution identity can never sign in.
ALTER TABLE staff.users ADD COLUMN is_codex boolean NOT NULL DEFAULT false,
  ADD CHECK (NOT is_codex OR (status='disabled' AND login='partsmarket.codex' AND display_name='Codex (MCP)'));

ALTER TABLE enrichment.runs
  ADD COLUMN origin text NOT NULL DEFAULT 'api',
  ADD COLUMN import_key text UNIQUE,
  ADD CONSTRAINT research_origin CHECK (
    (origin='api' AND import_key IS NULL) OR
    (origin='codex_mcp' AND import_key IS NOT NULL AND length(import_key)=64
      AND block='specifications' AND status='completed' AND model='Codex (MCP)'
      AND prompt_version=0 AND dispatched_at IS NULL AND usage IS NULL)
  );
