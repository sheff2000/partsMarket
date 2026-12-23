import { createRuntimePool } from '../db/runtime.js';
import { fitmentReport } from '../fitment/report.js';

const pool=createRuntimePool();
try {
  console.log(JSON.stringify(await fitmentReport(pool),null,2));
} catch (error) {
  if(error instanceof Error && 'code' in error && /^[A-Z0-9_]+$/.test(String(error.code)))
    console.error('Код ошибки',error.code);
  console.error('Не удалось рассчитать применяемость. Проверьте подключение, схему 0039 и доступ роли приложения.');
  process.exitCode=1;
} finally {
  await pool.end();
}
