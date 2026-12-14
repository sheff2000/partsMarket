-- Keep the exact application Unicode normalization beside staged source values.
-- PostgreSQL upper() can differ from JavaScript (e.g. German sharp S).
ALTER TABLE supply.import_rows ADD COLUMN article_search text;
