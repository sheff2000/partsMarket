import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const action = process.argv[2];
if (action !== 'up' && action !== 'stop') {
  throw new Error('Expected local database action: up or stop.');
}

const root = fileURLToPath(new URL('../', import.meta.url));
const args = ['compose', '--env-file', '.env', '-f', 'infra/docker/compose.yaml'];
args.push(...(action === 'up' ? ['up', '-d', '--wait', '--wait-timeout', '60'] : ['stop']));
const result = spawnSync('docker', args, { cwd: root, stdio: 'inherit', timeout: 180_000 });
if (result.error) {
  console.error('Docker command could not finish. Check that the local Docker Engine is available.');
  process.exitCode = 1;
} else {
  process.exitCode = result.status ?? 1;
}
