import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';

export const relationKind=z.enum(['original','replaced_by','replaces','alternative','pair','hardware','required_with',
  'optional_with','same_assembly','service_kit','repair_related']);
const text=(max:number)=>z.string().trim().max(max).refine(s=>!s.includes('\0'));
export const relation=z.strictObject({
  kind:relationKind,brand:text(200).refine(Boolean),number:text(200).refine(Boolean),name:text(500),
  conditions:text(1200),reason:text(1000),quantity:z.union([z.literal(''),z.string().regex(/^[1-9]\d{0,3}$|^10000$/)]),
});
export const proposal=z.strictObject({
  kind:relationKind,brand:z.string(),number:z.string(),name:z.string(),conditions:z.string(),reason:z.string(),
  quantity:z.string(),source_url:z.string(),
});

export const relationCertainty=z.enum(['confirmed','uncertain']);
export const relationBasisKind=z.enum(['manufacturer_replacement','oe_cross','catalog_alternative','paired','same_scheme',
  'explicit_installation','unknown']);
export const relationScope=z.strictObject({
  model:text(100),year:text(32),configuration:text(240),market:text(80),catalog_code:text(80),
});
export type { RelationScope } from './scope.js';
export const relationGuidance={
  certainty:relationCertainty.optional(),basis_kind:relationBasisKind.optional(),scope:relationScope.optional(),
};
export const documentedProposal=proposal.extend({certainty:relationCertainty,basis_kind:relationBasisKind});
export const scopedProposal=documentedProposal.extend({scope:relationScope});
export const researchRelation=relation.extend(relationGuidance);
type ResearchRelation=z.infer<typeof researchRelation>;

const basisByRole:Record<z.infer<typeof relationKind>,z.infer<typeof relationBasisKind>>={
  replaced_by:'manufacturer_replacement',replaces:'manufacturer_replacement',
  original:'oe_cross',alternative:'catalog_alternative',pair:'paired',same_assembly:'same_scheme',
  hardware:'explicit_installation',required_with:'explicit_installation',optional_with:'explicit_installation',
  service_kit:'explicit_installation',repair_related:'explicit_installation',
};

// Incomplete guidance stays available for review. Older clients may omit both fields.
export function normalizeRelationGuidance<T extends ResearchRelation>(item:T):T {
  if(item.certainty===undefined && item.basis_kind===undefined && (!item.scope || !Object.values(item.scope).some(Boolean))) return item;
  const basis_kind=item.basis_kind??'unknown';
  const certainty=item.certainty==='confirmed' && basisByRole[item.kind]===basis_kind?'confirmed':'uncertain';
  return {...item,certainty,basis_kind};
}

export const relationEvidenceInstructions=[
  'На каждой строке укажи certainty=confirmed только когда страница прямо связывает оба точных артикула в указанной роли. Это подтверждение роли, а не обещание универсальной совместимости. При сомнении используй uncertain.',
  'Укажи basis_kind: manufacturer_replacement — явная замена изготовителем (направление обязательно), oe_cross — прямо указанный оригинальный номер для данного аналога, catalog_alternative — прямо указанная альтернатива, paired — конкретная парная деталь, same_scheme — две позиции в одном конкретном узле каталога, explicit_installation — прямо указанный крепёж, необходимость, комплект или рекомендация для ремонта, unknown — при неясном основании.',
  'Укажи в reason конкретное основание роли. В sources.findings для certainty=confirmed укажи точный номер второй детали и её роль, как на странице. В conditions оставь только подтверждённые условия применения связи, важные покупателю. Например, ограничение по комплектации, положению, количеству или направлению. Пустое conditions означает отсутствие указанных условий; оно не доказывает универсальную совместимость. Не помещай туда ссылки и комментарии о поиске или источниках.',
  'Из совпадения двух позиций на схеме следует только same_assembly. Наличие крепежа или комплекта на схеме само по себе не подтверждает поставку, обязательность, количество или взаимозаменяемость. Не выводи связи по цепочке замен и общему оригиналу. Не подставляй похожие или сокращённые номера.',
  'Найди достаточно прямых оснований для подбора и ремонта. Не расширяй список ради числа аналогов или позиций в узле. Сохраняй известные ограничения и противоречия. Номера новых карточек не создавай.',
].join(' ');

export const relationScopeInstructions=[
  'В scope отдельно сохрани точный контекст страницы, схемы или каталожной записи, где видна связь. model — обозначение модели, year — год/период точно как указан (не считай производственную дату модельным годом), configuration — исполнение, кузов, двигатели, трансмиссия и прочие коды, market — рынок, catalog_code — код конфигурации/каталога. Неизвестные поля оставь пустыми. Сохраняй оригинальные обозначения и ведущие нули.',
  'Указывай scope только из той же точной страницы, зафиксируй все использованные обозначения в sources.findings/reason. Контекст схемы не доказывает исключение других исполнений. В conditions оставляй отдельно реальные ограничения применимости связи (цвет/отделка, варианты установки, исключения, измерения, ограничения исполнения) и их проверки; не перекладывай ограничения в scope.',
].join(' ');

type Run={id:string;part_id:string;brand_id:string;brand:string;number:string;started_by:string};
type Guidance=Pick<ResearchRelation,'certainty'|'basis_kind'|'scope'>;
export async function saveRelations(c:pg.PoolClient,run:Run,rows:(ResearchRelation & {source_url:string})[]) {
  let drafted=0,guidanceConflict=false;
  for (const candidate of rows) {
    const item=normalizeRelationGuidance(candidate);
    const scope=item.scope && Object.values(item.scope).some(Boolean)?item.scope:undefined;
    const guidance=item.certainty!==undefined?{certainty:item.certainty,basis_kind:item.basis_kind,...(scope?{scope}:{})}:null;
    // Editorial wording may vary between searches. Keep differences in direction, scope and quantity.
    const identity=[item.kind,item.brand,item.number,item.conditions,item.quantity];
    const key=createHash('sha256').update(JSON.stringify(scope?[...identity,scope.model,scope.year,
      scope.configuration,scope.market,scope.catalog_code]:identity).toLowerCase()).digest('hex');
    // Replays must preserve the initial observations, including manual edits
    // and rejections. If new guidance disagrees with a saved observation, it
    // remains in the incoming result for review and cannot replace that row.
    const {rows:[result]}=await c.query<{drafted:number;prior:Guidance[]}>(`WITH candidates AS (
      SELECT s.part_id,s.id AS source_id,s.revision AS source_revision,$4::text AS proposal_key
      FROM evidence.part_sources s
      WHERE s.part_id=$1 AND s.url=$2 AND s.decision<>'rejected' AND s.brand_id=$13
        AND catalog.strict_key(s.brand_name)=catalog.strict_key($14) AND catalog.strict_key(s.number)=catalog.strict_key($15)
        AND NOT EXISTS (SELECT FROM catalog.part_numbers n WHERE n.part_id=$1
          AND n.strict_key=catalog.strict_key($7) AND catalog.strict_key($6)=catalog.strict_key($14))
    ), added AS (
      INSERT INTO relations.claims(part_id,source_id,source_revision,run_id,proposal_key,kind,
        brand,number,name,conditions,reason,quantity,updated_by${guidance?',guidance':''})
      SELECT part_id,source_id,source_revision,$3,proposal_key,$5,$6,$7,$8,$9,$10,$11,$12${guidance?',$16::jsonb':''}
      FROM candidates ON CONFLICT DO NOTHING RETURNING 1
    ) SELECT (SELECT count(*)::int FROM added) AS drafted,
      coalesce(jsonb_agg(coalesce(to_jsonb(r)->'guidance','{}'::jsonb)),'[]') AS prior
      FROM candidates JOIN relations.claims r USING(part_id,source_id,proposal_key)`,
    [run.part_id,item.source_url,run.id,key,item.kind,item.brand,item.number,item.name,
      item.conditions,item.reason,item.quantity||null,run.started_by,run.brand_id,run.brand,run.number,...(guidance?[guidance]:[])]);
    drafted+=result!.drafted;
    if(guidance && result!.prior.some(prior=>prior.certainty!==guidance.certainty || prior.basis_kind!==guidance.basis_kind))
      guidanceConflict=true;
  }
  return {drafted,guidanceConflict};
}
