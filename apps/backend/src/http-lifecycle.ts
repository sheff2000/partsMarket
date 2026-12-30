import { once } from 'node:events';
import type { Express } from 'express';
import type pg from 'pg';

/** Express callbacks also receive bind failures; rely on Node's event instead. */
export async function listenLocal(app:Express,port:number) {
  const server=app.listen(port,'127.0.0.1');
  await once(server,'listening');
  return server;
}

/** pg removes the failed idle client; a subsequent checkout opens a new one. */
export function observeDatabasePool(pool:pg.Pool,name:string) {
  const report=()=>console.error(`${name}: соединение с PostgreSQL прервано. Восстановление при следующем запросе.`);
  pool.on('error',report);
  // A checked-out client is not covered by pg-pool's idle error handler.
  // pg will reject queries on the failed connection and discard it on release.
  pool.on('acquire',client=>client.on('error',report));
  pool.on('release',(_error,client)=>client.off('error',report));
}
