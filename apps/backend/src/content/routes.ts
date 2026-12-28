import type pg from 'pg';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';
import { applyGeneratedCopies, planGeneratedCopies, undoGeneratedCopies, generatedHistory } from './generated.js';
import { registerTypeTemplates } from './type-templates.js';
import { copySafe, copyFormatError } from './copy-quality.js';

const uuid = z.uuid().transform(v => v.toLowerCase());
const revision = z.string().regex(/^[1-9][0-9]{0,18}$/);
const basis = { part_revision: revision, brand_revision: revision };
const language = z.enum(['uk', 'ru']);
const text = (max: number) => z.string().trim().max(max).refine(v => !v.includes('\0'));
export const webUrl = z.url({ protocol: /^https?$/, normalize: true }).max(2048).refine(value => {
  if (!URL.canParse(value)) return false;
  const parsed = new URL(value);
  return !parsed.username && !parsed.password;
});
const finding = z.strictObject({
  ...basis, url: webUrl, source_name: text(200).refine(Boolean), original_name: text(500), findings: text(4000),
});
const review = z.strictObject({
  ...basis, revision, decision: z.enum(['accepted','rejected']), review_note: text(1000),
});
const draft = z.strictObject({
  ...basis, revision: z.union([revision, z.literal('0')]),
  finish: z.boolean().default(false),
  name: text(500), aliases: z.array(text(200).refine(Boolean)).max(50),
  short_description: text(1000), description: text(6000),
  sources: z.array(z.strictObject({ id: uuid, revision })).max(100),
});

type Identity = { brand_id: string; brand_name: string; number: string; part_revision: string; brand_revision: string };
type Reference = { id: string; revision: string };

export async function lockEvidence(fail: Fail, c: pg.PoolClient, id: string, expected?: { part_revision: string; brand_revision: string }) {
  // Match catalog lock order. Shared part locks give readers a consistent view across both queries.
  const brand = (await c.query(`SELECT id,name,revision FROM catalog.brands
    WHERE id=(SELECT brand_id FROM catalog.parts WHERE id=$1) FOR SHARE`, [id])).rows[0];
  if (!brand) fail(404, 'Запчасть не найдена.');
  const part = (await c.query(`SELECT brand_id,revision,primary_number_id FROM catalog.parts WHERE id=$1
    FOR ${expected ? 'UPDATE' : 'SHARE'}`, [id])).rows[0];
  const check = (a:string,b:string) => { if (a!==b) fail(409,'Изменились данные детали. Обновите карточку.'); };
  check(part.brand_id, brand.id);
  if (expected) {
    check(part.revision, expected.part_revision);
    check(brand.revision, expected.brand_revision);
  }
  const { number } = (await c.query('SELECT number FROM catalog.part_numbers WHERE id=$1', [part.primary_number_id])).rows[0];
  return { brand_id: brand.id, brand_name: brand.name, number, part_revision: part.revision, brand_revision: brand.revision };
}

export async function readSources(c: pg.PoolClient, id: string, identity: Identity) {
  return (await c.query(`SELECT s.*, author.display_name AS author, reviewer.display_name AS reviewer,
    (s.brand_id<>$2 OR catalog.strict_key(s.brand_name)<>catalog.strict_key($3)
      OR catalog.strict_key(s.number)<>catalog.strict_key($4)) AS stale
    FROM evidence.part_sources s JOIN staff.users author ON author.id=s.recorded_by
    LEFT JOIN staff.users reviewer ON reviewer.id=s.reviewed_by WHERE s.part_id=$1 ORDER BY s.recorded_at DESC,s.id`,
    [id, identity.brand_id, identity.brand_name, identity.number])).rows;
}

export async function readContent(c: pg.PoolClient, id: string, identity: Identity) {
  const sources = await readSources(c,id,identity);
  const texts = (await c.query(`SELECT t.*, state.stale,state.unsafe,author.display_name AS author, reviewer.display_name AS reviewer,
    COALESCE((SELECT json_agg(json_build_object('id',r.source_id,'revision',r.source_revision::text) ORDER BY r.source_id)
      FROM content.text_sources r WHERE r.part_id=t.part_id AND r.language=t.language),'[]') AS sources
    FROM content.part_texts t JOIN content.manual_text_states state USING(part_id,language)
    JOIN staff.users author ON author.id=t.updated_by
    LEFT JOIN staff.users reviewer ON reviewer.id=t.reviewed_by WHERE t.part_id=$1 ORDER BY t.language`, [id])).rows;
  for (const row of texts) {
    row.status = row.stale ? 'stale' : row.reviewed_by ? 'reviewed' : 'draft';
  }
  return { sources, texts, generated:await readGeneratedCopy(c,id) };
}

export async function readGeneratedCopy(c:pg.PoolClient,id:string) {
  return (await c.query(`SELECT g.revision,g.type_name,g.template_revision,g.ru,g.uk,g.source_id,g.source_revision,g.updated_at,g.mode,g.source_refs,
    active.part_id IS NOT NULL AS active,g.active AS stored_active
    FROM content.generated_copies g LEFT JOIN content.active_generated_copies active USING(part_id)
    WHERE g.part_id=$1`,[id])).rows[0]??null;
}

export function registerContent(route: Route, fail: Fail, audit: Audit) {
  registerTypeTemplates(route,fail);
  const base = '/api/content/parts/:id';
  const operations='/api/content/actions';
  const selection=z.array(uuid).min(1).max(100).refine(ids=>new Set(ids).size===ids.length);
  const command=z.strictObject({command_id:uuid,reason:z.string().trim().min(1).max(500)});
  route('post',operations+'/preview','catalog.read',async(c,req)=>{
    const {parts}=z.strictObject({parts:selection}).parse(req.body);
    await c.query('SELECT pg_advisory_xact_lock_shared(742001,8)');
    return planGeneratedCopies(c,parts);
  });
  route('get',operations,'catalog.read',async(c,req)=>
    generatedHistory(c,z.strictObject({part_id:uuid}).parse(req.query).part_id));
  route('post',operations+'/apply','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const input=command.extend({parts:selection,token:z.string().regex(/^[0-9a-f]{64}$/)}).parse(req.body);
    return applyGeneratedCopies(c,input,actor.id,fail);
  });
  route('post',operations+'/rollback','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    return undoGeneratedCopies(c,command.extend({action_id:uuid}).parse(req.body),actor.id,fail);
  });
  function check(actual: string, expected: string) {
    if (actual !== expected) fail(409, 'Запись изменилась. Сверьте данные перед повторным сохранением.');
  }
  const lock = lockEvidence.bind(null,fail);
  function write(method: 'post' | 'put', path: string, action: Parameters<Route>[3]) {
    route(method, base + path, 'catalog.manage', async (c, req, res, actor) => {
      if (!actor.permissions.includes('catalog.read')) fail(403);
      return action(c, req, res, actor);
    });
  }
  route('get', base, 'catalog.read', async (c, req) => {
    const id = uuid.parse(req.params.id);
    return readContent(c, id, await lock(c, id));
  });

  for (const edit of [false,true]) {
    write(edit ? 'put' : 'post', edit ? '/sources/:source' : '/sources', async (c, req, _res, actor) => {
      const id = uuid.parse(req.params.id);
      const d = (edit ? finding.extend({ revision }) : finding).parse(req.body);
      if (!d.original_name && !d.findings) fail(400, 'Укажите исходное название или найденные сведения.');
      const key = await lock(c, id, d);
      const sourceId = edit ? uuid.parse(req.params.source) : null;
      const before = edit ? (await c.query('SELECT * FROM evidence.part_sources WHERE part_id=$1 AND id=$2', [id,sourceId])).rows[0] : null;
      if (edit && !before) fail(404, 'Источник не найден.');
      if (edit) check(before.revision, req.body.revision);
      const values = [id,key.brand_id,key.brand_name,key.number,d.url,d.source_name,d.original_name,d.findings,actor.id];
      const source = (await c.query(edit
        ? `UPDATE evidence.part_sources SET brand_id=$2,brand_name=$3,number=$4,url=$5,source_name=$6,original_name=$7,
          findings=$8,recorded_by=$9,recorded_at=clock_timestamp(),decision='pending',reviewed_by=NULL,reviewed_at=NULL,
          review_note='',revision=revision+1 WHERE part_id=$1 AND id=$10 RETURNING *`
        : `INSERT INTO evidence.part_sources(part_id,brand_id,brand_name,number,url,source_name,original_name,findings,recorded_by)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, edit ? [...values,sourceId] : values)).rows[0];
      await audit(c, actor, edit ? 'evidence.source.updated' : 'evidence.source.created', 'evidence.part_sources', source.id,
        'success', { part_id: id, before: JSON.stringify(before), after: JSON.stringify(source) });
      return readContent(c, id, key);
    });
  }

  write('post', '/sources/:source/review', async (c, req, _res, actor) => {
    const id = uuid.parse(req.params.id), sourceId = uuid.parse(req.params.source);
    const d = review.parse(req.body), key = await lock(c, id, d);
    if (d.decision === 'rejected' && !d.review_note) fail(400, 'Укажите причину отклонения.');
    const row = (await readContent(c, id, key)).sources.find(s => s.id === sourceId);
    if (!row) fail(404, 'Источник не найден.');
    check(row.revision, d.revision);
    if (row.stale && d.decision === 'accepted') fail(409, 'Бренд или артикул изменился. Повторно сверьте и сохраните источник.');
    await c.query(`UPDATE evidence.part_sources SET decision=$2,review_note=$3,reviewed_by=$4,
      reviewed_at=clock_timestamp(),revision=revision+1 WHERE id=$1`, [sourceId,d.decision,d.review_note,actor.id]);
    await audit(c, actor, 'evidence.source.reviewed', 'evidence.part_sources', sourceId, 'success',
      { part_id: id, previous: row.decision, decision: d.decision, note: d.review_note, revision: d.revision });
    return readContent(c, id, key);
  });

  write('put', '/texts/:language', async (c, req, _res, actor) => {
    const id = uuid.parse(req.params.id), lang = language.parse(req.params.language);
    const d = draft.parse(req.body), key = await lock(c, id, d);
    const state = await readContent(c, id, key);
    const before = state.texts.find(t => t.language === lang);
    check(before?.revision ?? '0', d.revision);
    const ids = d.sources.map(ref => ref.id);
    if (new Set(ids).size !== ids.length) fail(400, 'Источник выбран дважды.');
    if (new Set(d.aliases.map(alias => alias.toLowerCase())).size !== d.aliases.length) fail(400, 'Синонимы повторяются.');
    if (d.finish && (!d.name || !d.short_description || !d.sources.length))
      fail(400, 'Для готового текста нужны название, краткое описание и хотя бы один проверенный источник.');
    if (d.finish && !copySafe(d)) fail(400,copyFormatError);
    for (const ref of d.sources) {
      const source = state.sources.find(row => row.id === ref.id);
      if (!source) fail(400, 'Источник не принадлежит этой детали.');
      check(source.revision, ref.revision);
      if (source.stale || source.decision === 'rejected') fail(400, 'Выберите актуальные источники для текущего артикула.');
      if (d.finish && source.decision === 'pending') {
        const updated = await c.query(`UPDATE evidence.part_sources SET decision='accepted',reviewed_by=$2,
          reviewed_at=clock_timestamp(),revision=revision+1 WHERE id=$1 RETURNING revision`, [source.id,actor.id]);
        ref.revision = updated.rows[0].revision;
        await audit(c, actor, 'evidence.source.reviewed', 'evidence.part_sources', source.id, 'success',
          { part_id: id, previous: 'pending', decision: 'accepted', language: lang });
      }
    }
    await c.query(`INSERT INTO content.part_texts AS t(part_id,language,name,aliases,short_description,description,updated_by)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(part_id,language) DO UPDATE SET name=$3,aliases=$4,
      short_description=$5,description=$6,updated_by=$7,updated_at=clock_timestamp(),reviewed_by=NULL,
      reviewed_at=NULL,revision=t.revision+1`, [id,lang,d.name,d.aliases,d.short_description,d.description,actor.id]);
    await c.query('DELETE FROM content.text_sources WHERE part_id=$1 AND language=$2', [id,lang]);
    await c.query(`INSERT INTO content.text_sources(part_id,language,source_id,source_revision)
      SELECT $1,$2,* FROM unnest($3::uuid[],$4::bigint[])`, [id,lang,ids,d.sources.map(ref => ref.revision)]);
    if (lang === 'uk') await c.query(`UPDATE content.part_texts SET translated_from=(SELECT revision FROM content.part_texts
      WHERE part_id=$1 AND language='ru') WHERE part_id=$1 AND language='uk'`,[id]);
    if (d.finish) await c.query(`UPDATE content.part_texts SET reviewed_by=$3,reviewed_at=clock_timestamp()
      WHERE part_id=$1 AND language=$2`, [id,lang,actor.id]);
    const result = await readContent(c, id, key);
    await audit(c, actor, 'content.text.saved', 'content.part_texts', id, 'success',
      { language: lang, before: JSON.stringify(before ?? null), after: JSON.stringify(result.texts.find(t => t.language === lang)) });
    return result;
  });

  write('post', '/texts/:language/review', async (c, req, _res, actor) => {
    const id = uuid.parse(req.params.id), lang = language.parse(req.params.language);
    const d = z.strictObject({ ...basis, revision }).parse(req.body), key = await lock(c, id, d);
    const state = await readContent(c, id, key);
    const row = state.texts.find(t => t.language === lang);
    if (!row) fail(404, 'Текст не найден.');
    check(row.revision, d.revision);
    if (!copySafe(row)) fail(400,copyFormatError);
    if (row.stale) fail(409, 'Источники изменились. Сверьте и сохраните текст заново.');
    if (!row.name || !row.short_description || !row.sources.length ||
        row.sources.some((ref: Reference) => state.sources.find(s => s.id===ref.id)?.decision !== 'accepted')) fail(400, 'Нужны название, краткое описание и проверенный источник.');
    await c.query(`UPDATE content.part_texts SET reviewed_by=$3,reviewed_at=clock_timestamp(),revision=revision+1
      WHERE part_id=$1 AND language=$2`, [id,lang,actor.id]);
    await audit(c, actor, 'content.text.reviewed', 'content.part_texts', id, 'success', { language: lang, revision: d.revision });
    return readContent(c, id, key);
  });
}
