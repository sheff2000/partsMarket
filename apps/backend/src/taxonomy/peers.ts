// Compare terminology, never use another article as evidence. Count a part only once
// even if it shares several categories, and prefer the more specific type match.
// Parameters are part ID, suggested type and suggested categories. Saved choices win.
export const relatedParts = `WITH selected AS (
    SELECT coalesce((SELECT type_id FROM taxonomy.part_type_assignments WHERE part_id=$1),$2::uuid) AS type_id
  ), categories AS (
    SELECT category_id FROM taxonomy.part_categories WHERE part_id=$1
    UNION ALL SELECT unnest($3::uuid[]) WHERE NOT EXISTS(SELECT FROM taxonomy.part_categories WHERE part_id=$1)
  ), peers AS (
    SELECT part_id,bool_or(by_type) AS by_type FROM (
      SELECT b.part_id,true AS by_type FROM selected JOIN taxonomy.part_type_assignments b USING(type_id)
      UNION ALL
      SELECT b.part_id,false FROM categories JOIN taxonomy.part_categories b USING(category_id)
    ) matches WHERE part_id<>$1
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=matches.part_id AND d.deferred_at IS NOT NULL)
    GROUP BY part_id
  )`;
