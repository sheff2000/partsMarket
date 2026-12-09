import pg from 'pg';

/** HTTP processes must never fall back to the migration owner's credentials. */
export function runtimeDatabaseConfig(database = process.env.POSTGRES_DB): pg.PoolConfig {
  const port = Number(process.env.POSTGRES_PORT ?? '5433');
  if (!database || process.env.APP_DB_USER !== 'partsmarket_app' || !process.env.APP_DB_PASSWORD) {
    throw new Error('Нет настроек пользователя HTTP-сервиса. Выполните npm run db:runtime.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('POSTGRES_PORT must be a valid port number.');
  }
  return {
    host: process.env.POSTGRES_HOST ?? '127.0.0.1',
    port,
    database,
    user: process.env.APP_DB_USER,
    password: process.env.APP_DB_PASSWORD,
    application_name: 'partsmarket-http',
    connectionTimeoutMillis: 5000,
    max: 10,
  };
}

export function createRuntimePool(): pg.Pool {
  return new pg.Pool(runtimeDatabaseConfig());
}
