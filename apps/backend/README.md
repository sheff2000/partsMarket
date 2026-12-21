# Backend

Локальний сервіс Express 5 і TypeScript використовує PostgreSQL та Argon2id.
З кореня репозиторію підготуйте [БД](../../docs/operations/local-database.md)
та [першого власника](../../docs/operations/staff-admin.md). Команда
`npm run dev` запускає адмінпанель `/admin/` і JSON API `/api/`.

## Модулі в `src/`

| Модуль | Відповідальність |
| --- | --- |
| `app.ts`, `server.ts`, `password.ts` | HTTP, вхід, сесії, права персоналу та реєстрація маршрутів |
| `db/`, `cli/` | Підключення, міграції, права ролі застосунку та створення власника |
| `suppliers/`, `configuration/` | [Імпорт прайсів](../../docs/operations/supplier-imports.md), [зв’язки з каталогом](../../docs/operations/part-links.md) і курс USD |
| `catalog/`, `taxonomy/` | Деталі, бренди, номери, типи та категорії |
| `enrichment/` | [Черга завдань ШІ](../../docs/operations/ai-research.md), налаштування, ліміти й результати |
| `mcp/` | [Локальний STDIO-сервер і міст](../../docs/operations/mcp.md) для читання каталогу та імпорту чернеток Codex у шість блоків картки |
| `content/`, `specifications/`, `media/` | Тексти та джерела, характеристики, фото і схеми |
| `fitment/`, `relations/` | Автомобілі за модельними роками, застосовність і зв’язки запчастин |
| `preview/` | [Попередній перегляд](../../docs/architecture/0011-card-preview.md), переклади полів, SEO та ціна у гривнях |

Парсер прайсів працює в обмеженому дочірньому процесі. Публікація прайсу
виконується в одній транзакції. Стан даних картки та наступні завдання
описані в [плані картки](../../docs/plans/part-card.md).

## База та перевірки

Міграції з `migrations/` застосовує `partsmarket_owner`. Після `npm run db:migrate`
виконайте `npm run db:runtime` для оновлення прав `partsmarket_app`.
HTTP працює лише під цією обмеженою роллю. Команда `npm test` перевіряє
TypeScript та інтеграційні сценарії в тимчасових БД.
