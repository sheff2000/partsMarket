-- Record the stock policy and its effect on each completed import.
-- NULL means the import predates this feature.
ALTER TABLE supply.imports
  ADD COLUMN reset_missing_stock boolean,
  ADD COLUMN zeroed_stock_rows integer NOT NULL DEFAULT 0 CHECK (zeroed_stock_rows >= 0);
