import { createClient } from './client.js';
import { applyMigrations } from './migrations.js';

const client = createClient();
try {
  await client.connect();
  const applied = await applyMigrations(client);
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date.');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Migration failed.');
  process.exitCode = 1;
} finally {
  await client.end();
}
