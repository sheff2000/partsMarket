-- Keep daily API accounting independent of the optional snapshot records.
CREATE TABLE taxonomy.deleted_snapshot_api_usage (
  usage_day date PRIMARY KEY,
  requests bigint NOT NULL CHECK(requests>0)
);

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT DELETE ON taxonomy.snapshot_sources,taxonomy.snapshots,taxonomy.snapshot_sections,taxonomy.snapshot_inherited_sections TO partsmarket_app;
    GRANT SELECT,INSERT,UPDATE ON taxonomy.deleted_snapshot_api_usage TO partsmarket_app;
  END IF;
END $$;
