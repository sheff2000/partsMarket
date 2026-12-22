import type pg from 'pg';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';

const defaults={page_size:24};
const limits={page_size:{min:1,max:100}};
const change=z.strictObject({
  revision:z.string().regex(/^[1-9]\d{0,18}$/),
  page_size:z.number().int().min(limits.page_size.min).max(limits.page_size.max).nullable(),
});

// Only expose resolved public values to the catalog, never staff metadata.
export async function storefrontSettings(c:pg.PoolClient) {
  const {rows:[row]}=await c.query('SELECT page_size FROM configuration.storefront WHERE singleton');
  return {page_size:row.page_size??defaults.page_size};
}

async function read(c:pg.PoolClient) {
  const {rows:[row]}=await c.query(`SELECT s.page_size,s.revision,s.updated_at,u.display_name AS author
    FROM configuration.storefront s LEFT JOIN staff.users u ON u.id=s.updated_by WHERE s.singleton`);
  return {...row,defaults,limits};
}

export function registerStorefrontSettings(route:Route,fail:Fail,audit:Audit) {
  const path='/api/configuration/storefront';
  route('get',path,'admin.access',async(c,_req,_res,actor)=>{
    if(!actor.permissions.some(p=>p==='storefront.read'||p==='storefront.manage')) fail(403);
    return read(c);
  });
  route('put',path,'storefront.manage',async(c,req,_res,actor)=>{
    const d=change.parse(req.body);
    const {rows:[before]}=await c.query('SELECT page_size,revision FROM configuration.storefront WHERE singleton FOR UPDATE');
    if(before.revision!==d.revision) fail(409,'Настройки уже изменены. Загрузите актуальные значения и проверьте их.');
    if(before.page_size===d.page_size) return read(c);
    await c.query(`UPDATE configuration.storefront SET page_size=$1,revision=revision+1,
      updated_at=clock_timestamp(),updated_by=$2 WHERE singleton`,[d.page_size,actor.id]);
    const after=await read(c);
    await audit(c,actor,'configuration.storefront.updated','configuration.storefront','page_size','success',
      {before:String(before.page_size??'default'),after:String(after.page_size??'default'),revision:after.revision});
    return after;
  });
}
