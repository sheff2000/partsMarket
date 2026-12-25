export const dailyResearchUsage=`SELECT ((SELECT count(*) FROM enrichment.runs WHERE origin='api' AND started_at>=date_trunc('day',now(),'Europe/Kyiv'))
  +(SELECT count(*) FROM taxonomy.snapshot_sections WHERE method='api' AND started_at>=date_trunc('day',now(),'Europe/Kyiv'))
  +(SELECT count(*) FROM taxonomy.rubric_updates WHERE method='api' AND started_at>=date_trunc('day',now(),'Europe/Kyiv')))::int AS used`;
