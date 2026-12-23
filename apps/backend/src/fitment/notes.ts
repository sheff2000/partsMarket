// Only complete, known service messages can be cleared without reading the
// original observation. A suffix, even after a full stop, may change the fit.
export function noteKind(note:string,make:string,model:string) {
  const text=note.trim().replace(/\s+/gu,' ');
  if(!text) return 'empty';
  if(text==='Сведения каталога о применяемости. Проверить год и исполнение по VIN.')
    return 'year_version';
  if(text===`Диапазон для ${make} ${model} по каталогу. Сверить исполнение по VIN, двигателю и коробке передач.`)
    return 'engine_transmission';
  return 'unresolved';
}

// Report a possible lost restriction. Never fill an engine or transmission
// from page-level prose, which may apply to a different vehicle or year.
export function needsEvidenceCheck(findings:string,details:Record<string,string>) {
  if(/(?:только для|за исключением|кроме |не подходит|исключая |не применя|без пакета|лишь для|лише для|крім |не підходить|\b(?:except|excluding|only for|not compatible|does not fit)\b)/iu.test(findings)) return true;
  const transmissions=findings.toUpperCase().match(/(?<!\p{L})(?:АКПП|МКПП|CVT)(?!\p{L})/gu)??[];
  return transmissions.some(t=>!details.transmission?.toUpperCase().split(/\s*[,/]\s*/).includes(t));
}

export function reminder(kinds:ReturnType<typeof noteKind>[]) {
  const gearbox=kinds.includes('engine_transmission'),year=kinds.includes('year_version');
  if(gearbox && year) return {ru:'Сверьте модельный год, комплектацию, двигатель и коробку передач.',
    uk:'Звірте модельний рік, комплектацію, двигун і коробку передач.'};
  if(gearbox) return {ru:'Сверьте двигатель и коробку передач.',uk:'Звірте двигун і коробку передач.'};
  if(year) return {ru:'Сверьте модельный год и комплектацию.',uk:'Звірте модельний рік і комплектацію.'};
  return null;
}
