'use strict';

const vehicleLabel=v=>[v.make,v.model,v.generation,v.market,v.body??v.details?.body,v.trim??v.details?.trim].filter(Boolean).join(' · ');
const vehicleLink=(id,year)=>catalogPath('parts','',new URLSearchParams({vehicle_id:id,model_year:String(year)}));
const compoundTrim=r=>/[,;/]/.test(r.details.trim);
const singleYear=r=>r.year_from && r.year_from===r.year_to;
const canRegister=r=>r.decision==='pending' && !r.stale && singleYear(r) && !compoundTrim(r);
const needsRegistration=r=>canRegister(r) && (!r.matched_year || r.new_engine);
const canLink=r=>canRegister(r) && r.verdict==='fits' && !r.conflict;
const fitGroup=r=>r.conflict?'disputed':r.certainty==='check'?'conditional':r.verdict;

// An annual summary is an index into separate claims, never a combination of their conditions.
function fitNames(names) {
  return [...new Map(names.filter(Boolean).map(name=>[name.toLowerCase(),name])).values()]
    .sort((a,b)=>a.localeCompare(b,'ru',{numeric:true})).join(', ');
}
function fitEngines(names) {
  const groups=new Map();
  for(const name of names.filter(Boolean)) {
    // Group only unambiguous displacement + cylinder descriptions for display.
    // Keep codes, fuel and layout visible. No inference of the missing attributes.
    const parts=name.match(/^(?:([a-z0-9-]+)\s+)?(\d[.,]\d+)\s*(?:л|L)[, ]+([LI]\d|\d цилиндра|\d цилиндров)(?:[, ]+(.+))?$/iu);
    if(!parts) {groups.set(name,[]);continue;}
    const [,code,litres,layout,extra]=parts;
    const count=layout.match(/\d/)[0];
    const base=litres.replace('.',',')+' л · '+count+' цил.';
    const details=[code,/^[LI]/i.test(layout)?layout:'',extra].filter(Boolean);
    if(!groups.has(base)) groups.set(base,[]);
    groups.get(base).push(...details);
  }
  return [...groups].map(([base,values])=>[base,fitNames(values)].filter(Boolean).join(' · ')).join(' / ');
}
function byModelYear(rows,key) {
  const groups=new Map();
  for(const row of rows) {
    const id=key(row);
    if(!groups.has(id)) groups.set(id,[]);
    groups.get(id).push(row);
  }
  return [...groups.values()];
}

async function vehicleDirectory() {
  const {vehicles}=await api('/api/fitment/vehicles');
  const rows=vehicles.flatMap(v=>v.years.map(year=>({...v,year,motors:v.engines[year]||[]}))).sort((a,b)=>
    a.make.localeCompare(b.make)||a.model.localeCompare(b.model)||b.year-a.year||a.market.localeCompare(b.market)||a.trim.localeCompare(b.trim));
  const host=el('div',{class:'fit-tables vehicle-list'}),result=el('div',{class:'help',role:'status'});
  const fields=[['make','Марка'],['model','Модель'],['year','Модельный год'],['market','Рынок'],
    ['generation','Поколение'],['body','Кузов'],['trim','Комплектация']];
  const filters=fields.map(([key,name])=>catalogSelect(name,'vehicle-'+key,[]));
  const selects=filters.map(f=>f.querySelector('select'));
  const search=taxonomySearch('Поиск по марке, модели, кузову или комплектации',()=>render());
  search.placeholder='Поиск по авто';
  function render() {
    let found=rows;
    fields.forEach(([key],i)=>{
      const select=selects[i],value=select.value;
      const values=[...new Set(found.map(r=>String(r[key])).filter(Boolean))];
      values.sort((a,b)=>key==='year'?Number(b)-Number(a):a.localeCompare(b,'ru'));
      select.replaceChildren(el('option',{value:''},'Все'),...values.map(v=>el('option',{value:v,selected:v===value},v)));
      const detail=key==='generation' || key==='body';
      filters[i].hidden=detail ? !selects[1].value || !values.length ||
        (values.length===1 && found.every(r=>r[key])) : i>=3 && !values.length;
      select.disabled=filters[i].hidden || !values.length;
      if(select.disabled) select.value='';
      if(select.value) found=found.filter(r=>String(r[key])===select.value);
    });
    found=found.filter(r=>taxonomyMatches(vehicleLabel(r)+' '+r.year+' '+r.motors.join(' '),search.value));
    const annual=byModelYear(found,r=>r.model_id+'-'+r.year);
    result.textContent='Моделей по годам · '+annual.length;
    host.replaceChildren();
    if(!found.length) {
      host.append(el('p',{class:'muted'},rows.length?'Измените условия поиска.':'Подтвердите подходящие автомобили в карточке запчасти.'));
      return;
    }
    const details=fields.slice(3).filter(([key])=>found.some(r=>r[key]));
    if(found.some(r=>r.motors.length)) details.push(['motors','Двигатель']);
    const titles=['Модельный год','Автомобиль',...details.map(([,name])=>name),'Подбор'];
    const grid=el('table',{class:'fit-table'},el('thead',{},el('tr',{},titles.map(t=>el('th',{scope:'col'},t)))));
    host.append(grid);
    let shown=0;
    const more=el('button',{type:'button',onClick:page},'Показать ещё');
    function page() {
      for(const group of annual.slice(shown,shown+100)) {
        const r=group[0];
        const link=v=>catalogLink('Запчасти',vehicleLink(v.id,v.year),{'aria-label':'Запчасти · '+vehicleLabel(v)+' · '+v.year});
        const scopes=el('tr',{class:'fit-note',hidden:true},el('td',{colSpan:titles.length},group.map(v=>
          el('div',{class:'fit-scope'},el('span',{},[v.market,v.generation,v.body,v.trim,...v.motors].filter(Boolean).join(' · ')||'Только модель и год'),link(v)))));
        const toggle=el('button',{type:'button',class:'fit-more','aria-expanded':'false',onClick:()=>{
          scopes.hidden=!scopes.hidden;toggle.setAttribute('aria-expanded',String(!scopes.hidden));
          toggle.textContent=scopes.hidden?'Условия · '+group.length:'Свернуть';
        }},'Условия · '+group.length);
        const values=[r.year,el('strong',{},r.make,' ',r.model),...details.map(([key])=>
          key==='motors'?fitEngines(group.flatMap(v=>v.motors)):fitNames(group.map(v=>v[key]))),group.length===1?link(r):toggle];
        grid.append(el('tbody',{},el('tr',{class:'fit-row'},values.map((v,i)=>
          el('td',{'data-label':titles[i],class:v?'':'fit-empty'},v||'—'))),group.length>1?scopes:null));
      }
      shown+=100;
      if(shown<annual.length) host.append(more);else more.remove();
    }
    page();
  }
  selects.forEach((select,i)=>select.onchange=()=>{selects.slice(i+1).forEach(s=>s.value='');render();});
  const reset=el('button',{type:'button',onClick:()=>{selects.forEach(s=>s.value='');search.value='';render();}},'Сбросить');
  render();
  return section('Автомобили',el('div',{class:'vehicle-directory'},
    el('p',{class:'help'},'В строке собраны сведения за модельный год. Откройте «Условия», чтобы увидеть сочетания комплектаций, двигателей и рынков.'),
    el('div',{class:'vehicle-filters'},filters),el('div',{class:'actions'},search,reset),result,host));
}

const verdictLabel={fits:'Подходит',excluded:'Не подходит',uncertain:'Недостаточно данных'};
const fitRange=(a,b)=>a && a===b?String(a):a||b?(a||'…')+'–'+(b||'…'):'';

// Keep every assertion tied to its own source and scope. A range is not an annual verification.
function fitmentTables(rows,language,controls) {
  const t=(ru,uk)=>language==='uk'?uk:ru;
  const root=el('div',{class:'fit-tables'+(controls?' fit-review':'')});
  const lines=(first,second)=>first||second?el('div',{},first||second,first&&second?el('small',{},second):null):null;
  const join=values=>values.filter(Boolean).join(' · ');
  const columns=[
    ['year',t('Модельный год','Модельний рік'),r=>{
      const dates=fitRange(r.details.production_from,r.details.production_to);
      const check=controls && has('catalog.manage') && canRegister(r)?el('input',{type:'checkbox',value:r.id,class:'fit-select',
        'aria-label':'Выбрать · '+vehicleLabel(r)+' · '+r.year_from+' · '+r.source_name}):null;
      return lines(el('div',{class:'fit-year-value'},check,el('strong',{},fitRange(r.year_from,r.year_to)||'—')),
        join([controls && r.source_year_from?'Из '+fitRange(r.source_year_from,r.source_year_to):'',dates && t('Выпуск ','Випуск ')+dates]));
    }],
    ['model',t('Автомобиль','Автомобіль'),r=>lines([r.make,r.model].join(' '),r.generation)],
    ['trim',t('Комплектация','Комплектація'),r=>{
      const trim=r.details.trim,mod=r.modification;
      const detail=trim && mod.endsWith(' '+trim)?mod.slice(0,-trim.length).trim():mod;
      return lines(trim,detail!==trim?detail:'');
    }],
    ['engine',t('Двигатель и кузов','Двигун і кузов'),r=>lines(r.details.engine,join([r.details.body,r.details.transmission,r.details.drive]))],
    ['market',t('Рынок и опции','Ринок та опції'),r=>lines(r.market,r.details.equipment)],
  ].filter(([key])=>key==='trim'?rows.some(r=>r.modification||r.details.trim):
    key==='engine'?rows.some(r=>r.details.engine||r.details.body||r.details.transmission||r.details.drive):
    key==='market'?rows.some(r=>r.market||r.details.equipment):true);
  const headers=columns.map(([key,title])=>[key,title]);
  if(controls) headers.push(['source','Источник'],['registry','Рубрикатор'],['decision','Проверка']);
  const groups={fits:controls || rows.some(r=>r.source_url)?t('Подходит','Підходить'):t('Точно подходит','Точно підходить'),
    conditional:t('Требует уточнения','Потребує уточнення'),disputed:'Спорные данные',uncertain:'Недостаточно данных',excluded:t('Не подходит','Не підходить')};
  const annual=r=>r.year_from && r.year_from===r.year_to?0:1;
  const compact={year:t('Год','Рік'),model:'Авто',trim:t('Версия','Версія')};
  const annualRows=rows.flatMap(r=>{
    if(!r.source_url || !r.year_from || !r.year_to || r.year_from===r.year_to) return [r];
    return Array.from({length:Number(r.year_to)-Number(r.year_from)+1},(_,i)=>({...r,
      source_year_from:r.year_from,source_year_to:r.year_to,year_from:Number(r.year_from)+i,year_to:Number(r.year_from)+i}));
  });
  const ordered=annualRows.sort((a,b)=>a.make.localeCompare(b.make)||a.model.localeCompare(b.model)||
    annual(a)-annual(b)||(a.year_from??Infinity)-(b.year_from??Infinity)||(a.year_to??Infinity)-(b.year_to??Infinity)||
    a.market.localeCompare(b.market)||a.details.trim.localeCompare(b.details.trim)||a.modification.localeCompare(b.modification)||(a.url||'').localeCompare(b.url||''));
  for(const [verdict,label] of Object.entries(groups)) {
    const items=ordered.filter(r=>fitGroup(r)===verdict);
    if(!items.length) continue;
    const batches=controls?byModelYear(items,r=>singleYear(r)
      ?JSON.stringify([r.make.toLowerCase(),r.model.toLowerCase(),r.year_from]):r.id):items.map(r=>[r]);
    const grid=el('table',{class:'fit-table '+verdict},
      el('caption',{},label,controls?' · '+batches.length+(batches.length!==items.length?' · Строк источников '+items.length:''):''),
      el('thead',{},el('tr',{},headers.map(([key,title])=>el('th',{scope:'col',class:'fit-'+key},
        compact[key]?[el('span',{class:'fit-full'},title),el('span',{class:'fit-compact'},compact[key])]:title)))));
    function cells(values,cls='') {
      return el('tr',{class:'fit-row '+cls},headers.map(([key,title],index)=>
        el('td',{class:'fit-'+key+(values[index]?'':' fit-empty'),'data-label':title},values[index]||'—')));
    }
    for(const batch of batches) {
      const body=el('tbody');
      grid.append(body);
      const first=batch[0];
      if(batch.length>1) {
        const current=batch.filter(r=>!r.stale);
        const pending=current.filter(r=>r.decision==='pending').length;
        const approved=current.filter(r=>r.decision==='confirmed' && !r.conflict).length;
        const stale=batch.length-current.length;
        const additions=current.filter(needsRegistration);
        const summary={
          year:el('strong',{},first.year_from),
          model:lines(first.make+' '+first.model,fitNames(current.map(r=>r.generation))),
          trim:fitNames(current.flatMap(r=>r.details.trim.split(/[,;/]/).map(s=>s.trim()))),
          engine:lines(fitEngines(current.map(r=>r.details.engine)),fitNames(current.map(r=>r.details.body))),
          market:fitNames(current.map(r=>r.market)),
          source:lines('Страниц · '+new Set(batch.map(r=>r.source_id)).size,stale?'Сверить заново · '+stale:''),
          registry:!current.length?'—':first.known_year?lines('Год есть',additions.length?'Дополнить · '+additions.length:''):
            first.matched_model?'Новый год':'Новая модель',
        };
        const toggle=el('button',{type:'button',class:'fit-expand','aria-expanded':'false',
          'aria-label':'Строки источников · '+first.make+' '+first.model+' '+first.year_from+' · '+label,
          onClick:()=>{
            const open=body.classList.toggle('fit-open');
            toggle.setAttribute('aria-expanded',String(open));
            toggle.textContent=open?'Свернуть':'Открыть · '+batch.length;
          }},'Открыть · '+batch.length);
        summary.decision=lines(toggle,join([approved?'Проверено '+approved:'',pending?'Ожидают '+pending:'']));
        const line=cells(headers.map(([key])=>summary[key]),'fit-annual');
        body.className='fit-batch';
        body.append(line);
        if(verdict==='disputed' || batch.some(r=>controls.open.has(r.id))) toggle.click();
      }
      for(const row of batch) {
        const values=columns.map(([,,value])=>value(row));
        const note=el('td',{colSpan:headers.length});
        const more=el('tr',{class:'fit-note',hidden:!!controls},note);
        if(controls) values.push(...controls(row,more,note));
        else if(row.source_url) {
          note.append(sourceLink({url:row.source_url,source_name:new URL(row.source_url).hostname}),row.note?' · '+row.note:'');
        } else if(row.derived) note.append(t('Уточните совместимость с этой версией по VIN.','Уточніть сумісність із цією версією за VIN.'));
        else if(row.note) note.append(row.note);
        const line=cells(values);
        if(row.id) line.dataset.claim=row.id;
        body.append(line);
        if(note.childNodes.length) body.append(more);
      }
    }
    root.append(grid);
  }
  return root;
}

function fitmentBlock(part,actions) {
  const path='/api/fitment/parts/'+part.id, manage=has('catalog.manage');
  const count=el('span'),launch=el('span'),list=el('div'),editor=el('dialog',{class:'fit-editor','aria-labelledby':'fit-title'});
  const status=el('div',{class:'pm-feedback',role:'status'});
  const button=(label,onClick,cls='')=>el('button',{type:'button',class:cls,onClick},label);
  const panel=el('details',{class:'pm-spec-panel pm-fitment',open:catalogLocation().params.get('block')==='fitment'},
    el('summary',{},'Подходящие автомобили',count),
    el('div',{class:'actions'},launch,manage?button('+ Автомобиль',()=>edit()):null),
    status,editor,list);
  const extra={engine:'Двигатель и код',modification:'Уточнение модификации',transmission:'Коробка',drive:'Привод',equipment:'Оборудование и опции'};
  const join=items=>items.filter(Boolean).join(' · ');
  let data,version=0,refreshDeferred=false;
  const selected=new Set();
  const selectionBar=el('div',{class:'fit-selection'});
  const identityOf=row=>join([vehicleLabel(row),row.details.engine,fitRange(row.year_from,row.year_to)]);
  function submitRows(rows,mode) {
    const refs=rows.map(r=>({id:r.id,revision:r.revision,source_revision:r.current_revision}));
    return api(path+'/confirm',{method:'POST',body:{part_revision:part.revision,brand_revision:part.brand_revision,rows:refs,mode}});
  }
  function directoryButton(row,error) {
    const add=button('Только в рубрикатор',()=>catalogSubmit(add,async()=>{
      const host=editor.open?editor.querySelector('form'):list;
      const restore=selected.size?{mode:selectionBar.querySelector('select').value,
        rows:new Map(data.claims.filter(r=>selected.has(r.id)).map(r=>[r.id,r]))}:null;
      host.inert=true;
      error.textContent='';
      try {
        data=await submitRows([row],'directory');
      } catch(e) {
        error.textContent=errorText(e);
        error.scrollIntoView({block:'nearest'});
        return;
      } finally {host.inert=false;}
      version++;
      refreshDeferred=false;
      if(editor.open) editor.close();
      render(restore);
      status.textContent=identityOf(row)+' в рубрикаторе. Связь с запчастью не создана.';
      const cell=list.querySelector('[data-claim="'+row.id+'"] .fit-registry>div');
      cell?.append(el('small',{},'Добавлено без связи с запчастью'));
      focusRow(row.id);
    }),'fit-directory catalog-write');
    add.setAttribute('aria-label','Только в рубрикатор · '+identityOf(row)+' · Без связи с запчастью');
    return add;
  }
  function conflictInfo(row) {
    if(!row.conflict) return null;
    const conflicts=(row.conflict_ids||[]).map(id=>data.claims.find(r=>r.id===id)).filter(Boolean);
    const condition=r=>el('div',{},el('strong',{},verdictLabel[r.verdict]),' · ',
      join([fitRange(r.year_from,r.year_to),r.market,r.generation,r.details.trim||'Комплектация не указана',
        r.details.body,r.details.engine,r.details.transmission,r.details.drive,r.details.equipment]),
      ' · ',sourceLink({url:r.url,source_name:new URL(r.url).hostname.replace(/^www\./,'')}));
    return el('div',{class:'fit-conflict'},
      el('strong',{},'Условия могут пересекаться. Подтверждение недоступно.'),
      condition(row),conflicts.map(condition),
      el('div',{},'Сверьте источники. Уточните условия и сохраните черновик для повторной проверки. Отклоняйте только ошибочные сведения.'));
  }
  function selectRows(restore) {
    const mode=el('select',{'aria-label':'Действие с выбранными автомобилями'},
      el('option',{value:'exact'},'Связать · Точно'),
      el('option',{value:'check'},'Связать · Требует уточнения'),
      el('option',{value:'directory'},'Только в рубрикатор'));
    const available=data.claims.filter(canRegister);
    const eligible=r=>mode.value==='directory'?needsRegistration(r):mode.value==='check'?!r.conflict && r.verdict!=='excluded':canLink(r);
    let candidates=[];
    const boxes=list.querySelectorAll('.fit-select');
    const total=el('span');
    const all=el('input',{type:'checkbox',onChange:()=>{
      for(const box of boxes) {
        if(box.hidden) continue;
        box.checked=all.checked;
        if(all.checked) selected.add(box.value);else selected.delete(box.value);
      }
      update();
    }});
    const confirm=button('',()=>catalogSubmit(confirm,async()=>{
      const rows=candidates.filter(r=>selected.has(r.id));
      if(!rows.length || rows.length>100) return;
      const action=mode.value;
      list.inert=true;
      message.textContent='Идёт подтверждение…';
      try {
        data=await submitRows(rows,action);
        version++;
        selected.clear();render();
        status.textContent=action==='directory'?'Обработано строк · '+data.processed+'. Автомобили добавлены без связи с запчастью.':
          (action==='check'?'Требует уточнения':'Точно')+' · Связано строк · '+data.confirmed;
        status.tabIndex=-1;status.focus();
      } catch(e) {message.textContent=errorText(e);}
      finally {list.inert=false;}
    }),'primary catalog-write');
    const message=el('span',{role:'status',class:'help'});
    function update() {
      for(const batch of list.querySelectorAll('.fit-batch')) {
        const n=batch.querySelectorAll('.fit-select:checked').length;
        const toggle=batch.querySelector('.fit-expand');
        if(n && !batch.classList.contains('fit-open')) toggle.click();
      }
      all.checked=!!selected.size && selected.size===candidates.length;
      all.indeterminate=!!selected.size && !all.checked;
      confirm.textContent=(mode.value==='directory'?'Добавить':'Связать')+' · '+selected.size;
      confirm.disabled=!selected.size || selected.size>100;
      const matched=candidates.filter(r=>selected.has(r.id)&&r.matched_year).length;
      message.textContent=selected.size>100?'За раз можно подтвердить до 100 строк.':
        mode.value==='directory'?'Без связи с запчастью. Решения по применяемости сохранятся.':
        selected.size?'Совпавших строк · '+matched+' из '+selected.size+'. Новые сведения дополнят рубрикатор.':
        !candidates.length?'Нет доступных строк. Смените действие или уточните данные.':'Отметьте проверенные строки.';
    }
    for(const box of boxes) box.onchange=()=>{
      if(box.checked) selected.add(box.value);else selected.delete(box.value);
      update();
    };
    mode.onchange=()=>{
      selected.clear();
      candidates=available.filter(eligible);
      total.textContent='Все доступные · '+candidates.length;
      all.disabled=!candidates.length;
      const ids=new Set(candidates.map(r=>r.id));
      for(const box of boxes) {box.checked=false;box.hidden=!ids.has(box.value);}
      for(const quick of list.querySelectorAll('.fits .fit-approve')) quick.hidden=mode.value!=='exact';
      update();
    };
    if(!available.some(canLink)) mode.value=available.some(r=>!r.conflict && r.verdict!=='excluded')?'check':'directory';
    if(restore) mode.value=restore.mode;
    selectionBar.replaceChildren(mode,el('label',{class:'check'},all,total),confirm,message);
    mode.onchange();
    if(restore) {
      for(const r of candidates) {
        const old=restore.rows.get(r.id);
        if(old && old.revision===r.revision && old.current_revision===r.current_revision) selected.add(r.id);
      }
      for(const box of boxes) box.checked=selected.has(box.value);
      update();
    }
  }
  function focusRow(id) {
    const target=list.querySelector('[data-claim="'+id+'"] .fit-decision .fit-edit');
    if(target) {
      const closed=target.closest('details:not([open])');
      if(closed) closed.open=true;
      target.closest('.fit-batch:not(.fit-open)')?.querySelector('.fit-expand').click();
      target.focus({preventScroll:true});
      target.closest('tr').scrollIntoView({block:'nearest'});
    }
  }
  function save(row,decision,claim,url,diagram_id,host,error,certainty='exact') {
    const body={part_revision:part.revision,brand_revision:part.brand_revision,revision:row.revision||'0',
      id:row.id,source_revision:row.current_revision,url:row.url||url,diagram_id:diagram_id||null,claim,decision,certainty};
    catalogSubmit(host,async()=>{
      host.inert=true;error.textContent='';
      try {
        data=await api(path,{method:'PUT',body});
      } catch(e) {
        error.textContent=errorText(e);
        error.scrollIntoView({block:'nearest'});
        return;
      } finally {host.inert=false;}
      version++;
      refreshDeferred=false;
      if(host.tagName==='FORM') editor.close();
      render();
      status.textContent=decision==='pending'?'Черновик сохранён.':decision==='rejected'?'Запись перенесена в «Отклонено». Её можно вернуть через «Вернуть в работу». ':certainty==='check' && claim.verdict!=='excluded'?'Связано · Требует уточнения.':'Сохранено · '+verdictLabel[claim.verdict]+'.';
      if(row.id) focusRow(row.id);
      else await Promise.all([actions.reloadContent('fitment'),actions.refreshSpecifications(),actions.refreshMedia()]);
    });
  }
  function controls(row,more,note) {
    const diagram=data.diagrams.find(d=>d.id===row.diagram_id);
    const verified=row.decision==='confirmed' && !row.stale && !row.conflict;
    const rejected=row.decision==='rejected';
    const state=rejected?'Отклонено':row.conflict?'Расхождение':row.stale?'Сверить заново':verified?(data.rechecks.some(r=>r.claim_id===row.id)?'Перепроверить':row.certainty==='check'?'Требует уточнения':row.certainty==='exact'?'Точно':'Подтверждено'):'На проверке';
    const identity=identityOf(row);
    const source=sourceLink({url:row.url,source_name:new URL(row.url).hostname.replace(/^www\./,'')});
    source.title=row.search_name||row.source_name;
    const toggle=button('Подробнее',()=>{
      more.hidden=!more.hidden;
      if(row.conflict && !more.hidden && !note.querySelector('.fit-conflict')) note.prepend(conflictInfo(row));
      toggle.setAttribute('aria-expanded',String(!more.hidden));
      toggle.textContent=more.hidden?'Подробнее':'Свернуть';
    },'fit-more');
    more.id='fit-note-'+row.id;
    toggle.setAttribute('aria-controls',more.id);toggle.setAttribute('aria-expanded','false');
    note.append(el('div',{},el('strong',{},source.title),row.note?el('div',{},row.note):null,
      row.modification?el('div',{},'Модификация · '+row.modification):null,
      row.findings&&!row.stale&&row.findings!==row.note?el('div',{},row.findings):null,
      diagram?el('div',{},diagram.title,' · Поз. ',diagram.callout):null,
      el('small',{},row.run_id && row.revision==='1'?'Поиск ИИ':row.author,' · ',date(row.updated_at)),
      verified && row.vehicle_id?catalogLink('Детали для этой версии',vehicleLink(row.vehicle_id,row.year_from)):null));
    const choice=el('div',{class:'fit-choice'});
    const error=el('div',{class:'fit-error',role:'alert'});
    if(row.conflict) choice.append(el('strong',{},verdictLabel[row.verdict]));
    if(manage && (canLink(row) || row.decision==='pending' && !row.stale && !row.conflict && row.verdict==='excluded')) {
      const approve=button(row.verdict==='excluded'?'Подтвердить исключение':row.matched_year?'Связать точно':'Добавить · Точно',()=>{
        const {make,model,generation,modification,year_from,year_to,market,verdict,note,details}=row;
        const claim={make,model,generation,modification,year_from:String(year_from??''),year_to:String(year_to??''),
          market,verdict,note,...details};
        save(row,'confirmed',claim,row.url,row.diagram_id,approve,error);
      },'fit-approve');
      approve.setAttribute('aria-label',approve.textContent+' · '+identity);
      choice.append(approve);
    } else choice.append(el('span',{class:'pm-state '+(verified && row.certainty!=='check' && state!=='Перепроверить'?'ready':rejected?'':'review')},state));
    if(manage) {
      const change=button(rejected?'Вернуть в работу':'Изменить',()=>edit(row),'fit-edit');
      change.setAttribute('aria-label',change.textContent+' · '+identity);
      choice.append(change);
    }
    choice.append(error);
    const match=!singleYear(row)?'Уточнить год':compoundTrim(row)?'Несколько версий':
      row.matched_year?row.new_engine?'Дополнить двигатель':'Есть в рубрикаторе':
      !row.matched_model?'Новая модель':!row.known_year?'Новый год':
      row.details.trim && !row.known_trim?'Новая комплектация':'Уточнение условий';
    const registry=el('div',{},row.matched_year && !compoundTrim(row) && (row.matched_vehicle!==row.matched_model || row.vehicle_id)
      ?catalogLink(match,vehicleLink(row.matched_vehicle,row.year_from)):match);
    if(manage && needsRegistration(row)) registry.append(directoryButton(row,error));
    if(manage && compoundTrim(row) && row.decision==='pending' && !row.stale) {
      const split=button('Разделить',()=>{
        const variants=row.details.trim.split(/[,;/]/).map(s=>s.trim());
        if(!confirm('Создать отдельные черновики для '+identity+'?\n'+variants.join(' · '))) return;
        catalogSubmit(split,async()=>{
          try {
            data=await api(path+'/split',{method:'POST',body:{part_revision:part.revision,brand_revision:part.brand_revision,
              rows:[{id:row.id,revision:row.revision,source_revision:row.current_revision}]}});
            version++;render();focusRow(row.id);
            status.textContent='Черновиков по комплектациям · '+variants.length;
          } catch(e) {error.textContent=errorText(e);}
        });
      },'fit-edit');
      registry.replaceChildren('Несколько версий',split);
    }
    return [el('div',{},source,toggle),registry,choice];
  }
  function render(restore=null) {
    const visible=data.claims.filter(r=>r.decision!=='rejected'),rejected=data.claims.filter(r=>r.decision==='rejected');
    const pending=visible.filter(r=>r.decision==='pending'||r.stale||r.conflict).length;
    count.textContent=visible.length?' · Строк '+visible.length+(pending?' · Проверить '+pending:''):'';
    controls.open=new Set([...list.querySelectorAll('.fit-open [data-claim]')].map(line=>line.dataset.claim));
    list.replaceChildren();
    selected.clear();
    if(visible.some(r=>r.conflict)) list.append(el('p',{class:'notice'},'Спорные строки исключены из подбора. Откройте «Подробнее», чтобы сравнить условия. «Только в рубрикатор» добавляет автомобиль без связи с запчастью.'));
    if(data.rechecks.length) {
      const review=el('details',{class:'fit-rechecks',open:true},
        el('summary',{},'Перепроверить применяемость · '+data.rechecks.length),
        el('p',{class:'help'},'В рубрикаторе появились уточнения. Пока они не проверены, в подборе действует отметка «Требует уточнения».'));
      const options=data.rechecks.map(r=>{
        const base=data.claims.find(c=>c.id===r.claim_id);
        return {make:base.make,model:base.model,market:r.market,generation:r.generation,year_from:r.model_year,year_to:r.model_year,
          details:{...base.details,trim:r.trim_name,engine:r.engine,body:r.body},modification:base.modification,
          parent:base,verdict:'uncertain',certainty:'check'};
      });
      options.sort((a,b)=>a.make.localeCompare(b.make)||a.model.localeCompare(b.model)||a.year_from-b.year_from||
        a.market.localeCompare(b.market)||a.details.trim.localeCompare(b.details.trim));
      for(const v of options) {
        const name=join([v.year_from,vehicleLabel(v),v.details.engine]);
        const verify=button('Проверить',()=>edit(v),'fit-verify');
        verify.setAttribute('aria-label','Проверить · '+name);
        review.append(el('div',{class:'fit-scope'},el('span',{},name),manage?verify:null));
      }
      list.append(review);
    }
    if(data.latest?.uncertainty) list.append(el('details',{class:'fit-summary'},
      el('summary',{},'Примечание последнего поиска'),el('p',{class:'notice'},data.latest.uncertainty)));
    if(data.latest?.total===0) list.append(el('p',{},'Последний поиск не дал подходящих сведений.'));
    if(visible.length) {
      const bulk=manage && visible.some(canRegister);
      list.append(el('p',{class:'help'},'В сводке собраны сведения за год. Откройте строки источников и проверьте сочетание рынка, комплектации и двигателя. «Из» указывает диапазон источника.'));
      if(bulk) list.append(selectionBar);
      list.append(fitmentTables(visible,'ru',controls));
      if(bulk) selectRows(restore);
    }
    if(rejected.length) list.append(el('details',{},el('summary',{},'Отклонено · ',rejected.length),fitmentTables(rejected,'ru',controls)));
  }
  async function refresh() {
    const n=++version;
    try {
      const next=await api(path);
      if(n!==version) return;
      data=next;
      if(editor.open) {refreshDeferred=true;editor.querySelector('.fit-error').textContent='Есть новые данные. Ввод сохранён в форме, проверьте источники.';return;}
      render();
    } catch(error) {status.textContent=errorText(error);}
  }
  actions.refreshFitment=refresh;
  async function edit(row={}) {
    if (editor.open) {status.textContent='Сохраните или отмените открытую правку.';return;}
    let vehicles;
    try {({vehicles}=await api('/api/fitment/vehicles'));} catch(error) {status.textContent=errorText(error);return;}
    if(!data || editor.open || !panel.isConnected) return;
    status.textContent='';
    const values={...row,...row.details};
    const field=(label,key,maxLength=100,props={})=>inputField(label,key,values[key]??'',{id:'fit-'+key,maxLength,...props});
    const keys=['make','model','market','generation','body','trim'];
    const car=el('div',{class:'fields'},field('Марка автомобиля','make',100,{required:true}),
      field('Модель','model',100,{required:true}),field('Рынок автомобиля','market'),field('Поколение','generation'),
      field('Кузов','body',120),field('Комплектация','trim',160));
    const inputs=[...car.querySelectorAll('input')];
    function suggest() {
      let candidates=vehicles;
      inputs.forEach((input,index)=>{
        const key=keys[index],id='options-'+key;
        let options=car.querySelector('#'+id);
        if(!options) {options=el('datalist',{id});car.append(options);input.setAttribute('list',id);}
        const names=new Set(candidates.map(v=>v[key]).filter(Boolean));
        options.replaceChildren(...[...names].map(value=>el('option',{value})));
        if(input.value.trim()) candidates=candidates.filter(v=>v[key].toLowerCase()===input.value.trim().toLowerCase());
      });
    }
    car.oninput=suggest;suggest();
    const diagrams=data.diagrams.map(d=>[d.id,join([d.title,d.code,d.configuration,'Поз. '+d.callout])]);
    const year={inputMode:'numeric',pattern:'[0-9]{4}',placeholder:'ГГГГ'};
    const error=el('div',{class:'fit-error',role:'alert',id:'fit-error'});
    function invalid(input,message) {
      input.after(error);error.textContent=message;
      input.setAttribute('aria-invalid','true');input.setAttribute('aria-describedby','fit-error');
      input.focus();error.scrollIntoView({block:'nearest'});
    }
    const certainty=catalogSelect('Связь с запчастью','certainty',[['exact','Точно'],['check','Требует уточнения']],
      row.certainty||'exact');
    const body=el('div',{class:'fit-fields'},
      el('h3',{id:'fit-title'},row.parent?'Перепроверить применяемость':row.id?identityOf(row):'Добавить автомобиль'),
      conflictInfo(row),
      row.parent?el('p',{class:'help'},'Исходная связь · ',vehicleLabel(row.parent),' · ',sourceLink(row.parent),
        '. Укажите источник для этой версии. Исходная связь сохранится.'):null,
      !row.id?field('Страница с данными','url',2048,{type:'url',required:true}):
        row.conflict?(row.findings && !row.stale?el('details',{},el('summary',{},'Описание источника'),row.findings):null):
        el('p',{},sourceLink(row),row.findings && !row.stale?' · '+row.findings:''),
      row.stale?el('p',{class:'notice'},'Источник, схема или артикул изменились. Сверьте сведения заново.'):null,
      el('p',{class:'help'},'Выберите версию из подсказок или введите новую. Для добавления в рубрикатор укажите один модельный год.'),
      row.source_year_from?el('p',{class:'help'},'Диапазон источника · ',fitRange(row.source_year_from,row.source_year_to),'. Изменения касаются только этой строки.'):null,
      car,el('div',{class:'fields'},field('Модельный год','year_from',4,year),
        catalogSelect('Применяемость','verdict',Object.entries(verdictLabel),row.verdict||'uncertain')),
      certainty,
      (!row.id && !row.parent) || (row.id && row.year_from!==row.year_to)?el('details',{open:!!row.id},
        el('summary',{},'Источник указывает диапазон лет'),field('До модельного года включительно','year_to',4,year),
        el('p',{class:'help'},'Сохраните диапазон черновиком. Для каждого года появится отдельная строка.')):null,
      el('details',{open:!!row.diagram_id || Object.values(row.details||{}).some(Boolean)},
        el('summary',{},'Даты выпуска, оснащение и схема'),
        el('div',{class:'fields'},field('Выпуск с','production_from',10,{placeholder:'ГГГГ-ММ или ГГГГ-ММ-ДД'}),
          field('Выпуск по','production_to',10,{placeholder:'ГГГГ-ММ или ГГГГ-ММ-ДД'}),
          Object.entries(extra).map(([key,title])=>field(title,key,{modification:160,engine:160,equipment:400}[key]||100))),
        diagrams.length?catalogSelect('Подтверждённая позиция на схеме','diagram_id',[['','Без связи'],...diagrams],row.diagram_id):null),
      field('Условия, сомнения или причина отклонения','note',1200,{tag:'textarea',rows:2}),
      row.id?el('div',{class:'help'},row.decision==='rejected'?'Проверьте условия и сохраните черновик или подтвердите запись.':
        (row.vehicle_id?'Сохранение черновика или отклонение снимет связь с авто. ':'')+'Отклонённую запись можно вернуть из раздела «Отклонено».'):null,
      error);
    const register=needsRegistration(row)?directoryButton(row,error):null;
    const directoryHint='«Только в рубрикатор» добавит автомобиль без связи с запчастью.';
    const hint=register?el('div',{class:'fit-directory-hint',role:'status'},directoryHint):null;
    const form=el('form',{},body,el('div',{class:'actions'},hint,
        row.conflict?null:el('button',{type:'submit',class:'primary',value:'confirmed'},'Подтвердить'),
        register,
        el('button',{type:'submit',class:row.conflict?'primary':'',value:'pending'},'Сохранить черновик'),
        row.id && row.decision!=='rejected'?el('button',{type:'submit',value:'rejected'},'Отклонить'):null,button('Закрыть без сохранения',()=>editor.close())));
    const f=form.elements;
    function sync(event){
      const excluded=f.verdict.value==='excluded', uncertain=f.verdict.value==='uncertain';
      certainty.hidden=excluded || !!row.conflict;
      if(row.conflict) return;
      f.certainty.querySelector('[value=exact]').disabled=uncertain;
      if(uncertain) f.certainty.value='check';
      else if(row.parent && !excluded && f.verdict.value==='fits' && event?.target===f.verdict) f.certainty.value='exact';
      form.querySelector('[value=confirmed]').textContent=excluded?'Подтвердить исключение':
        f.certainty.value==='check'?'Связать с уточнением':'Связать точно';
    }
    f.verdict.onchange=f.certainty.onchange=sync;sync();
    const original=new FormData(form);
    form.oninput=()=>{
      if(register) {
        register.disabled=[...new FormData(form)].some(([name,value])=>original.get(name)!==value);
        hint.textContent=register.disabled?'Чтобы добавить автомобиль отдельно, сначала сохраните изменения в черновике.':directoryHint;
      }
      if(!refreshDeferred) error.textContent='';
      const field=form.querySelector('[aria-invalid=true]');
      if(field) {
        field.removeAttribute('aria-invalid');field.removeAttribute('aria-describedby');
        form.querySelector('.fit-fields').append(error);
      }
    };
    form.onkeydown=e=>{
      if(e.key==='Enter' && e.target.tagName==='INPUT') {e.preventDefault();form.requestSubmit(form.querySelector('[value=pending]'));}
    };
    form.onsubmit=e=>{
      e.preventDefault();
      const decision=e.submitter?.value||'pending';
      if(row.conflict && decision==='confirmed') return;
      const {url,diagram_id,certainty,...claim}=formValues(form);
      if(row.id && row.year_from && !row.year_to && claim.year_from===String(row.year_from) && !claim.year_to && decision==='confirmed')
        return invalid(f.year_to,'Источник указывает только начало диапазона. Для подтверждения укажите проверенный год в обоих полях.');
      if(decision==='rejected'&&!claim.note.trim()) return invalid(f.note,'Укажите причину отклонения.');
      if(!claim.year_to && !(row.id && row.year_from && !row.year_to && decision!=='confirmed')) claim.year_to=claim.year_from;
      if(decision==='confirmed' && claim.verdict!=='excluded' && !claim.year_from) return invalid(f.year_from,'Уточните модельный год.');
      if(decision==='confirmed' && claim.verdict!=='excluded' && /[,;/]/.test(claim.trim)) return invalid(f.trim,'Для версии нужна одна комплектация.');
      if(claim.year_from&&claim.year_to&&claim.year_from>claim.year_to) {
        return invalid(f.year_to,'Начальный год больше конечного.');
      }
      if(claim.year_from && claim.year_to && claim.year_from!==claim.year_to && (row.id || decision==='confirmed'))
        return invalid(f.year_to,'Сохраните диапазон новым черновиком или укажите один год.');
      save(row,decision,claim,url,diagram_id,form,error,certainty);
    };
    editor.oncancel=e=>{if(form.inert)e.preventDefault();};
    editor.onclose=()=>{
      editor.replaceChildren();
      if(refreshDeferred) {refreshDeferred=false;render();if(row.id) focusRow(row.id);}
    };
    editor.replaceChildren(form);editor.showModal();
  }
  refresh();
  return {panel,launch};
}
