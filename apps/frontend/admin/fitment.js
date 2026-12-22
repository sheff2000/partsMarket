'use strict';

const verdictLabel={fits:'Подходит по источнику',excluded:'Не подходит',uncertain:'Недостаточно данных'};
const fitRange=(a,b)=>a && a===b?String(a):a||b?(a||'…')+'–'+(b||'…'):'';
function fitConditions(r,language='ru') {
  const d=r.details,dates=fitRange(d.production_from,d.production_to);
  return [...new Set([d.generation||r.generation,d.trim,d.modification||r.modification,
    d.body,d.engine,d.transmission,d.drive,d.equipment,dates && (language==='uk'?'Випуск ':'Выпуск ')+dates,r.note].filter(Boolean))].join(' · ');
}

// Retain each combination of conditions. Never combine trim from one page and engine from another.
function fitmentTables(rows,language) {
  const t=(ru,uk)=>language==='uk'?uk:ru;
  const {table,add}=carTable([[t('Год','Рік'),'fit-year'],[t('Автомобиль','Автомобіль')],[t('Применяемость и условия','Застосовність та умови')]]);
  const groups=new Map();
  for(const r of rows) {
    const year=fitRange(r.year_from,r.year_to)||'—',model=r.make+' '+r.model;
    const key=JSON.stringify([year,model]);
    if(!groups.has(key)) groups.set(key,{year,model,items:new Map()});
    const condition=fitConditions(r,language);
    const market=r.market||r.details.market||(r.certainty==='exact'?t('Все рынки','Усі ринки'):t('Рынок не указан','Ринок не вказано'));
    const [label,state]=r.verdict==='excluded'?[t('Не подходит','Не підходить'),'failed']:
      r.certainty==='exact'?[t('Точно подходит','Точно підходить'),'ready']:
      r.source_url && r.verdict==='fits'?[verdictLabel.fits,'running']:[t('Требует уточнения','Потребує уточнення'),'review'];
    const source=r.source_url?sourceLink({url:r.source_url,source_name:new URL(r.source_url).hostname}):null;
    groups.get(key).items.set(JSON.stringify([market,label,condition,r.source_url]),
      el('div',{class:'car-condition'},el('strong',{},market),' ',carState(label,state),condition?el('div',{},condition):null,source?el('small',{},source):null));
  }
  for(const g of groups.values()) add(el('strong',{},g.year),g.model,[...g.items.values()]);
  return el('div',{class:'fit-tables'},table);
}

function fitmentBlock(part,actions) {
  const path='/api/fitment/parts/'+part.id,manage=has('catalog.manage');
  const basis={part_revision:part.revision,brand_revision:part.brand_revision};
  const count=el('span'),launch=el('span'),list=el('div');
  const status=el('div',{class:'pm-feedback',role:'status',tabIndex:-1});
  const panel=el('section',{class:'panel pm-spec-panel pm-fitment'},
    el('h2',{},'Подходящие автомобили',count),
    el('div',{class:'actions'},launch,manage?carButton('Добавить вручную',()=>edit()):null),status,list);
  let data,version=0;
  const selected=new Set();
  function message(text,error=false) {
    status.className=error?'fit-error':'pm-feedback';
    status.textContent=text;
    status.focus({preventScroll:true});
    status.scrollIntoView({block:'nearest'});
  }
  async function refresh() {
    const n=++version;
    try {
      const result=await api(path);
      if(n===version) {data=result;render();}
    } catch(e) {if(n===version){actions.report('fitment',{error:true});message(errorText(e),true);}}
  }
  actions.refreshFitment=refresh;
  function evidence(r) {
    const state=r.stale?'Сверить заново':r.reference_reason?'Справочно':r.decision==='confirmed'?'Подтверждено':r.decision==='rejected'?'Отклонено':'На проверке';
    const action=r.decision==='rejected'?'Вернуть в работу':r.reference_reason==='missing_year'?'Указать год':
      r.reference_reason?'Проверить':'Изменить';
    return el('div',{class:'car-evidence'},el('div',{},
      r.reference_reason?el('strong',{class:'fit-reference-title'},vehicleLabel(r)):null,
      el('strong',{},r.details.market||(r.whole_year?'Все рынки':'Рынок не указан')),' · ',verdictLabel[r.verdict],' · ',state,
      el('div',{},fitConditions(r)||(r.whole_year?'Все исполнения':'Ограничения не указаны')),
      el('small',{},sourceLink({...r,source_name:new URL(r.url).hostname}),
        r.source_year_from!==r.source_year_to?' · '+fitRange(r.source_year_from,r.source_year_to):'',
        r.display_make!==r.make || r.display_model!==r.model?' · '+r.make+' '+r.model:'')),
      manage?carButton(action,()=>edit(r)):null);
  }
  function render() {
    const {groups,claims,latest}=data;
    const byId=new Map(claims.map(r=>[r.id,r]));
    const available=groups.filter(g=>g.selectable);
    const rejected=claims.filter(r=>r.decision==='rejected');
    const noYear=claims.filter(r=>r.reference_reason==='missing_year');
    const uncertain=claims.filter(r=>r.reference_reason==='unconfirmed');
    const linked=groups.filter(g=>g.certainty).length;
    const waiting=groups.filter(g=>g.pending || g.stale || g.conflict).length;
    actions.report('fitment',{value:'Связано · '+linked,filled:linked>0,
      review:groups.some(g=>g.conflict)?'Расхождения':waiting?'Проверить · '+waiting:null});
    count.textContent=' · Связано '+linked+(waiting?' · На проверке '+waiting:'');
    list.replaceChildren();
    if(latest) list.append(el('details',{class:'fit-summary'},
      el('summary',{},'Ограничения поиска ИИ · список может быть неполным'),
      el('p',{class:'help'},latest.uncertainty || 'Поиск охватывает только найденные источники.')));
    if(!groups.length) list.append(el('p',{class:'help'},noYear.length || uncertain.length?
      'Нет автомобилей для привязки. Дополнительные сведения сохранены ниже.':'Нет активных записей. Найдите автомобили с ИИ или добавьте вручную.'));
    const all=el('input',{type:'checkbox'});
    const submit=carButton('Сохранить связи',()=>catalogSubmit(submit,async()=>{
      const tokens=[...selected];
      try {
        const result=await api(path+'/confirm',{method:'POST',body:{...basis,tokens}});
        version++;data=result;selected.clear();render();
        message('Обработано автомобилей · '+result.processed+'. Связи требуют уточнения по исполнению.');
      } catch(e) {if(e.status===409) await refresh();message(errorText(e),true);}
    }),'primary');
    const summary=el('span',{role:'status'});
    const inputs=new Map();
    for(const token of selected) if(!available.some(g=>g.token===token)) selected.delete(token);
    function update() {
      for(const [token,input] of inputs) input.checked=selected.has(token);
      all.checked=selected.size===available.length;
      all.indeterminate=selected.size>0 && !all.checked;
      submit.disabled=!selected.size || selected.size>100;
      submit.textContent='Сохранить связи · '+selected.size;
      const chosen=available.filter(g=>selected.has(g.token));
      summary.textContent='Новых авто · '+chosen.filter(g=>!g.vehicle_id).length+' · Уже в рубрикаторе · '+chosen.filter(g=>g.vehicle_id).length;
    }
    all.onchange=()=>{
      selected.clear();
      if(all.checked) for(const g of available.slice(0,100)) selected.add(g.token);
      update();
    };
    if(manage && available.length) list.append(el('div',{class:'fit-selection'},
      el('label',{class:'check'},all,available.length>100?'Первые 100':'Все доступные · '+available.length),submit,summary),
      el('p',{class:'help'},'Новые авто добавятся в рубрикатор. Связи получат пометку «Требует уточнения». Спорные строки проверьте отдельно.'));
    const {table,body,add}=carTable([['Год','fit-year'],['Марка и модель'],['Рубрикатор'],['Связь с деталью'],['Условия и источники']]);
    for(const g of groups) {
      const rows=g.ids.map(id=>byId.get(id));
      const box=manage && g.selectable?el('input',{type:'checkbox','aria-label':'Выбрать '+vehicleLabel(g),onChange:()=>{
        if(box.checked) selected.add(g.token);else selected.delete(g.token);
        update();
      }}):null;
      if(box) inputs.set(g.token,box);
      const onlyExcluded=rows.every(r=>r.verdict==='excluded');
      const state=g.conflict?carState('Расхождение','failed'):g.stale?carState('Сверить источник','failed'):
        g.certainty==='exact'?carState('Точно','ready'):
        g.certainty?carState('Требует уточнения','review'):onlyExcluded?carState('Исключение'):
        g.selectable?carState('Можно связать','running'):carState('Проверить условия','review');
      const known=g.vehicle_id?carState('Есть','ready'):onlyExcluded?'Нет записи':
        carState(g.known_model?'Новый год':'Новая модель','running');
      const details=el('tr',{class:'fit-note',hidden:true},el('td',{colSpan:5},
        g.conflict?el('div',{class:'fit-conflict'},'Данные о совместимости пересекаются с исключением. Проверьте условия или отклоните неверную запись.'):null,
        rows.map(evidence)));
      const toggle=carButton('Источники · '+new Set(rows.map(r=>r.source_id)).size,()=>{
        details.hidden=!details.hidden;
        toggle.setAttribute('aria-expanded',String(!details.hidden));
        toggle.textContent=details.hidden?'Источники · '+new Set(rows.map(r=>r.source_id)).size:'Свернуть';
      },'fit-expand');
      toggle.setAttribute('aria-expanded','false');
      const short=[...new Set(rows.map(r=>fitConditions(r)).filter(Boolean))];
      const markets=[...new Set(rows.map(r=>r.details.market||(r.whole_year?'Все рынки':'Не указан')))];
      add(el('label',{class:'fit-year-value'},box,el('strong',{},g.model_year)),
        [el('strong',{},g.make,' ',g.model),el('small',{},'Рынок · ',markets.join(', '))],known,[state,g.pending?el('small',{},'На проверке · '+g.pending):null],
        [toggle,short.length?el('small',{class:'car-short'},short.length===1?short[0]:'Вариантов условий · '+short.length):null]);
      body.append(details);
    }
    update();
    if(groups.length) list.append(el('div',{class:'fit-tables'},table));
    if(noYear.length || uncertain.length) {
      const summary=[noYear.length && 'без модельного года · '+noYear.length,
        uncertain.length && 'совместимость не подтверждена · '+uncertain.length].filter(Boolean).join(' / ');
      list.append(el('details',{class:'fit-references'},
        el('summary',{},'Справочно · '+summary),
        el('p',{class:'help'},'Эти сведения не требуют решения. Они не создают автомобили и связи. Отклонять их не нужно.'),
        noYear.length?['Даты производства не определяют модельный год.',noYear.map(evidence)]:null,
        uncertain.length?[el('p',{},'Нет подтверждения для указанной модели. Совместимость остаётся открытой.'),uncertain.map(evidence)]:null));
    }
    if(rejected.length) list.append(el('details',{},el('summary',{},'Отклонено · '+rejected.length),
      rejected.map(r=>el('div',{},el('strong',{},vehicleLabel(r)),evidence(r)))));
  }
  async function edit(r={}) {
    let vehicles;
    try {({vehicles}=await api(carPath+'?summary=1'));} catch(e) {message(errorText(e),true);return;}
    if(!panel.isConnected || !data) return;
    const values=r.details||{};
    const labels={generation:'Поколение',trim:'Комплектация',body:'Кузов',engine:'Двигатель',modification:'Модификация',
      transmission:'Коробка',drive:'Привод',equipment:'Оснащение',production_from:'Выпуск с',production_to:'Выпуск до'};
    const extra=Object.entries(labels).map(([key,label])=>inputField(label,key,values[key],{id:'fit-'+key,
      maxLength:({engine:160,trim:160,body:120,modification:160,equipment:400})[key]||100,
      placeholder:key.startsWith('production')?'ГГГГ-ММ или ГГГГ-ММ-ДД':''}));
    const verdict=catalogSelect('Что указано в источнике','verdict',Object.entries(verdictLabel),r.verdict||'fits');
    const whole=el('input',{name:'whole',type:'checkbox',checked:!!r.whole_year});
    const exact=el('label',{class:'check'},whole,'Источник подтверждает все рынки и исполнения этого года');
    const confirm=el('button',{class:'primary',value:'confirmed',type:'submit'});
    const pending=el('button',{value:'pending',type:'submit',formNoValidate:true},r.decision==='rejected'?'Вернуть в работу':'Сохранить черновик');
    const reject=r.id && r.decision!=='rejected'?el('button',{value:'rejected',type:'submit',formNoValidate:true},'Отклонить'):null;
    const diagrams=data.diagrams.map(d=>[d.id,[d.title,d.code,d.callout].filter(Boolean).join(' · ')]);
    if(r.diagram_id && !diagrams.some(([id])=>id===r.diagram_id)) diagrams.push([r.diagram_id,'Схема изменилась · проверьте связь']);
    const {form}=carDialog(r.id?'Проверка · '+vehicleLabel(r):'Добавить автомобиль к детали',[
      r.reference_reason?el('p',{class:'help'},r.reference_reason==='missing_year'?
        'Укажите модельный год, если он подтверждён источником. Без года запись останется в справочных сведениях.':
        'Источник не подтверждает совместимость. Чтобы отложить решение, закройте окно. Черновик вернёт запись на проверку.'):null,
      r.id?sourceLink(r):inputField('Ссылка на источник','url','',{type:'url',required:true,id:'fit-url',maxLength:2048}),
      carFields(vehicles,r),el('div',{class:'fields'},verdict,
        inputField('Рынок автомобиля','market',values.market,{id:'fit-market',maxLength:100,placeholder:'Например, США или Канада'})),
      el('p',{class:'help'},'Указывайте рынок только по источнику. Если рынок неизвестен, оставьте поле пустым.'),
      el('details',{open:Object.keys(labels).some(key=>values[key]) || !!r.diagram_id},el('summary',{},'Ограничения и схема'),
        el('div',{class:'fields'},extra),
        diagrams.length?catalogSelect('Позиция на схеме','diagram_id',[['','Без схемы'],...diagrams],r.diagram_id):null),
      inputField('Условия подбора или пояснение','note',r.note,{id:'fit-note',tag:'textarea',rows:2,maxLength:1200}),
      exact,el('p',{class:'help'},'Ограничения сохраняются для этой запчасти. Черновик и отклонённая запись не участвуют в подборе. Отклонение можно отменить.'),
    ],[confirm,pending,reject],async(d,decision,dialog)=>{
      const year=d.model_year;
      const claim={make:d.make,model:d.model,year_from:year,year_to:year,market:d.market,verdict:d.verdict,note:d.note};
      for(const key of Object.keys(labels)) claim[key]=d[key];
      const body={...basis,id:r.id,source_revision:r.current_revision,revision:r.revision||'0',url:r.url||d.url,
        decision,claim,diagram_id:d.diagram_id||null,whole_year:decision==='confirmed' && !!d.whole};
      const result=await api(path,{method:'PUT',body});
      dialog.close();
      version++;data=result;render();
      message(decision==='pending'?(year?'Черновик сохранён.':'Сохранено в разделе «Справочно» без модельного года.'):decision==='rejected'?'Перенесено в «Отклонено». Запись можно вернуть.':
        d.verdict==='excluded'?'Исключение сохранено.':'Связь сохранена.');
      if(!r.id) await Promise.all([actions.reloadContent('fitment'),actions.refreshSpecifications(),actions.refreshMedia()]);
    });
    function sync() {
      const excluded=form.elements.verdict.value==='excluded';
      const restrictions=form.elements.market.value.trim() || Object.keys(labels).some(k=>form.elements[k].value.trim()) || form.elements.note.value.trim();
      whole.disabled=form.elements.verdict.value!=='fits' || !!restrictions;
      if(whole.disabled) whole.checked=false;
      exact.hidden=whole.disabled;
      confirm.disabled=!!r.reference_reason && (!form.elements.model_year.value || form.elements.verdict.value==='uncertain');
      confirm.textContent=excluded?'Сохранить исключение':whole.checked?'Связать точно':'Связать с уточнением';
    }
    form.oninput=sync;sync();
  }
  refresh();
  return {panel,launch};
}
