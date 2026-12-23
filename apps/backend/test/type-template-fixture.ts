import type pg from 'pg';
import type { TemplatePayload } from '../src/content/template-copy.js';

export const radiatorTemplate:TemplatePayload={
  ru:{name:'Радиатор охлаждения двигателя',short_description:'Радиатор для контура охлаждения двигателя.',
    purpose:'Отводит тепло из системы охлаждения двигателя.',features:'',checks:'Сверьте размеры, расположение патрубков и креплений.'},
  uk:{name:'Радіатор охолодження двигуна',short_description:'Радіатор для контуру охолодження двигуна.',
    purpose:'Відводить тепло із системи охолодження двигуна.',features:'',checks:'Звірте розміри, розташування патрубків і кріплень.'},
};
export const wingTemplate:TemplatePayload={
  ru:{name:'Переднее крыло',short_description:'Передняя наружная панель кузова.',purpose:'Формирует внешнюю поверхность кузова.',
    features:'Расположено возле передней колесной арки.',checks:'Сверьте сторону установки, исполнение кузова и расположение креплений.'},
  uk:{name:'Переднє крило',short_description:'Передня зовнішня панель кузова.',purpose:'Формує зовнішню поверхню кузова.',
    features:'Розташоване біля передньої колісної арки.',checks:'Звірте бік встановлення, виконання кузова та розташування кріплень.'},
};

// Existing block-level regressions need a checked template for a synthetic
// type created after migrations. The live initial dictionary is seeded by
// the migration, and ordinary updates use the manager-facing operations.
export async function seedTypeTemplate(db:Pick<pg.Client,'query'>,typeId:string,typeName:string,actor:string,template:TemplatePayload) {
  await db.query(`WITH saved AS (
    INSERT INTO content.type_templates(type_id,revision,draft,draft_type_name,approved,approved_revision,
      approved_type_name,active_since_revision,updated_by,approved_by,approved_at)
    VALUES($1,1,$2,$3,$2,1,$3,1,$4,$4,clock_timestamp()) RETURNING *
  ) INSERT INTO content.type_template_versions(type_id,revision,method,snapshot,actor_id)
    SELECT type_id,revision,'baseline',to_jsonb(saved),updated_by FROM saved`,[typeId,template,typeName,actor]);
}
