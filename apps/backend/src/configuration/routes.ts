import type pg from 'pg';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';

const change=z.strictObject({
  revision:z.string().regex(/^[1-9]\d{0,18}$/),
  rate:z.string().trim().regex(/^\d{1,4}(?:[.,]\d{1,6})?$/).refine(v=>/[1-9]/.test(v)).transform(v=>v.replace(',','.')),
});

async function readRate(c:pg.PoolClient) {
  return (await c.query(`SELECT trim_scale(r.uah_per_unit)::text AS rate,r.revision,r.updated_at,u.display_name AS author
    FROM configuration.exchange_rates r LEFT JOIN staff.users u ON u.id=r.updated_by WHERE r.currency='USD'`)).rows[0];
}

export function registerConfiguration(route:Route,fail:Fail,audit:Audit) {
  const path='/api/configuration/usd-rate';
  route('get',path,'configuration.manage',readRate);
  route('put',path,'configuration.manage',async(c,req,_res,actor)=>{
    const d=change.parse(req.body);
    await c.query("SELECT currency FROM configuration.exchange_rates WHERE currency='USD' FOR UPDATE");
    const before=await readRate(c);
    if(before.revision!==d.revision)fail(409,'Курс уже изменён. Загрузите актуальный курс и сверьте значения.');
    await c.query(`UPDATE configuration.exchange_rates SET uah_per_unit=$1,revision=revision+1,
      updated_at=clock_timestamp(),updated_by=$2 WHERE currency='USD'`,[d.rate,actor.id]);
    const after=await readRate(c);
    await audit(c,actor,'configuration.rate.updated','configuration.exchange_rates','USD','success',
      {before:before.rate,after:after.rate,revision:after.revision});
    return after;
  });
}
