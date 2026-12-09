# Інфраструктура

- `docker/compose.yaml` — локальна PostgreSQL 17, loopback-порт і постійний volume.
- `deploy/` — місце для майбутнього розгортання; сервер поки не використовується.

Запуск: `npm run local:init`, потім `npm run db:up` з кореня репозиторію.
Compose використовує кореневий `.env`. Секрети та файли БД не додаються до Git.
SQL-міграції застосунку знаходяться в `apps/backend/migrations/`.

Докладніше: [локальна БД](../docs/operations/local-database.md).
