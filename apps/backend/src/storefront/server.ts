import express from 'express';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createRuntimePool } from '../db/runtime.js';
import { catalog, image, query } from './catalog.js';

const pool=createRuntimePool();
const app=express();
app.disable('x-powered-by');

app.use((req,res,next)=>{
  res.set({'Cache-Control':req.path.startsWith('/api/')?'no-store':'no-cache','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
    'Content-Security-Policy':"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'"});
  if(req.hostname!=='127.0.0.1' || req.originalUrl.length>8192) return res.sendStatus(400);
  next();
});
app.get(['/api/catalog','/api/catalog/parts/:part','/api/images/:id/:item'],async(req,res)=>{
  const file=req.params.item!==undefined;
  const args=file?z.strictObject({id:z.uuid(),item:z.uuid(),size:z.literal('thumb').optional()})
    .parse({...req.query,...req.params}):null;
  const input=args?null:query.parse({...req.query,...req.params});
  const c=await pool.connect();
  try {
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout='3s'");
    const data=args?await image(c,args.id,args.item,args.size==='thumb'):await catalog(c,input!);
    await c.query('COMMIT');
    if(!data) return res.sendStatus(404);
    if(args) return res.type('image/webp').send(data);
    res.json(data);
  } catch(e) {
    await c.query('ROLLBACK');
    throw e;
  } finally { c.release(); }
});
app.use(express.static(fileURLToPath(new URL('../../../frontend/storefront/',import.meta.url)),{dotfiles:'deny'}));
app.use((_req,res)=>res.sendStatus(404));
app.use(((err,_req,res,_next)=>{
  if(err instanceof z.ZodError || err instanceof URIError) return res.sendStatus(400);
  console.error('Storefront read failed',err.code);
  res.sendStatus(503);
}) as express.ErrorRequestHandler);
const port=Number(process.env.STOREFRONT_PORT??3012);
if(!Number.isInteger(port)||port<1024||port>65535) throw new Error('Invalid STOREFRONT_PORT');
const server=app.listen(port,'127.0.0.1',()=>console.log('http://127.0.0.1:'+port+'/'));
const stop=()=>server.close(()=>void pool.end());
process.once('SIGTERM',stop);
process.once('SIGINT',stop);
