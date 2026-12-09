import pg from 'pg';

export function databaseConfig(database = process.env.POSTGRES_DB): pg.ClientConfig {
  const port = Number(process.env.POSTGRES_PORT ?? '5433');
  if (!database || !process.env.POSTGRES_USER || !process.env.POSTGRES_PASSWORD) {
    throw new Error('Missing local database settings. Run npm run local:init first.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('POSTGRES_PORT must be a valid port number.');
  }
  return {
    host: process.env.POSTGRES_HOST ?? '127.0.0.1',
    port,
    database,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    application_name: 'partsmarket-local-migrations',
    connectionTimeoutMillis: 5000,
  };
}

export function createClient(database?: string): pg.Client {
  return new pg.Client(databaseConfig(database));
}
