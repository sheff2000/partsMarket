import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { baseVehicle } from './model.js';
import { checkCodes, researchRestrictions } from './checks.js';

const text=(n:number)=>z.string().trim().max(n).refine(v=>!v.includes('\0')).transform(s=>s.replace(/\s+/g,' '));
const year=z.union([z.literal(''),z.string().regex(/^\d{4}$/).refine(v=>Number(v)>=1886 && Number(v)<=2200)]);
const production=z.union([z.literal(''),z.iso.date(),z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)]);
export const vehicleName=text(100).refine(v=>/[\p{L}\p{N}]/u.test(v));
export const claimFields={
  make:vehicleName,model:vehicleName,generation:text(100),modification:text(160),
  year_from:year,year_to:year,market:text(100),verdict:z.enum(['fits','excluded','uncertain']),note:text(1200),
  production_from:production,production_to:production,engine:text(160),body:text(120),trim:text(160),
  transmission:text(100),drive:text(100),equipment:text(400),
};
export const claim=z.strictObject(claimFields).refine(d=>
  (!d.year_from || !d.year_to || (d.year_from<=d.year_to && +d.year_to- +d.year_from<60)) &&
  (!d.production_from || !d.production_to || d.production_from<=d.production_to.padEnd(10,'9')));
export type Claim=z.infer<typeof claim>;

// Validate rows separately from the provider schema to keep valid siblings.
export const proposed=z.strictObject({
  make:z.string(),model:z.string(),generation:z.string(),modification:z.string(),
  year_from:z.string(),year_to:z.string(),market:z.string(),verdict:claimFields.verdict,note:z.string(),
  production_from:z.string(),production_to:z.string(),engine:z.string(),body:z.string(),trim:z.string(),
  transmission:z.string(),drive:z.string(),equipment:z.string(),source_url:z.string(),
});
const checks=z.array(z.enum(checkCodes));
const restriction=z.enum(researchRestrictions);
export const yearBasis=z.enum(['listed','range','open','production','indirect']);
export const yearInstructions=[
  'Используй базовую модель. Например, для Honda Accord Hybrid укажи модель Accord и гибридную силовую установку в engine. У Audi Q7 4M и Subaru Impreza GK укажи 4M и GK в generation. При неясном значении индекса не сокращай модель.',
  'Заполни year_basis отдельно для каждой модели, версии и страницы. Для listed и range укажи в basis точный модельный год YYYY или диапазон YYYY–YYYY этой строки. Даты выпуска и пояснения о соседних годах туда не включай.',
  'listed — один прямо указанный модельный год. Заполни year_from и year_to одинаково. Перечень отдельных лет разбей на строки, сохрани пропуски. range — непрерывный закрытый диапазон модельных лет, прямо указанный для этого артикула и исполнения. Границы должны различаться.',
  'open — период без подтверждённого начала или конца. Не подставляй текущий год, оставь неизвестную границу пустой. production — известны даты выпуска, заполни production_from и production_to с доступной точностью, оба модельных года оставь пустыми.',
  'indirect — косвенная привязка года по поколению, общему заголовку или аналогу. При сомнении укажи uncertain. Явные исключения сохраняй как excluded. open, production и indirect останутся справочно.',
  'Таблица недавних покупок, дата покупки, конец периода в текущем году без явного подтверждения и один автомобиль из объявления не доказывают модельные годы. Ищи таблицу применяемости по точному артикулу. Если её нет и нет прямого указания, ставь indirect.',
  'Каждую спорную границу выдели в отдельную строку. Общее пояснение о пропусках не дублируй в note подтверждённых лет. Условия конкретной версии и её неразобранные ограничения обязательно сохрани.',
].join(' ');
export const restrictionInstructions=[
  'Поле restriction заполняй только у fits при оговорке о коробке передач на странице для этого артикула, модели и года. В остальных случаях оставь пустую строку.',
  'Для прямого исключения МКПП используй no_manual и отдельное предложение «МКПП исключена.» в basis. Для прямого исключения АКПП — no_automatic и «АКПП исключена.».',
  'Если подтверждена только МКПП, для АКПП сведений нет, используй manual_only_evidence и отдельное предложение «Подтверждена МКПП, по АКПП нет данных.» в basis. В обратном случае — auto_only_evidence и «Подтверждена АКПП, по МКПП нет данных.». Не выводи запрет из отсутствия данных.',
].join(' ');
export const guidedProposal=proposed.extend({basis:z.string(),checks,restriction});
export const optionalGuidance={
  basis:z.string().trim().min(1).max(600).refine(s=>!s.includes('\0')).optional(),
  checks:checks.max(checkCodes.length).optional(),
  restriction:restriction.optional(),
  year_basis:yearBasis.optional(),
};
export const researchClaim=claim.safeExtend(optionalGuidance)
  .refine(d=>!d.restriction || (d.verdict==='fits' && !!d.basis))
  .refine(d=>d.year_basis!=='listed' || (!!d.basis && !!d.year_from && d.year_from===d.year_to))
  .refine(d=>d.year_basis!=='range' || (!!d.basis && !!d.year_from && d.year_from<d.year_to));
type ResearchClaim=z.infer<typeof researchClaim>;
export function conditions(d:ResearchClaim) {
  const {make,model,year_from,year_to,verdict,note,basis,checks,restriction,year_basis,...details}=d;
  return Object.fromEntries(Object.entries(details).filter(([,value])=>value));
}

type Run={id:string;part_id:string;brand_id:string;brand:string;number:string;started_by:string};
type Prior={same_run:boolean;guidance:Pick<ResearchClaim,'basis'|'checks'|'restriction'>|null};
function checkSet(codes:ResearchClaim['checks']) {
  return [...new Set(codes)].sort().join(',');
}

export function proposalHash(verdict:string,details:Record<string,string>,note:string,extra:string[]=[]) {
  // Match the order of validated input, including when a condition came
  // from a suffix or from jsonb, which has a different field order.
  const ordered=Object.fromEntries(Object.keys(claimFields).filter(k=>Object.hasOwn(details,k)).map(k=>[k,details[k]]));
  return createHash('sha256').update(JSON.stringify([verdict,ordered,note,...extra]).toLowerCase()).digest('hex');
}

export async function saveLeads(c:pg.PoolClient,run:Run,rows:(ResearchClaim & {source_url:string})[]) {
  let drafted=0,guidanceConflict=false;
  for(const {source_url,...d} of rows) {
    const normalized=baseVehicle(d,conditions(d));
    if(!normalized) {guidanceConflict=true;continue;}
    const {model,details}=normalized;
    // Older API jobs and MCP clients still work on schema 0044. Guidance
    // belongs to this observation, never to the identity of a fitment fact.
    const guidance=d.basis!==undefined || d.checks!==undefined || d.year_basis!==undefined
      ? {basis:d.basis??'',checks:[...new Set(d.checks)],...(d.restriction && {restriction:d.restriction}),
        ...(d.year_basis && {year_basis:d.year_basis})} : null;
    // Preserve annual keys across overlapping intervals and old imports.
    // Reference periods have no model year, so their bounds distinguish them.
    const annual=d.year_basis===undefined || d.year_basis==='listed' || d.year_basis==='range';
    const key=proposalHash(d.verdict,details,d.note,annual?[]:[d.year_basis!,d.year_from,d.year_to]);
    // The part is locked by the caller. Check rows skipped by ON CONFLICT,
    // including a single year shared by two otherwise disjoint intervals.
    const {rows:[result]}=await c.query<{drafted:number;prior:Prior[]}>(`WITH candidates AS (
      SELECT part_id,id AS source_id,revision,yr,
        jsonb_build_array(vehicles.name_key($3),vehicles.name_key($4),yr,$11::text)::text AS proposal_key
      FROM evidence.part_sources LEFT JOIN LATERAL generate_series($5::int,$6::int) yr ON ${annual}
      WHERE part_id=$1 AND url=$2 AND decision<>'rejected' AND brand_id=$13
        AND catalog.strict_key(brand_name)=catalog.strict_key($14) AND catalog.strict_key(number)=catalog.strict_key($15)
    ), added AS (
      INSERT INTO fitment.claims(part_id,source_id,source_revision,make,model,model_year,
        source_year_from,source_year_to,verdict,note,details,run_id,proposal_key,updated_by${guidance?',guidance':''})
      SELECT part_id,source_id,revision,$3,$4,yr,$5,$6,$7,$8,$9,$10,proposal_key,$12${guidance?',$16::jsonb':''}
      FROM candidates ON CONFLICT DO NOTHING RETURNING 1
    )
    SELECT (SELECT count(*)::int FROM added) AS drafted,
      coalesce(jsonb_agg(jsonb_build_object('same_run',f.run_id=$10,'guidance',to_jsonb(f)->'guidance')),'[]') AS prior
    FROM candidates JOIN fitment.claims f USING(part_id,source_id,proposal_key)`,
      [run.part_id,source_url,d.make,model,d.year_from||null,d.year_to||null,
        d.verdict,d.note,details,run.id,key,run.started_by,run.brand_id,run.brand,run.number,...(guidance?[guidance]:[])]);
    drafted+=result!.drafted;
    if(result!.prior.some(({same_run,guidance:old})=>
      (old?.restriction??'')!==(d.restriction??'') || checkSet(old?.checks)!==checkSet(d.checks) ||
      (same_run && (old?.basis??'')!==(d.basis??'')))) guidanceConflict=true;
  }
  return {drafted,guidanceConflict};
}
