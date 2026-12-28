-- Deferring a card is an independent editorial decision. It leaves the
-- article identity, its revision and all approved facts unchanged.
CREATE TABLE catalog.part_deferrals (
  part_id uuid PRIMARY KEY REFERENCES catalog.parts(id) ON DELETE CASCADE,
  deferred_at timestamptz,
  deferred_by uuid REFERENCES staff.users(id) ON DELETE RESTRICT,
  reason text,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  CHECK (
    (deferred_at IS NULL AND deferred_by IS NULL AND reason IS NULL) OR
    (deferred_at IS NOT NULL AND deferred_by IS NOT NULL AND
      reason IS NOT NULL AND length(btrim(reason)) BETWEEN 1 AND 500)
  )
);
CREATE INDEX part_deferrals_active ON catalog.part_deferrals(part_id) WHERE deferred_at IS NOT NULL;

CREATE VIEW catalog.public_parts AS
  SELECT p.* FROM catalog.parts p
  WHERE NOT EXISTS (SELECT FROM catalog.part_deferrals d WHERE d.part_id=p.id AND d.deferred_at IS NOT NULL);

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT SELECT, INSERT, UPDATE ON catalog.part_deferrals TO partsmarket_app;
    GRANT SELECT ON catalog.public_parts TO partsmarket_app;
  END IF;
END $$;
