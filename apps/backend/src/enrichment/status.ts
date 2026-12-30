/** SQL fragments shared by history and the compact editor projections. */
export function parkedResearch(run:string) {
  return `(${run}.status='running' AND ${run}.dispatched_at IS NULL AND EXISTS(
    SELECT FROM catalog.part_deferrals d WHERE d.part_id=${run}.part_id AND d.deferred_at IS NOT NULL
      AND d.revision IS DISTINCT FROM ${run}.deferred_revision))`;
}

// The launch route still compares every requested input under locks. This
// projection checks the ownership, identity and revisions available to reads.
export function resumableResearch(run:string,actor:string) {
  return `coalesce(${parkedResearch(run)} AND ${run}.origin='api' AND ${run}.started_by=${actor}::uuid
    AND EXISTS(SELECT FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
      JOIN catalog.part_numbers n ON n.id=p.primary_number_id WHERE p.id=${run}.part_id
      AND p.brand_id=${run}.brand_id AND catalog.strict_key(b.name)=catalog.strict_key(${run}.brand)
      AND n.strict_key=catalog.strict_key(${run}.number))
    AND ${run}.prompt_version=CASE ${run}.block WHEN 'classification' THEN 15 WHEN 'fitment' THEN 10
      WHEN 'relations' THEN 16 WHEN 'media' THEN 13 WHEN 'text' THEN 14 WHEN 'translation' THEN 14
      WHEN 'locate' THEN 4 WHEN 'specifications' THEN 4 WHEN 'localization' THEN 2 END
    AND CASE ${run}.block
      WHEN 'locate' THEN EXISTS(SELECT FROM media.checked_items i WHERE i.id=${run}.diagram_id
        AND i.part_id=${run}.part_id AND i.revision=${run}.input_revision AND NOT i.stale)
        AND ${run}.target_revision IS NULL AND ${run}.phrase_token IS NULL
      WHEN 'translation' THEN ${run}.input_revision=(SELECT revision FROM content.part_texts t
        WHERE t.part_id=${run}.part_id AND t.language='ru') AND ${run}.target_revision=coalesce((SELECT revision FROM content.part_texts t
          WHERE t.part_id=${run}.part_id AND t.language='uk'),0) AND ${run}.diagram_id IS NULL AND ${run}.phrase_token IS NULL
      WHEN 'localization' THEN ${run}.phrase_token IS NOT NULL AND ${run}.diagram_id IS NULL
        AND ${run}.input_revision IS NULL AND ${run}.target_revision IS NULL
      ELSE ${run}.input_revision IS NULL AND ${run}.target_revision IS NULL AND ${run}.diagram_id IS NULL AND ${run}.phrase_token IS NULL END,false)`;
}
