import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const target = new URL('../.env', import.meta.url);
const content = [
  '# Generated for local development. Never commit this file.',
  'POSTGRES_HOST=127.0.0.1',
  'POSTGRES_PORT=5433',
  'POSTGRES_DB=partsmarket',
  'POSTGRES_USER=partsmarket_owner',
  `POSTGRES_PASSWORD=${randomBytes(24).toString('hex')}`,
  '',
].join('\n');

try {
  writeFileSync(target, content, { flag: 'wx', mode: 0o600 });
  console.log('Created private .env with a random local database password.');
} catch (error) {
  if (error.code === 'EEXIST') {
    console.log('.env already exists; left unchanged.');
  } else {
    throw error;
  }
}
