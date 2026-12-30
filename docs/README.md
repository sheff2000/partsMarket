# Документация partsMarket

Начните с [состояния проекта](plans/README.md), [итогов автоматизации v2](plans/catalog-automation-v2.md)
и [карточки запчасти](plans/part-card.md).
Для работы с локальной версией откройте [инструкции](operations/README.md).

- [Требования и границы](requirements/README.md)
- [Backend](../apps/backend/README.md) и [интерфейс админки](../apps/frontend/README.md)
- [Проверки и аудиты](audits/README.md)

## Архитектурные решения

Номера документов в `architecture/` и миграций в `apps/backend/migrations/`
ведутся отдельно.

Актуальная физическая схема PostgreSQL определяется последовательностью
[SQL-миграций 0001–0068](../apps/backend/migrations/) и проверяется
интеграционными тестами. Архитектурные решения описывают назначение таблиц,
связей и правила обработки по предметным областям.

| Документ | Область |
| --- | --- |
| [0001](architecture/0001-repository-layout.md) | Структура репозитория |
| [0002](architecture/0002-staff-identity.md) | Учётные записи и доступ |
| [0003](architecture/0003-catalog-parts.md) | Бренды, детали и варианты артикула |
| [0004](architecture/0004-supplier-catalog-links.md) | Связи прайсов с каталогом и массовая обработка |
| [0005](architecture/0005-taxonomy.md) | Типы деталей, категории и классификация |
| [0006](architecture/0006-part-content.md) | Тексты карточки и источники |
| [0007](architecture/0007-part-specifications.md) | Идентификация и характеристики |
| [0008](architecture/0008-part-media.md) | Фото, схемы и права на показ |
| [0009](architecture/0009-vehicle-fitment.md) | Автомобили по модельным годам и применяемость |
| [0010](architecture/0010-part-relations.md) | Оригиналы, аналоги, замены и сопутствующие детали |
| [0011](architecture/0011-card-preview.md) | Предпросмотр, переводы полей, цена и SEO |

Рабочие пояснения ведём на русском языке. Корневой README остаётся
на украинском. Имена каталогов и программных сущностей пишем на английском.
