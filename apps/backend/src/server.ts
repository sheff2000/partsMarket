import { drainResearch } from './enrichment/queue.js';
import { localCredentials } from './enrichment/credentials.js';
import { createApp } from './app.js';
import { createRuntimePool } from './db/runtime.js';
import { startCatalogJobWorker } from './suppliers/catalog-jobs.js';
import { startClassificationWorker } from './taxonomy/worker.js';
import { startFitmentWorker } from './fitment/worker.js';
import { startRelationWorker } from './relations/worker.js';
import { startGeneratedWorker } from './content/generated-worker.js';
import { startSpecificationWorker } from './specifications/worker.js';

const port = Number(process.env.ADMIN_PORT ?? 3000);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('ADMIN_PORT must be 1024..65535.');
const secureCookies = process.env.ADMIN_SECURE_COOKIES === 'true';
const origin = process.env.ADMIN_ORIGIN ?? `http://127.0.0.1:${port}`;
const url = new URL(origin);
if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw new Error('Invalid ADMIN_ORIGIN.');
if (url.protocol === 'https:' && !secureCookies) throw new Error('HTTPS requires ADMIN_SECURE_COOKIES=true.');
if (url.protocol === 'http:' && secureCookies) throw new Error('Secure cookies require HTTPS.');
const pool = createRuntimePool();
try {
  const check = await pool.query(`SELECT current_user, r.rolsuper, r.rolcreatedb, r.rolcreaterole FROM pg_roles r WHERE r.rolname=current_user`);
  const role = check.rows[0];
  if (role.current_user !== 'partsmarket_app' || role.rolsuper || role.rolcreatedb || role.rolcreaterole) throw new Error('Unsafe HTTP database role.');
  const research = { credentials: localCredentials(), anthropic: localCredentials('anthropic') };
  const app = await createApp(pool, { origin, secureCookies, research });
  void drainResearch(pool, research).catch(() => console.error('Research queue unavailable.'));
  const server = app.listen(port, '127.0.0.1', () => console.log(`partsMarket: ${origin}/admin/`));
  const stopCatalog = startCatalogJobWorker(pool);
  const stopFitment = startFitmentWorker(pool);
  const stopClassification = startClassificationWorker(pool);
  const stopRelations = startRelationWorker(pool);
  const stopCopies = startGeneratedWorker(pool);
  const stopSpecifications = startSpecificationWorker(pool);
  const stop = () => {
    void Promise.all([stopCatalog(), stopFitment(), stopClassification(), stopRelations(), stopCopies(), stopSpecifications()]).then(() => server.close(() => { void pool.end(); }));
  };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
} catch {
  await pool.end();
  console.error('Не удалось запустить админку. Проверьте БД, миграции и npm run db:runtime.');
  process.exitCode = 1;
}
