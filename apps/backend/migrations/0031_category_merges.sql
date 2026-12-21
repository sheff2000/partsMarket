-- Reopen historical AI drafts against the surviving branch, without rewriting the research.
CREATE TABLE taxonomy.category_redirects (
  old_id uuid PRIMARY KEY,
  old_path text[] NOT NULL CHECK (cardinality(old_path)>0),
  category_id uuid NOT NULL REFERENCES taxonomy.categories(id) ON DELETE RESTRICT,
  merged_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (old_id<>category_id)
);
CREATE INDEX category_redirect_target ON taxonomy.category_redirects(category_id);
