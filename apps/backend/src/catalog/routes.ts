import { latestFailures } from '../enrichment/failures.js';
import { insertPart, updatePart, DuplicatePartNumberError } from './store.js';
import type { Request, Response } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { partLinkSummaries } from '../suppliers/link-summary.js';

type Actor = { id: string; sessionId: string; permissions: string[]; login: string; display_name: string; superAdmin: boolean };
type Action = (c: pg.PoolClient, req: Request, res: Response, actor: Actor) => Promise<unknown>;
export type Route = (method: 'get' | 'post' | 'put' | 'delete', path: string, permission: string, action: Action) => void;
export type Fail = (status: number, message?: string) => never;
export type Audit = (c: pg.PoolClient, actor: Actor, event: string, resource: string, id: string,
  outcome?: string, details?: Record<string, string>) => Promise<void>;
const uuid = z.uuid();
const revision = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(v => BigInt(v) <= 9223372036854775807n);
const deferralRevision = z.union([z.literal('0'), revision]);
const text = (max: number) => z.string().max(max).refine(v => v.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, '').length > 0);
const paging = { page: z.coerce.number().int().min(1).max(1_000_000).default(1), page_size: z.coerce.number().int().min(1).max(100).default(50) };
const partFields = { brand_id: uuid, name: text(500), number: text(200), variants: z.array(text(200)).max(99) };
const workFilters=['review','partial','classification','specifications','media','fitment','relations','text'] as const;

export function registerCatalog(route: Route, fail: Fail, audit: Audit) {
  function write(method: 'post' | 'put' | 'delete', path: string, action: Action) {
    route(method, '/api/catalog' + path, 'catalog.manage', async (c, req, res, actor) => {
      if (!actor.permissions.includes('catalog.read')) fail(403);
      try { return await action(c, req, res, actor); }
      catch (error) {
        if (error instanceof DuplicatePartNumberError) fail(400, 'Основной номер и варианты не должны повторяться без учёта регистра и крайних пробелов.');
        throw error;
      }
    });
  }
  const checkRevision = (actual: string, supplied: string) => {
    if (actual !== supplied) fail(409, 'Запись изменена другим действием. Перезагрузите данные перед сохранением.');
  };
  async function lockBrands(c: pg.PoolClient, ids: string[]) {
    // Every catalog writer takes brand locks before part/number locks.
    const result = await c.query('SELECT id FROM catalog.brands WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE', [[...new Set(ids)]]);
    if (result.rowCount !== new Set(ids).size) fail(400, 'Выбранный бренд не найден.');
  }
  async function lockPart(c: pg.PoolClient, id: string, supplied: string, newBrand?: string) {
    const hint = (await c.query('SELECT brand_id FROM catalog.parts WHERE id=$1', [id])).rows[0];
    if (!hint) fail(404, 'Деталь не найдена.');
    await lockBrands(c, [hint.brand_id, ...(newBrand ? [newBrand] : [])]);
    const row = (await c.query('SELECT * FROM catalog.parts WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!row) fail(404, 'Деталь не найдена.');
    checkRevision(row.revision, supplied);
    if (row.brand_id !== hint.brand_id) fail(409, 'Бренд детали изменился. Перезагрузите данные.');
    return row;
  }
  async function detail(c: pg.PoolClient, id: string) {
    const row = (await c.query(`SELECT p.*,b.name AS brand_name,b.revision AS brand_revision,
      u.display_name AS creator_name,d.deferred_at,d.deferred_by,d.reason AS deferred_reason,
      manager.display_name AS deferred_by_name,coalesce(d.revision,0::bigint) AS deferral_revision,
      COALESCE((SELECT json_agg(json_build_object('id',n.id,'number',n.number,
        'strict_key',n.strict_key,'search_key',n.search_key,'is_primary',n.id=p.primary_number_id)
        ORDER BY (n.id=p.primary_number_id) DESC,n.strict_key,n.id)
        FROM catalog.part_numbers n WHERE n.part_id=p.id),'[]') AS numbers
      FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
      JOIN staff.users u ON u.id=p.created_by
      LEFT JOIN catalog.part_deferrals d ON d.part_id=p.id
      LEFT JOIN staff.users manager ON manager.id=d.deferred_by WHERE p.id=$1`, [id])).rows[0];
    if (!row) fail(404, 'Деталь не найдена.');
    return { part: row };
  }
  async function record(c: pg.PoolClient, actor: Actor, event: string, id: string, details: Record<string, string> = {}) {
    await audit(c, actor, event, 'catalog.parts', id, 'success', details);
    return detail(c, id);
  }

  route('get', '/api/catalog/brands', 'catalog.read', async (c, req) => {
    const q = z.strictObject({ name: z.string().max(200).default(''), ...paging }).parse(req.query);
    const params = [q.name];
    const total = (await c.query('SELECT count(*)::int AS total FROM catalog.brands WHERE strpos(lower(name),lower($1))>0', params)).rows[0].total;
    const brands = (await c.query(`SELECT id,name,revision FROM catalog.brands WHERE strpos(lower(name),lower($1))>0
      ORDER BY catalog.strict_key(name) COLLATE "C",id LIMIT $2 OFFSET $3`, [...params, q.page_size, (q.page - 1) * q.page_size])).rows;
    return { brands, total, page: q.page, page_size: q.page_size };
  });
  route('get', '/api/catalog/brands/:id', 'catalog.read', async (c, req) => {
    const brand = (await c.query('SELECT * FROM catalog.brands WHERE id=$1', [uuid.parse(req.params.id)])).rows[0];
    if (!brand) fail(404, 'Бренд не найден.');
    return { brand };
  });
  write('post', '/brands', async (c, req, _res, actor) => {
    const d = z.strictObject({ name: text(200) }).parse(req.body);
    const brand = (await c.query('INSERT INTO catalog.brands(name) VALUES($1) RETURNING *', [d.name])).rows[0];
    await audit(c, actor, 'catalog.brand.created', 'catalog.brands', brand.id, 'success', { name: brand.name });
    return { brand };
  });
  write('put', '/brands/:id', async (c, req, _res, actor) => {
    const id = uuid.parse(req.params.id), d = z.strictObject({ name: text(200), revision }).parse(req.body);
    const before = (await c.query('SELECT * FROM catalog.brands WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!before) fail(404, 'Бренд не найден.');
    checkRevision(before.revision, d.revision);
    const brand = (await c.query('UPDATE catalog.brands SET name=$2 WHERE id=$1 RETURNING *', [id, d.name])).rows[0];
    await audit(c, actor, 'catalog.brand.updated', 'catalog.brands', id, 'success', { before: before.name, after: d.name });
    return { brand };
  });

  route('get', '/api/catalog/parts', 'catalog.read', async (c, req, _res, actor) => {
    // Compiling the nested progress views costs more than executing these short admin reads.
    await c.query('SET LOCAL jit=off');
    const q = z.strictObject({ ...paging, name: z.string().max(500).default(''), brand_id: uuid.optional(),
      type_id: uuid.optional(), category_id: uuid.optional(), vehicle_id:uuid.optional(),
      vehicle_certainty:z.enum(['exact','check']).optional(),
      model_year:z.coerce.number().int().min(1886).max(2200).optional(),
      counts: z.literal('1').optional(),
      progress: z.enum(['working','running','review','draft','mine','ready','stale','failed','done','empty','complete','deferred']).optional(),
      include_deferred: z.literal('1').optional(),
      work: z.enum(workFilters).optional(),
      around: uuid.optional(),
      anchor_at: z.union([z.literal('none'), z.iso.datetime()]).optional(),
      related:z.enum(['replacement','alternative','original','other','pending']).optional(),
      classification: z.enum(['none','no_type','no_categories','no_images','no_vehicles']).optional(),
      number: z.string().max(200).default(''), number_mode: z.enum(['strict', 'candidate']).default('strict') })
      .refine(q=>!q.work || q.progress==='working')
      .refine(q=>!q.around || q.progress==='working')
      .refine(q=>!q.include_deferred || (!q.progress && !q.counts))
      .refine(q=>!q.anchor_at || !!q.around).parse(req.query);
    const params: (string | number)[] = [], conditions: string[] = [];
    const bind = (v: string | number) => { params.push(v); return `$${params.length}`; };
    const scope:string[]=[];
    if (q.vehicle_id) scope.push('a.vehicle_id='+bind(q.vehicle_id));
    if (q.model_year) scope.push('a.model_year='+bind(q.model_year));
    if (q.vehicle_certainty) scope.push('a.certainty='+bind(q.vehicle_certainty));
    const vehicleParams=params.slice();
    const vehicleMatch=scope.join(' AND ');
    if (q.brand_id) conditions.push(`p.brand_id=${bind(q.brand_id)}`);
    if(vehicleMatch) conditions.push(`p.id IN (SELECT a.part_id FROM fitment.active_links a WHERE ${vehicleMatch})`);
    if (q.related) {
      const scope={
        replacement:"r.kind IN ('replaces','replaced_by')",alternative:"r.kind IN ('alternative','original')",
        original:"r.kind='original' AND r.part_id=p.id",
        other:"r.kind NOT IN ('replaces','replaced_by','alternative','original')",pending:"r.decision='pending' OR r.stale",
      }[q.related];
      const state=q.related==='pending' ? "r.decision<>'rejected'" : 'true';
      const relationView=q.related==='pending'?'relations.checked_claims':'relations.active_claims';
      conditions.push(`EXISTS(SELECT FROM ${relationView} r WHERE (r.part_id=p.id OR r.target_id=p.id)
        AND ${state} AND (${scope}))`);
    }
    if (q.type_id) conditions.push(`EXISTS(SELECT FROM taxonomy.part_type_assignments a WHERE a.part_id=p.id AND a.type_id=${bind(q.type_id)})`);
    if (q.category_id) conditions.push(`p.id IN (
      WITH RECURSIVE branch AS (
        SELECT id FROM taxonomy.categories WHERE id=${bind(q.category_id)}
        UNION ALL SELECT c.id FROM taxonomy.categories c JOIN branch b ON b.id=c.parent_id
      ) SELECT pc.part_id FROM taxonomy.part_categories pc JOIN branch b ON b.id=pc.category_id)`);
    if (q.classification === 'none' || q.classification === 'no_type')
      conditions.push('NOT EXISTS(SELECT FROM taxonomy.part_type_assignments a WHERE a.part_id=p.id AND a.type_id IS NOT NULL)');
    if (q.classification === 'none' || q.classification === 'no_categories')
      conditions.push('NOT EXISTS(SELECT FROM taxonomy.part_categories pc WHERE pc.part_id=p.id)');
    if (q.classification === 'no_images')
      conditions.push("NOT EXISTS(SELECT FROM media.items WHERE part_id=p.id AND file_digest IS NOT NULL AND decision<>'rejected')");
    if (q.classification === 'no_vehicles')
      conditions.push('NOT EXISTS(SELECT FROM fitment.active_links WHERE part_id=p.id)');
    for (const fragment of q.name.trim().split(/\s+/).filter(Boolean)) conditions.push(`strpos(lower(p.name),lower(${bind(fragment)}))>0`);
    if (q.number) {
      const placeholder = bind(q.number);
      const key = q.number_mode === 'candidate' ? `translate(catalog.strict_key(${placeholder}),E'- \\t\\n\\r\\f\\013','')` : `catalog.strict_key(${placeholder})`;
      conditions.push(`EXISTS(SELECT 1 FROM catalog.part_numbers n WHERE n.part_id=p.id
        AND n.${q.number_mode === 'candidate' ? 'search_key' : 'strict_key'}=${key} COLLATE "C" AND length(${key})>0)`);
    }
    const drafts = `SELECT part_id,language,updated_at,updated_by,name,'text' AS block FROM content.part_texts
      WHERE reviewed_at IS NULL AND language IN ('ru','uk')
      UNION ALL SELECT part_id,NULL AS language,max(updated_at),updated_by,NULL AS name,'specifications'
      FROM specs.checked_values WHERE reviewed_at IS NULL AND state<>'unknown' GROUP BY part_id,updated_by
      UNION ALL SELECT part_id,NULL,max(updated_at),updated_by,NULL,'media'
      FROM media.items WHERE decision='pending' GROUP BY part_id,updated_by
      UNION ALL SELECT part_id,NULL,finished_at,started_by,NULL,'media' FROM media.pending_locations
      UNION ALL SELECT part_id,NULL,updated_at,updated_by,NULL,'classification' FROM taxonomy.pending
      UNION ALL SELECT part_id,NULL,max(updated_at),updated_by,NULL,'fitment'
      FROM fitment.review_claims WHERE decision='pending' AND reference_reason IS NULL GROUP BY part_id,updated_by
      UNION ALL SELECT part_id,NULL,max(updated_at),updated_by,NULL,'relations'
      FROM relations.claims WHERE decision='pending' GROUP BY part_id,updated_by`;
    const mine = q.progress === 'mine';
    const personalJoin = mine ? `LEFT JOIN (
      SELECT part_id, max(updated_at) AS saved_at FROM (${drafts}) draft
      WHERE updated_by=${bind(actor.id)} GROUP BY part_id
    ) personal ON personal.part_id=p.id` : '';
    // An outdated suggestion is still a draft. Only flag previously accepted
    // data that needs another decision.
    const rechecks = `array_remove(ARRAY[
      CASE WHEN progress.text_states->>'ru'='stale' AND EXISTS (SELECT FROM content.part_texts
        WHERE part_id=p.id AND language='ru' AND reviewed_at IS NOT NULL) THEN 'ru' END,
      CASE WHEN progress.text_states->>'uk'='stale' AND EXISTS (SELECT FROM content.part_texts
        WHERE part_id=p.id AND language='uk' AND reviewed_at IS NOT NULL) THEN 'uk' END,
      CASE WHEN progress.spec_stale AND EXISTS (SELECT FROM specs.checked_values
        WHERE part_id=p.id AND state<>'unknown' AND reviewed_at IS NOT NULL AND stale) THEN 'specifications' END,
      CASE WHEN progress.media_stale AND EXISTS (SELECT FROM media.checked_items
        WHERE part_id=p.id AND decision IN ('exact','reference') AND stale) THEN 'media' END,
      CASE WHEN progress.relation_stale AND EXISTS (SELECT FROM relations.checked_claims
        WHERE (part_id=p.id OR target_id=p.id) AND decision='confirmed' AND stale) THEN 'relations' END,
      CASE WHEN (progress.fitment_stale OR progress.fitment_review) AND EXISTS (SELECT FROM fitment.checked_claims
        WHERE part_id=p.id AND decision='confirmed' AND (stale OR conflict)) THEN 'fitment' END
    ], NULL)`;
    const stage = `CASE
      WHEN d.deferred_at IS NOT NULL THEN 'deferred'
      WHEN progress.state IN ('running','failed','empty') THEN progress.state
      WHEN cardinality(${rechecks})>0 THEN 'stale'
      WHEN progress.state<>'ready' THEN 'working'
      ELSE 'complete'
    END`;
    const textReview=`EXISTS (SELECT FROM (
      SELECT status,dismissed_at,finished_at,language FROM enrichment.runs
      WHERE part_id=p.id AND block='text' AND brand_id=p.brand_id
        AND catalog.strict_key(brand)=catalog.strict_key(b.name) AND catalog.strict_key(number)=n.strict_key
      ORDER BY started_at DESC,id DESC LIMIT 1
    ) r WHERE r.status='completed' AND r.dismissed_at IS NULL AND NOT EXISTS (
      SELECT FROM content.part_texts t WHERE t.part_id=p.id AND t.language=r.language AND t.updated_at>=r.finished_at
    ))`;
    const blockReview:Record<string,string>={
      classification:'progress.tax_review', specifications:'progress.spec_review OR progress.spec_draft',
      media:'progress.media_review', fitment:'progress.fitment_review', relations:'progress.relation_review',
      text:`${textReview} OR progress.text_states->>'ru' IN ('draft','stale') OR progress.text_states->>'uk' IN ('draft','stale')`,
    };
    const workBlocks=`array_remove(ARRAY[${Object.entries(blockReview).map(([block,condition])=>
      `CASE WHEN (${condition}) THEN '${block}' END`).join(',')}],NULL)`;
    // Retain the more specific filters for saved links and API clients.
    const legacy: Record<string,string> = {
      mine:'saved_at IS NOT NULL', draft:'has_draft', ready:'texts_ready', review:'needs_review', done:"state='done'",
    };
    const stageFilter = q.progress ? legacy[q.progress] ?? 'stage=' + bind(q.progress) : 'true';
    const awaitingWork='(needs_review OR has_draft OR cardinality(work_blocks)>0)';
    const workFilter=q.work==='review'?awaitingWork:q.work==='partial'?`NOT ${awaitingWork}`:
      q.work?`${bind(q.work)}=ANY(work_blocks)`:'true';
    const deferralFilter=q.progress==='deferred'?'deferred':q.include_deferred?'true':'NOT deferred';
    const filter=`(${stageFilter}) AND (${workFilter}) AND (${deferralFilter})`;
    const order = q.progress==='deferred'?'deferred_at DESC,':mine ? 'saved_at DESC,' : q.progress ? 'last_at DESC NULLS LAST,' : '';
    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const withProgress = q.counts || q.progress;
    const withWork=!!(q.counts||q.work);
    const workCount=(condition:string)=>`count(*) FILTER (WHERE stage='working' AND (${condition}))::int`;
    // Both the list and its card navigation use the same filters and ordering.
    const matched = `WITH matched AS MATERIALIZED (
      SELECT p.id,d.deferred_at,d.deferred_at IS NOT NULL AS deferred ${withProgress ? `, ${stage} AS stage, progress.last_at, progress.state,
        progress.has_draft,progress.needs_review,progress.texts_ready` : ''} ${withWork?`, CASE WHEN progress.state NOT IN ('empty','running','failed','ready') THEN ${workBlocks} ELSE ARRAY[]::text[] END AS work_blocks`:''} ${mine ? ',personal.saved_at' : ''}
      FROM catalog.parts p ${withProgress ? 'JOIN enrichment.progress progress ON progress.part_id=p.id' : ''}
      LEFT JOIN catalog.part_deferrals d ON d.part_id=p.id
      ${withWork?'JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id':''}
      ${personalJoin} ${where}
    )`;
    // Retain the position at which the manager entered a card, even when saving
    // it changes its last activity or removes it from the current working group.
    if (q.around) {
      const current=bind(q.around);
      const anchor=q.anchor_at==='none'?'NULL::timestamptz':q.anchor_at?`${bind(q.anchor_at)}::timestamptz`:'progress.last_at';
      const {rows:[row]}=await c.query(`${matched}, live AS MATERIALIZED (
        SELECT id,last_at,(row_number() OVER (ORDER BY last_at DESC NULLS LAST,id))::int AS live_position
        FROM matched WHERE ${filter}
      ), current_card AS (
        SELECT p.id,${anchor} AS last_at,(SELECT live_position FROM live WHERE id=p.id) AS live_position
        FROM catalog.parts p JOIN enrichment.progress progress ON progress.part_id=p.id WHERE p.id=${current}
      ), queue AS MATERIALIZED (
        SELECT id,last_at,false AS is_anchor FROM live WHERE id<>${current}
        UNION ALL SELECT id,last_at,true FROM current_card
      ), ranked AS (
        SELECT *,(row_number() OVER queue_order)::int AS position,
          lag(id) OVER queue_order AS previous_id,lead(id) OVER queue_order AS next_id,(count(*) OVER())::int AS quantity
        FROM queue WINDOW queue_order AS (ORDER BY last_at DESC NULLS LAST,id)
      )
      SELECT r.position,r.previous_id,r.next_id,r.quantity,c.live_position,
        to_char(c.last_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS anchor_at,
        (SELECT jsonb_agg(jsonb_build_object('id',p.id,'name',p.name,'brand_name',b.name,'primary_number',n.number,
          'position',q.live_position,
          'anchor_at',to_char(q.last_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')))
          FROM live q JOIN catalog.parts p ON p.id=q.id JOIN catalog.brands b ON b.id=p.brand_id
          JOIN catalog.part_numbers n ON n.id=p.primary_number_id WHERE q.id IN (r.previous_id,r.next_id)) AS neighbors
      FROM ranked r JOIN current_card c ON c.id=r.id WHERE r.is_anchor`,params);
      if (!row) fail(404,'Деталь не найдена.');
      const inQueue=row.live_position!==null;
      const total=row.quantity-(inQueue?0:1);
      const pages=Math.max(1,Math.ceil(total/q.page_size));
      const pageFor=(position:number)=>Math.max(1,Math.min(pages,Math.ceil(position/q.page_size)));
      const neighbor=(id:string|null)=>{
        const item=(row.neighbors??[]).find((p:{id:string})=>p.id===id);
        return item?{id:item.id,name:item.name,brand_name:item.brand_name,primary_number:item.primary_number,
          anchor_at:item.anchor_at??'none',page:pageFor(item.position)}:null;
      };
      return { anchor_at:row.anchor_at??'none',in_queue:inQueue,total,page:pageFor(row.live_position??row.position),
        previous:neighbor(row.previous_id),next:neighbor(row.next_id) };
    }
    // Supplier lookups skip the full progress scan.
    const page = (await c.query(`${matched} SELECT count(*) FILTER (WHERE ${filter})::int AS total,
      ${q.counts ? `json_build_object('all',count(*) FILTER (WHERE NOT deferred),
        'deferred',count(*) FILTER (WHERE deferred),
        'empty',count(*) FILTER (WHERE stage='empty'), 'running',count(*) FILTER (WHERE stage='running'),
        'working',count(*) FILTER (WHERE stage='working'), 'stale',count(*) FILTER (WHERE stage='stale'),
        'failed',count(*) FILTER (WHERE stage='failed')) AS progress_counts,
        json_build_object('complete',count(*) FILTER (WHERE stage='complete'),
          'review',${workCount(awaitingWork)},'partial',${workCount(`NOT ${awaitingWork}`)},
          ${Object.keys(blockReview).map(block=>`'${block}',${workCount(`'${block}'=ANY(work_blocks)`)}`).join(',')}) AS work_counts,` : ''}
      ARRAY(SELECT id FROM matched WHERE ${filter} ORDER BY ${order}id
        LIMIT ${bind(q.page_size)} OFFSET ${bind((q.page-1)*q.page_size)}) AS ids
      FROM matched`, params)).rows[0];
    const parts = (await c.query(`SELECT p.id,p.brand_id,p.name,p.primary_number_id,
      p.revision,p.updated_at,b.name AS brand_name,b.revision AS brand_revision,n.number AS primary_number,
      d.deferred_at,d.deferred_by,d.reason AS deferred_reason,coalesce(d.revision,0::bigint) AS deferral_revision,
      progress.state,progress.has_draft,progress.last_at,
      to_char(progress.last_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS navigation_at,
      progress.source_count,progress.ru_ready,progress.uk_ready,progress.run_count,progress.text_states,progress.spec_review,
      progress.spec_count,progress.spec_draft,progress.spec_stale,progress.media_count,progress.media_review,progress.media_stale,progress.tax_review,progress.fitment_count,progress.fitment_review,progress.fitment_stale,
      progress.relation_count,progress.relation_review,progress.relation_stale,
      (SELECT t.name FROM taxonomy.part_type_assignments a JOIN taxonomy.part_types t ON t.id=a.type_id WHERE a.part_id=p.id) AS type_name,
      (SELECT count(*)::int FROM taxonomy.part_categories pc WHERE pc.part_id=p.id) AS category_count,
      ARRAY(SELECT category_id FROM taxonomy.part_categories WHERE part_id=p.id ORDER BY is_primary DESC,category_id) AS category_ids,
      ${rechecks} AS recheck_blocks,
      ${textReview} AS text_review,
      (SELECT count(*)::int FROM media.items WHERE part_id=p.id AND file_digest IS NOT NULL AND decision<>'rejected') AS image_count,
      (SELECT count(*)::int FROM media.items WHERE part_id=p.id AND decision='pending') AS pending_images,
      (SELECT count(*)::int FROM specs.checked_values WHERE part_id=p.id AND state<>'unknown'
        AND reviewed_at IS NOT NULL AND NOT stale) AS verified_specs,
      (SELECT count(*)::int FROM relations.checked_claims WHERE (part_id=p.id OR target_id=p.id)
        AND decision='confirmed' AND NOT stale) AS verified_relations,
      (SELECT count(*)::int FROM relations.claims WHERE (part_id=p.id OR target_id=p.id)
        AND decision='pending') AS pending_relations,
      (SELECT count(DISTINCT (make_key,model_key,model_year))::int
        FROM fitment.review_claims WHERE part_id=p.id AND decision='pending' AND reference_reason IS NULL) AS pending_vehicles,
      (SELECT count(*)::int FROM fitment.active_links WHERE part_id=p.id) AS vehicle_count
      FROM unnest($1::uuid[]) WITH ORDINALITY AS page(id,position)
      JOIN catalog.parts p ON p.id=page.id JOIN catalog.brands b ON b.id=p.brand_id
      JOIN catalog.part_numbers n ON n.id=p.primary_number_id JOIN enrichment.progress progress ON progress.part_id=p.id
      LEFT JOIN catalog.part_deferrals d ON d.part_id=p.id
      ORDER BY page.position`, [page.ids])).rows;
    if(parts.length && vehicleMatch) {
      const matched=await c.query(`SELECT a.part_id,bool_and(a.certainty='exact') AS exact_match
        FROM fitment.active_links a WHERE a.part_id=ANY($${vehicleParams.length+1}::uuid[]) AND ${vehicleMatch}
        GROUP BY a.part_id`,[...vehicleParams,parts.map(p=>p.id)]);
      const byPart=new Map(matched.rows.map(r=>[r.part_id,r]));
      for(const p of parts) p.vehicle_match=byPart.get(p.id)?.exact_match?'exact':'check';
    }
    const failures=await latestFailures(c,parts.filter(p=>['failed','running'].includes(p.state)).map(p=>p.id));
    for(const part of parts) part.failures=failures.get(part.id)??[];
    if (actor.permissions.includes('suppliers.read')) {
      const summaries = await partLinkSummaries(c, parts.map(part => part.id));
      for (const part of parts) Object.assign(part, summaries.get(part.id));
    }
    const recent = !q.progress && !conditions.length && q.page === 1 ? (await c.query(`
      SELECT p.id,b.name AS brand_name,n.number AS primary_number,coalesce(nullif(t.name,''),p.name) AS name,
        t.language,t.block,t.updated_at FROM (
          SELECT * FROM (
            SELECT DISTINCT ON (part_id) part_id,language,block,updated_at,name FROM (${drafts}) draft
            WHERE updated_by=$1 AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=draft.part_id AND d.deferred_at IS NOT NULL)
            ORDER BY part_id,updated_at DESC,block,language
          ) latest ORDER BY updated_at DESC,part_id LIMIT 3
        ) t JOIN catalog.parts p ON p.id=t.part_id JOIN catalog.brands b ON b.id=p.brand_id
        JOIN catalog.part_numbers n ON n.id=p.primary_number_id ORDER BY t.updated_at DESC,p.id,t.language`, [actor.id])).rows : [];
    return { parts, total:page.total, progress_counts:page.progress_counts, work_counts:page.work_counts, page:q.page, page_size:q.page_size, recent_drafts:recent };
  });
  route('get', '/api/catalog/parts/:id', 'catalog.read', (c, req) => detail(c, uuid.parse(req.params.id)));
  write('put', '/parts/:id/deferral', async (c, req, _res, actor) => {
    const id=uuid.parse(req.params.id),body=z.strictObject({
      deferred:z.boolean(),reason:z.string().trim().max(500).refine(value=>!value.includes('\0')).optional(),revision:deferralRevision,
    }).parse(req.body);
    // Serialize the first deferral (which has no row yet), later changes and
    // other part writers without modifying the article revision itself.
    if (!(await c.query('SELECT id FROM catalog.parts WHERE id=$1 FOR UPDATE',[id])).rowCount)
      fail(404,'Деталь не найдена.');
    const before=(await c.query('SELECT * FROM catalog.part_deferrals WHERE part_id=$1 FOR UPDATE',[id])).rows[0];
    checkRevision(before?.revision??'0',body.revision);
    const reason=body.deferred?(body.reason || before?.reason || 'Не удалось достоверно подтвердить сведения'):null;
    if (Boolean(before?.deferred_at)===body.deferred && (before?.reason??null)===reason) return detail(c,id);
    const after=(await c.query(`INSERT INTO catalog.part_deferrals(part_id,deferred_at,deferred_by,reason)
      VALUES($1,CASE WHEN $2 THEN clock_timestamp() END,CASE WHEN $2 THEN $3::uuid END,$4)
      ON CONFLICT(part_id) DO UPDATE SET deferred_at=EXCLUDED.deferred_at,deferred_by=EXCLUDED.deferred_by,
        reason=EXCLUDED.reason,revision=catalog.part_deferrals.revision+1 RETURNING *`,[id,body.deferred,actor.id,reason])).rows[0];
    return record(c,actor,body.deferred?'catalog.part.deferred':'catalog.part.restored',id,{
      before:JSON.stringify(before??null),after:JSON.stringify(after),reason:body.reason||reason||'Возвращена в работу',
    });
  });
  write('post', '/parts', async (c, req, _res, actor) => {
    const d = z.strictObject({ ...partFields, variants: partFields.variants.default([]) }).parse(req.body);
    await lockBrands(c, [d.brand_id]);
    const id = await insertPart(c, d, actor.id);
    return record(c, actor, 'catalog.part.created', id, { brand_id: d.brand_id, name: d.name, number: d.number, variants: JSON.stringify(d.variants) });
  });
  write('put', '/parts/:id', async (c, req, _res, actor) => {
    const id = uuid.parse(req.params.id), d = z.strictObject({ ...partFields, revision }).parse(req.body);
    const old = await lockPart(c, id, d.revision, d.brand_id);
    const numbers = await updatePart(c, old, d);
    return record(c, actor, 'catalog.part.updated', id, {
      before: JSON.stringify({ name: old.name, brand_id: old.brand_id, numbers: numbers.map(n => n.number) }),
      after: JSON.stringify({ name: d.name, brand_id: d.brand_id, number: d.number, variants: d.variants }),
    });
  });
}
