import { randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';

export interface Credentials {
  read(): Promise<string>;
  save?(value: string): Promise<void>;
}

// The local admin server uses a private file outside web root. Tests inject an in-memory store.
export function localCredentials(provider: 'openai' | 'anthropic' = 'openai'): Credentials {
  const env = provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY;
  if (env) return { read: async () => env };
  const file = new URL('../../../../data/' + provider + '.key', import.meta.url);
  return {
    async read() {
      try { return (await readFile(file, 'utf8')).trim(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; }
    },
    async save(value) {
      const tmp = new URL('./' + randomUUID() + '.key', file);
      try {
        await writeFile(tmp, value, { mode: 0o600, flag: 'wx' });
        await rename(tmp, file);
      } finally { await unlink(tmp).catch(() => undefined); }
    },
  };
}
