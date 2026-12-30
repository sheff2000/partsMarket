import type pg from 'pg';

export type NamedPartScope={
  part_id:string;
  brand_id:string;
  brand_key:string;
  primary_number_id:string;
  primary_key:string;
  number_id:string;
  number_key:string;
};

const identity=`SELECT p.id AS part_id,p.brand_id,catalog.strict_key(b.name) AS brand_key,
  p.primary_number_id,primary_number.strict_key AS primary_key,n.id AS number_id,n.strict_key AS number_key
  FROM catalog.part_numbers n JOIN catalog.parts p ON p.id=n.part_id AND p.brand_id=n.brand_id
  JOIN catalog.brands b ON b.id=p.brand_id
  JOIN catalog.part_numbers primary_number ON primary_number.id=p.primary_number_id AND primary_number.part_id=p.id`;

export async function findNamedPartScope(pool:pg.Pool,brand:string,number:string) {
  const {rows}=await pool.query<NamedPartScope>(identity+`
    WHERE catalog.strict_key(b.name)=catalog.strict_key($1) AND n.strict_key=catalog.strict_key($2) LIMIT 2`,
  [brand,number]);
  return rows.length===1?rows[0]:undefined;
}

/** Check under lockEvidence's existing part and brand locks. */
export async function permitsNamedPart(db:pg.PoolClient,scope:NamedPartScope,partId:string) {
  const {rows:[current]}=await db.query<NamedPartScope>(identity+' WHERE p.id=$1 AND n.id=$2',[partId,scope.number_id]);
  return !!current && current.part_id===scope.part_id && current.brand_id===scope.brand_id
    && current.brand_key===scope.brand_key && current.primary_number_id===scope.primary_number_id
    && current.primary_key===scope.primary_key && current.number_key===scope.number_key;
}
