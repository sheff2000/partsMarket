import type pg from 'pg';

export const schemeReviewRule='scheme-review-v1';
type Scope='site'|'page'|'upload';
type Identity='exact'|'weak'|'missing'|'mismatch';
type Status='confirmed'|'candidate'|'review'|'protected';
type Decision='pending'|'reference'|'exact'|'rejected';
type Rights='unknown'|'allowed'|'denied';
type SchemeKey={
  group_key:string; origin:string; title:string; code:string; configuration:string;
};
export type SchemeRow={
  id:string;part_id:string;brand:string;number:string;revision:string;
  kind:'diagram'|'crop';caption:string;note:string;decision:Decision;rights:Rights;has_file:boolean;
  position_id:string|null;stale:boolean;source_id:string|null;url:string|null;
  source_revision:string|null;current_revision:string|null;source_hidden:boolean;
  source_name:string|null;
  page_brand:string|null;page_number:string|null;page_origin:string|null;page_findings:string|null;page_identity:Identity;
  run_id:string|null;run_current:boolean;run_dismissed:boolean;metadata_matches:boolean;
  group_name:string;group_key:string;title:string;code:string;configuration:string;callout:string;
};
type Scheme = {
  group_name:string;title:string;code:string;configuration:string;callout:string;
  scope:Scope|null;origin:string|null;complete:boolean;full_key:boolean;
};
export type SchemeAssessment={
  id:string;part_id:string;brand:string;number:string;revision:string;
  kind:SchemeRow['kind'];caption:string;note:string;decision:Decision;rights:Rights;has_file:boolean;
  position_id:string|null;
  source:{
    id:string|null;url:string|null;name:string|null;revision:string|null;current_revision:string|null;
    identity:Identity;brand:string|null;number:string|null;origin:string|null;findings:string|null;hidden:boolean;
  };
  scheme:Scheme;
  match:{diagram_id:string;position_id:string|null}|null;
  status:Status;
  reasons:string[];
};
export type ConfirmedScheme = SchemeKey & {id:string;group_name:string};
type ConfirmedPart={part_id:string;brand:string;number:string};
export type KnownPosition={
  id:string;diagram_id:string;callout:string;part_id:string|null;brand:string|null;number:string|null;
};
type SchemePosition={callout:string;position_id:string|null;item_ids:string[];confirmed_parts:ConfirmedPart[]};
export type SchemeGroup={
  key:string;group_name:string;title:string;code:string;configuration:string;scope:Scope;origin:string;
  diagram_id:string|null;item_ids:string[];positions:SchemePosition[];
};

// Keep the identity calculation in sync with position() in media/routes.ts.
// Without both catalog code and configuration, separate source pages cannot
// identify the same diagram. An uploaded image identifies only itself.
export function describeScheme(row:Pick<SchemeRow,'id'|'url'|'group_name'|'title'|'code'|'configuration'|'callout'>):Scheme {
  const {group_name,title,code,configuration,callout}=row;
  let origin:string|null=null,scope:Scope|null=null;
  if(row.url) {
    try {
      const page=new URL(row.url);
      if(['http:','https:'].includes(page.protocol) && !page.username && !page.password) {
        scope=code.trim() && configuration.trim()?'site':'page';
        origin=scope==='site'?page.origin:row.url;
      }
    } catch { /* Malformed source URLs need review. */ }
  } else {
    scope='upload';
    origin='upload:'+row.id;
  }
  const complete=!!(origin && group_name.trim() && title.trim() && callout.trim());
  return {group_name,title,code,configuration,callout,origin,scope,complete,
    full_key:complete && scope==='site'};
}

function keyOf(scheme:SchemeKey) {
  return JSON.stringify([scheme.group_key,scheme.origin,scheme.title,scheme.code,scheme.configuration]);
}

function schemeKey(row:SchemeRow,scheme:Scheme):SchemeKey|null {
  if(!scheme.complete || !scheme.origin || !row.group_key) return null;
  return {group_key:row.group_key,origin:scheme.origin,title:scheme.title,
    code:scheme.code,configuration:scheme.configuration};
}

function reviewState(row:SchemeRow,scheme:Scheme):{status:Status;reasons:string[]} {
  const reasons:string[]=[];
  if(row.stale) reasons.push('stale');
  if(row.source_hidden) reasons.push('hidden_source');
  if(row.run_dismissed) reasons.push('dismissed');
  if(row.decision==='rejected') reasons.push('rejected');
  if(row.decision==='reference') reasons.push('reference');
  if(!scheme.complete) reasons.push('incomplete');
  if(!row.has_file) reasons.push('no_file');
  if(row.page_identity!=='exact') reasons.push('page_'+row.page_identity);
  if(!row.run_id) reasons.push('manual');
  else {
    if(!row.run_current) reasons.push('run_changed');
    if(!row.metadata_matches) reasons.push('edited_metadata');
  }
  // A previously confirmed exact position remains effective while the
  // evidence is current, even if its source is hidden in the photo picker.
  if(!row.stale && row.decision==='exact' && row.position_id)
    return {status:'confirmed',reasons};
  if(row.stale || row.source_hidden || row.run_dismissed || row.decision==='rejected' || row.decision==='reference')
    return {status:'protected',reasons};
  if(!scheme.complete || row.page_identity!=='exact' || !row.run_current || !row.metadata_matches)
    return {status:'review',reasons};
  // This is merely a position prepared for a manager's check. It never
  // approves an image, changes image rights, or confirms an assembly link.
  return {status:'candidate',reasons};
}

export function assessSchemeRows(rows:SchemeRow[],existing:ConfirmedScheme[],positions:KnownPosition[],partCount:number) {
  const descriptions=new Map(existing.map(d=>[keyOf(d),d]));
  const byDiagram=new Map<string,Map<string,SchemePosition>>();
  for(const pos of positions) {
    let members=byDiagram.get(pos.diagram_id);
    if(!members) {members=new Map();byDiagram.set(pos.diagram_id,members);}
    let entry=members.get(pos.callout);
    if(!entry) {
      entry={callout:pos.callout,position_id:pos.id,item_ids:[],confirmed_parts:[]};
      members.set(pos.callout,entry);
    }
    if(pos.part_id && pos.brand!==null && pos.number!==null &&
       !entry.confirmed_parts.some(part=>part.part_id===pos.part_id)) {
      entry.confirmed_parts.push({part_id:pos.part_id,brand:pos.brand,number:pos.number});
    }
  }

  const groups=new Map<string,SchemeGroup>();
  const items:SchemeAssessment[]=rows.map(row=>{
    const scheme=describeScheme(row);
    const key=schemeKey(row,scheme),serialized=key?keyOf(key):null;
    const existingDiagram=serialized?descriptions.get(serialized):undefined;
    const known=existingDiagram?byDiagram.get(existingDiagram.id):undefined;
    const knownPosition=known?.get(row.callout);
    const state=reviewState(row,scheme);
    if(state.status==='confirmed' && row.position_id!==knownPosition?.position_id) {
      state.status='review';
      state.reasons.push('position_changed');
    }
    const match=existingDiagram?{diagram_id:existingDiagram.id,position_id:knownPosition?.position_id??null}:null;
    if(serialized && scheme.origin && scheme.scope && state.status!=='protected' &&
        (row.page_identity!=='mismatch' || state.status==='confirmed')) {
      let group=groups.get(serialized);
      if(!group) {
        // Only verified, non-stale positions from a real diagram are brought
        // in from outside the selected parts. A shared draft remains a draft.
        const confirmed=[...(known?.values()??[])].filter(pos=>pos.confirmed_parts.length).map(pos=>({
          ...pos,item_ids:[],confirmed_parts:[...pos.confirmed_parts],
        }));
        group={key:serialized,group_name:existingDiagram?.group_name??row.group_name,
          title:row.title,code:row.code,configuration:row.configuration,scope:scheme.scope,origin:scheme.origin,
          diagram_id:existingDiagram?.id??null,item_ids:[],positions:confirmed};
        groups.set(serialized,group);
      }
      group.item_ids.push(row.id);
      let position=group.positions.find(pos=>pos.callout===row.callout);
      if(!position) {
        position={callout:row.callout,position_id:knownPosition?.position_id??null,item_ids:[],confirmed_parts:[]};
        group.positions.push(position);
      }
      position.item_ids.push(row.id);
    }

    return {id:row.id,part_id:row.part_id,brand:row.brand,number:row.number,revision:row.revision,
      kind:row.kind,caption:row.caption,note:row.note,decision:row.decision,rights:row.rights,has_file:row.has_file,
      position_id:row.position_id,source:{id:row.source_id,url:row.url,name:row.source_name,
        revision:row.source_revision,current_revision:row.current_revision,identity:row.page_identity,
        brand:row.page_brand,number:row.page_number,origin:row.page_origin,findings:row.page_findings,hidden:row.source_hidden},
      scheme,match,...state};
  });
  const result=[...groups.values()];
  for(const group of result) group.positions.sort((a,b)=>a.callout.localeCompare(b.callout) || (a.callout<b.callout?-1:a.callout>b.callout?1:0));
  const summary={
    parts:partCount,items:items.length,
    confirmed:items.filter(item=>item.status==='confirmed').length,
    candidates:items.filter(item=>item.status==='candidate').length,
    review:items.filter(item=>item.status==='review').length,
    protected:items.filter(item=>item.status==='protected').length,
    with_file:items.filter(item=>item.has_file).length,
    without_file:items.filter(item=>!item.has_file).length,
    complete:items.filter(item=>item.scheme.complete).length,
    full_keys:items.filter(item=>item.scheme.full_key).length,
    groups:result.length,grouped_positions:result.reduce((n,group)=>n+group.positions.length,0),
    matched_diagrams:items.filter(item=>item.match?.diagram_id).length,
    matched_positions:items.filter(item=>item.match?.position_id).length,
  };
  return {rule:schemeReviewRule,summary,items,groups:result};
}

export async function assessSchemeParts(c:pg.PoolClient,ids:string[]) {
  if(ids.length>100) throw new RangeError('Too many parts');
  const selected=[...new Set(ids)];
  const rows=(await c.query<SchemeRow>(`SELECT i.id,i.part_id,b.name AS brand,n.number,i.revision,i.kind,i.caption,i.note,
      i.decision,i.rights,i.file_digest IS NOT NULL AS has_file,i.position_id,i.stale,
      i.source_id,i.url,i.source_revision,i.current_revision,coalesce(v.hidden,false) AS source_hidden,i.source_name,
      page.brand AS page_brand,page.number AS page_number,page.origin AS page_origin,page.findings AS page_findings,
      CASE
        WHEN page.url IS NULL OR coalesce(trim(page.brand),'')='' OR coalesce(trim(page.number),'')='' THEN 'missing'
        WHEN catalog.strict_key(page.brand)<>catalog.strict_key(b.name) OR NOT EXISTS(
          SELECT FROM catalog.part_numbers pn WHERE pn.part_id=i.part_id
            AND pn.strict_key=catalog.strict_key(page.number)) THEN 'mismatch'
        WHEN page.origin IN ('manufacturer','catalog','dealer') AND length(trim(page.findings))>0 THEN 'exact'
        ELSE 'weak'
      END AS page_identity,
      i.run_id,coalesce(r.status='completed' AND r.block='media' AND r.brand_id=p.brand_id
        AND catalog.strict_key(r.brand)=catalog.strict_key(b.name)
        AND catalog.strict_key(r.number)=n.strict_key,false) AS run_current,
      r.dismissed_at IS NOT NULL AS run_dismissed,
      EXISTS(SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.result->'materials')='array'
        THEN r.result->'materials' ELSE '[]' END) material
        WHERE material->>'source_url'=i.url AND material->>'kind'=i.kind
          AND coalesce(material->>'caption','')=i.caption AND coalesce(material->>'view','')=i.view
          AND coalesce(material->>'note','')=i.note
          AND coalesce(material->>'group_name','')=i.group_name AND coalesce(material->>'title','')=i.title
          AND coalesce(material->>'code','')=i.code AND coalesce(material->>'configuration','')=i.configuration
          AND coalesce(material->>'callout','')=i.callout) AS metadata_matches,
      i.group_name,catalog.strict_key(i.group_name) AS group_key,i.title,i.code,i.configuration,i.callout
    FROM media.checked_items i JOIN catalog.parts p ON p.id=i.part_id
    JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    LEFT JOIN enrichment.runs r ON r.id=i.run_id AND r.part_id=i.part_id
    LEFT JOIN media.source_visibility v ON v.part_id=i.part_id AND v.source_id=i.source_id
    LEFT JOIN LATERAL (SELECT src->>'url' AS url,src->>'brand' AS brand,src->>'number' AS number,
        src->>'origin' AS origin,src->>'findings' AS findings
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.result->'sources')='array'
        THEN r.result->'sources' ELSE '[]' END) src WHERE src->>'url'=i.url LIMIT 1) page ON true
    WHERE i.part_id=ANY($1::uuid[]) AND i.kind IN ('diagram','crop') ORDER BY i.part_id,i.id`,[selected])).rows;
  const keys=new Map<string,SchemeKey>();
  for(const row of rows) {
    const key=schemeKey(row,describeScheme(row));
    if(key) keys.set(keyOf(key),key);
  }
  const known=keys.size?(await c.query<ConfirmedScheme>(`SELECT d.id,g.name AS group_name,
      catalog.strict_key(g.name) AS group_key,d.origin,d.title,d.code,d.configuration
    FROM media.diagrams d JOIN media.assembly_groups g ON g.id=d.group_id
    JOIN jsonb_to_recordset($1::jsonb) candidate(group_key text,origin text,title text,code text,configuration text)
      ON candidate.group_key=catalog.strict_key(g.name) AND candidate.origin=d.origin
      AND candidate.title=d.title AND candidate.code=d.code AND candidate.configuration=d.configuration
    ORDER BY d.id`,[JSON.stringify([...keys.values()])])).rows:[];
  const positions=known.length?(await c.query<KnownPosition>(`SELECT pos.id,pos.diagram_id,pos.callout,i.part_id,b.name AS brand,n.number
    FROM media.positions pos LEFT JOIN media.checked_items i ON i.position_id=pos.id AND NOT i.stale AND i.decision='exact'
    LEFT JOIN catalog.parts p ON p.id=i.part_id LEFT JOIN catalog.brands b ON b.id=p.brand_id
    LEFT JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    WHERE pos.diagram_id=ANY($1::uuid[]) ORDER BY pos.diagram_id,pos.callout,i.part_id`,[known.map(d=>d.id)])).rows:[];
  return assessSchemeRows(rows,known,positions,selected.length);
}
