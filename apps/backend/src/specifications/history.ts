import type pg from 'pg';

// Only the saved revision of each source can explain a historical value.
// In particular, never substitute the current page for a missing MVP revision.
export async function valueHistory(c:pg.PoolClient,part:string,parameter:string,before?:string) {
  const available=(await c.query("SELECT to_regclass('specs.value_versions') IS NOT NULL AS ready")).rows[0].ready;
  if(!available) return {available:false,versions:[],next:null};
  const {rows}=await c.query(`SELECT v.revision,v.method,v.action,v.changed_at,u.display_name AS author,
    v.run_id,v.batch_id,v.snapshot->>'state' AS state,v.snapshot->>'value' AS value,
    v.snapshot->>'note' AS note,v.snapshot->>'brand_name' AS brand,v.snapshot->>'number' AS number,
    v.snapshot->>'reviewed_at' AS reviewed_at,
    ARRAY(SELECT jsonb_build_object('id',l.source_id,'revision',l.source_revision::text,
      'available',s.revision IS NOT NULL,'url',s.snapshot->>'url','name',s.snapshot->>'source_name',
      'findings',s.snapshot->>'findings','decision',s.snapshot->>'decision',
      'current',l.source_revision=now.revision)
      FROM specs.version_sources l JOIN evidence.part_sources now ON now.id=l.source_id
      LEFT JOIN evidence.source_versions s ON s.part_id=l.part_id AND s.source_id=l.source_id
        AND s.revision=l.source_revision
      WHERE l.part_id=v.part_id AND l.parameter_id=v.parameter_id AND l.value_revision=v.revision
      ORDER BY l.source_id) AS sources
    FROM specs.value_versions v JOIN staff.users u ON u.id=v.actor_id
    WHERE v.part_id=$1 AND v.parameter_id=$2 AND ($3::bigint IS NULL OR v.revision<$3)
    ORDER BY v.revision DESC LIMIT 21`,[part,parameter,before]);
  return {available:true,versions:rows.slice(0,20),next:rows.length>20?rows[19]!.revision:null};
}
