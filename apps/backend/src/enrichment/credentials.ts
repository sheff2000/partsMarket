import { randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';

export interface Credentials {
  read(): Promise<string>;
  save?(value: string): Promise<void>;
}

// The local admin server uses a private file outside web root. Tests inject an in-memory store.
export function localCredentials(): Credentials {
  if (process.env.OPENAI_API_KEY) return { read: async () => process.env.OPENAI_API_KEY! };
  const file = new URL('../../../../data/openai.key', import.meta.url);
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
