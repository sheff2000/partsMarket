# Backend

Локальний Express 5 / TypeScript сервіс, PostgreSQL та Argon2id.
Запускається з кореня: `npm run dev`; адреса `/admin/`, API `/api/`.

Інструкції: [локальна адмінпанель](../../docs/operations/staff-admin.md).
`npm test` перевіряє TypeScript та інтеграційні сценарії в тимчасових БД.
Міграції застосовуються owner-роллю; HTTP працює лише як `partsmarket_app`.

Постачальники та чернетки прайсів: [робочий сценарій](../../docs/operations/supplier-imports.md).
Парсер виконується в обмеженому дочірньому процесі, публікація — в одній транзакції.
