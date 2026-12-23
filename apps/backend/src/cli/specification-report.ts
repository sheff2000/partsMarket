import { createRuntimePool } from '../db/runtime.js';
import { specificationReport } from '../specifications/report.js';

const pool=createRuntimePool();
try {
  console.log(JSON.stringify(await specificationReport(pool),null,2));
} catch (error) {
  if(error instanceof Error && 'code' in error && /^[A-Z0-9_]+$/.test(String(error.code)))
    console.error('Код ошибки',error.code);
  console.error('Не удалось рассчитать характеристики. Проверьте подключение, схему 0039 и доступ роли приложения.');
  process.exitCode=1;
} finally {
  await pool.end();
}
