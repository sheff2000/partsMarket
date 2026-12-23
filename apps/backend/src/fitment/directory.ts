import { modelRule } from './model.js';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';
import { webUrl } from '../content/routes.js';
import { vehicleName } from './claims.js';

const annual=z.strictObject({make:vehicleName,model:vehicleName,model_year:z.int().min(1886).max(2200)});
const alias=z.strictObject({kind:z.enum(['make','model']),name:vehicleName});
const field=(length:number)=>z.string().trim().max(length).refine(v=>!v.includes('\0'));
const copy=z.strictObject({description:field(4000),advice:field(3000),seo_title:field(300),seo_description:field(600)});
const page=z.strictObject({revision:z.string().regex(/^(0|[1-9]\d{0,18})$/),ru:copy,uk:copy,
  sources:z.array(webUrl).max(24),reviewed:z.boolean()});

export function directoryRoutes(route:Route,fail:Fail,audit:Audit) {
  const path='/api/fitment/vehicles';
  route('get',path,'catalog.read',async(c,req)=>{
    const {summary}=z.strictObject({summary:z.literal('1').optional()}).parse(req.query);
    const rows=summary
      ? await c.query('SELECT id,make,model,model_year FROM vehicles.directory ORDER BY make,model,model_year DESC')
      : await c.query(`SELECT v.*,coalesce(a.total,0) AS part_count,p.reviewed,r.status AS research_status,
          ARRAY(SELECT name FROM vehicles.make_names WHERE make_id=v.make_id AND name<>v.make ORDER BY name) AS make_aliases,
          ARRAY(SELECT name FROM vehicles.model_names WHERE model_id=v.model_id AND name<>v.model ORDER BY name) AS model_aliases
        FROM vehicles.directory v LEFT JOIN vehicles.pages p ON p.vehicle_id=v.id
        LEFT JOIN (SELECT vehicle_id,count(*)::int total FROM fitment.active_links GROUP BY vehicle_id) a ON a.vehicle_id=v.id
        LEFT JOIN LATERAL (SELECT status FROM enrichment.runs WHERE car_id=v.id ORDER BY started_at DESC LIMIT 1) r ON true
        ORDER BY make,model,model_year DESC`);
    return {vehicles:rows.rows};
  });
  route('post',path,'catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const d=annual.parse(req.body);
    d.model=modelRule(d.make,d.model)?.model??d.model;
    const {id}=(await c.query('SELECT vehicles.register($1,$2,$3,$4) AS id',[d.make,d.model,d.model_year,actor.id])).rows[0];
    await audit(c,actor,'vehicles.registered','vehicles.cars',id,'success',{make:d.make,model:d.model,year:String(d.model_year)});
    return (await c.query('SELECT * FROM vehicles.directory WHERE id=$1',[id])).rows[0];
  });
  route('post',path+'/:id/aliases','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const id=z.uuid().parse(req.params.id),d=alias.parse(req.body);
    await c.query('SELECT pg_advisory_xact_lock(742001,34)');
    const car=(await c.query('SELECT * FROM vehicles.directory WHERE id=$1',[id])).rows[0];
    if(!car) fail(404,'Автомобиль не найден.');
    if(d.kind==='model' && modelRule(car.make,d.name))
      fail(409,'Укажите поколение или исполнение в условиях применяемости.');
    const added=d.kind==='make'
      ? await c.query('INSERT INTO vehicles.make_names(make_id,name) VALUES($1,$2) ON CONFLICT DO NOTHING',[car.make_id,d.name])
      : await c.query('INSERT INTO vehicles.model_names(make_id,model_id,name) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        [car.make_id,car.model_id,d.name]);
    if(!added.rowCount) fail(409,'Такое написание уже занято. Проверьте марку и модель.');
    await audit(c,actor,'vehicles.alias.added','vehicles.cars',id,'success',d);
    return {ok:true};
  });
  route('get',path+'/:id','catalog.read',async(c,req)=>{
    const id=z.uuid().parse(req.params.id);
    const car=(await c.query('SELECT * FROM vehicles.directory WHERE id=$1',[id])).rows[0];
    if(!car) fail(404,'Автомобиль не найден.');
    const saved=(await c.query('SELECT * FROM vehicles.pages WHERE vehicle_id=$1',[id])).rows[0];
    const latest=(await c.query(`SELECT id,started_at,model,status,result,error FROM enrichment.runs
      WHERE car_id=$1 ORDER BY started_at DESC LIMIT 1`,[id])).rows[0];
    return {car,saved,latest};
  });
  route('put',path+'/:id','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const id=z.uuid().parse(req.params.id),d=page.parse(req.body);
    if(d.reviewed && (!d.sources.length || !d.ru.description || !d.uk.description || !d.ru.advice || !d.uk.advice))
      fail(400,'Укажите источники, описание и советы по подбору на двух языках.');
    if(!(await c.query('SELECT FROM vehicles.cars WHERE id=$1',[id])).rowCount) fail(404,'Автомобиль не найден.');
    const saved=await c.query(d.revision==='0'
      ? `INSERT INTO vehicles.pages(vehicle_id,ru,uk,sources,reviewed,updated_by) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT DO NOTHING RETURNING revision`
      : `UPDATE vehicles.pages SET ru=$2,uk=$3,sources=$4,reviewed=$5,updated_by=$6,updated_at=clock_timestamp(),
        revision=revision+1 WHERE vehicle_id=$1 AND revision=$7 RETURNING revision`,
      [id,d.ru,d.uk,JSON.stringify([...new Set(d.sources)]),d.reviewed,actor.id,...(d.revision==='0'?[]:[d.revision])]);
    if(!saved.rowCount) fail(409,'Описание изменилось. Откройте его заново.');
    await audit(c,actor,'vehicles.page.saved','vehicles.pages',id,'success',{reviewed:String(d.reviewed)});
    return saved.rows[0];
  });
}
