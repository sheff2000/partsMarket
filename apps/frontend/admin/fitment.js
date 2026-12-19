'use strict';

const vehicleLabel=v=>[v.make,v.model,v.generation,v.modification].filter(Boolean).join(' · ');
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
      return lines(el('strong',{},fitRange(r.year_from,r.year_to)||'—'),dates && t('Выпуск ','Випуск ')+dates);
    }],
    ['model',t('Автомобиль','Автомобіль'),r=>lines([r.make,r.model].join(' '),r.generation)],
    ['trim',t('Комплектация','Комплектація'),r=>{
      const trim=r.details.trim,mod=r.modification;
      return mod && trim && mod.includes(trim)?mod:lines(trim,mod);
    }],
    ['engine',t('Двигатель и кузов','Двигун і кузов'),r=>lines(r.details.engine,join([r.details.body,r.details.transmission,r.details.drive]))],
    ['market',t('Рынок и опции','Ринок та опції'),r=>lines(r.market,r.details.equipment)],
  ].filter(([key])=>key==='trim'?rows.some(r=>r.modification||r.details.trim):
    key==='engine'?rows.some(r=>r.details.engine||r.details.body||r.details.transmission||r.details.drive):
    key==='market'?rows.some(r=>r.market||r.details.equipment):true);
  const headers=columns.map(([key,title])=>[key,title]);
  if(controls) headers.push(['source','Источник'],['decision','Проверка']);
  const groups={fits:t('Подходит','Підходить'),excluded:t('Не подходит','Не підходить'),uncertain:'Недостаточно данных'};
  const annual=r=>r.year_from && r.year_from===r.year_to?0:1;
  const compact={model:'Авто',trim:t('Версия','Версія')};
  const ordered=[...rows].sort((a,b)=>a.make.localeCompare(b.make)||a.model.localeCompare(b.model)||
    annual(a)-annual(b)||(a.year_from??Infinity)-(b.year_from??Infinity)||(a.year_to??Infinity)-(b.year_to??Infinity)||
    a.modification.localeCompare(b.modification)||(a.url||'').localeCompare(b.url||''));
  for(const [verdict,label] of Object.entries(groups)) {
    const items=ordered.filter(r=>r.verdict===verdict);
    if(!items.length) continue;
    const grid=el('table',{class:'fit-table '+verdict},
      el('caption',{},label,controls?' · '+items.length:''),
      el('thead',{},el('tr',{},headers.map(([key,title])=>el('th',{scope:'col',class:'fit-'+key},
        compact[key]?[el('span',{class:'fit-full'},title),el('span',{class:'fit-compact'},compact[key])]:title)))));
    for(const row of items) {
      const values=columns.map(([,,value])=>value(row));
      const note=el('td',{colSpan:headers.length});
      const more=el('tr',{class:'fit-note',hidden:!!controls},note);
      if(controls) values.push(...controls(row,more,note));
      else if(row.source_url) {
        note.append(sourceLink({url:row.source_url,source_name:new URL(row.source_url).hostname}),row.note?' · '+row.note:'');
      } else if(row.note) note.append(row.note);
      const line=el('tr',{class:'fit-row'},headers.map(([key,title],index)=>
        el('td',{class:'fit-'+key+(values[index]?'':' fit-empty'),'data-label':title},values[index]||'—')));
      grid.append(el('tbody',row.id?{'data-claim':row.id}:{},line,note.childNodes.length?more:null));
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
  const extra={engine:'Двигатель и код',body:'Кузов',trim:'Комплектация',transmission:'Коробка',drive:'Привод',equipment:'Оборудование и опции'};
  const join=items=>items.filter(Boolean).join(' · ');
  let data,version=0,refreshDeferred=false;
  function focusRow(id) {
    const target=list.querySelector('[data-claim="'+id+'"] .fit-edit');
    if(target) {
      const closed=target.closest('details:not([open])');
      if(closed) closed.open=true;
      target.focus({preventScroll:true});
      target.closest('tr').scrollIntoView({block:'nearest'});
    }
  }
  function save(row,decision,claim,url,diagram_id,host,error) {
    const body={part_revision:part.revision,brand_revision:part.brand_revision,revision:row.revision||'0',
      id:row.id,source_revision:row.current_revision,url:row.url||url,diagram_id:diagram_id||null,claim,decision};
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
      status.textContent=decision==='pending'?'Черновик сохранён.':decision==='rejected'?'Запись отклонена.':'Сохранено · '+verdictLabel[claim.verdict]+'.';
      if(row.id) focusRow(row.id);
      else await Promise.all([actions.reloadContent('fitment'),actions.refreshSpecifications(),actions.refreshMedia()]);
    });
  }
  function controls(row,more,note) {
    const diagram=data.diagrams.find(d=>d.id===row.diagram_id);
    const verified=row.decision==='confirmed' && !row.stale && !row.conflict;
    const rejected=row.decision==='rejected';
    const state=rejected?'Отклонено':row.conflict?'Расхождение':row.stale?'Сверить заново':verified?'Подтверждено':'На проверке';
    const identity=join([vehicleLabel(row),fitRange(row.year_from,row.year_to)]);
    const source=sourceLink({url:row.url,source_name:new URL(row.url).hostname.replace(/^www\./,'')});
    source.title=row.search_name||row.source_name;
    const toggle=button('Подробнее',()=>{
      more.hidden=!more.hidden;
      toggle.setAttribute('aria-expanded',String(!more.hidden));
      toggle.textContent=more.hidden?'Подробнее':'Свернуть';
    },'fit-more');
    more.id='fit-note-'+row.id;
    toggle.setAttribute('aria-controls',more.id);toggle.setAttribute('aria-expanded','false');
    note.append(el('div',{},el('strong',{},source.title),row.note?el('div',{},row.note):null,
      row.findings&&!row.stale&&row.findings!==row.note?el('div',{},row.findings):null,
      diagram?el('div',{},diagram.title,' · Поз. ',diagram.callout):null,
      el('small',{},row.run_id && row.revision==='1'?'Поиск ИИ':row.author,' · ',date(row.updated_at)),
      verified && row.verdict==='fits'?catalogLink('Детали для этой версии',catalogPath('parts','',new URLSearchParams({vehicle_id:row.vehicle_id}))):null));
    const choice=el('div',{class:'fit-choice'});
    const error=el('div',{class:'fit-error',role:'alert'});
    if(manage && row.decision==='pending' && !row.stale && !row.conflict && row.verdict!=='uncertain') {
      const approve=button(row.verdict==='excluded'?'Подтвердить исключение':'Подтвердить',()=>{
        const {make,model,generation,modification,year_from,year_to,market,verdict,note,details}=row;
        const claim={make,model,generation,modification,year_from:String(year_from??''),year_to:String(year_to??''),
          market,verdict,note,...details};
        save(row,'confirmed',claim,row.url,row.diagram_id,approve,error);
      },'fit-approve');
      approve.setAttribute('aria-label',approve.textContent+' · '+identity);
      choice.append(approve);
    } else choice.append(el('span',{class:'pm-state '+(verified?'ready':rejected?'':'review')},state));
    if(manage) {
      const change=button('Изменить',()=>edit(row),'fit-edit');
      change.setAttribute('aria-label','Изменить · '+identity);
      choice.append(change);
    }
    choice.append(error);
    return [el('div',{},source,toggle),choice];
  }
  function render() {
    const visible=data.claims.filter(r=>r.decision!=='rejected'),rejected=data.claims.filter(r=>r.decision==='rejected');
    const pending=visible.filter(r=>r.decision==='pending'||r.stale||r.conflict).length;
    count.textContent=visible.length?' · '+visible.length+(pending?' · Проверить '+pending:''):'';
    list.replaceChildren();
    if(visible.some(r=>r.conflict)) list.append(el('p',{class:'notice'},'Есть пересечение применяемости и исключений. Сверьте годы, рынок и модификацию. Спорные строки исключены из подбора.'));
    if(data.latest?.uncertainty) list.append(el('details',{class:'fit-summary'},
      el('summary',{},'Примечание последнего поиска'),el('p',{class:'notice'},data.latest.uncertainty)));
    if(data.latest?.total===0) list.append(el('p',{},'Последний поиск не дал подходящих сведений.'));
    if(visible.length) list.append(el('p',{class:'help'},'Результаты по источникам. В подбор попадают только подтверждённые данные. Прочерк означает, что сведений нет.'),
      fitmentTables(visible,'ru',controls));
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
    const keys=['make','model','generation','modification'];
    const car=el('div',{class:'fields'},field('Марка автомобиля','make',100,{required:true}),
      field('Модель','model',100,{required:true}),field('Поколение','generation'),field('Модификация','modification',160));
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
    const body=el('div',{class:'fit-fields'},
      el('h3',{id:'fit-title'},row.id?join([vehicleLabel(row),fitRange(row.year_from,row.year_to)]):'Добавить автомобиль'),
      row.id?el('p',{},sourceLink(row),row.findings && !row.stale?' · '+row.findings:''):field('Страница с данными','url',2048,{type:'url',required:true}),
      row.stale?el('p',{class:'notice'},'Источник, схема или артикул изменились. Сверьте сведения заново.'):null,
      el('p',{class:'help'},'Выберите из подсказок или введите новое название. Версия автомобиля попадёт в справочник после подтверждения.'),
      car,el('div',{class:'fields'},field('Модельный год от','year_from',4,year),field('Модельный год до','year_to',4,year),
        field('Рынок автомобиля','market'),catalogSelect('Применяемость','verdict',Object.entries(verdictLabel),row.verdict||'uncertain')),
      el('details',{open:!!row.diagram_id || Object.values(row.details||{}).some(Boolean)},
        el('summary',{},'Даты выпуска, оснащение и схема'),
        el('div',{class:'fields'},field('Выпуск с','production_from',10,{placeholder:'ГГГГ-ММ или ГГГГ-ММ-ДД'}),
          field('Выпуск по','production_to',10,{placeholder:'ГГГГ-ММ или ГГГГ-ММ-ДД'}),
          Object.entries(extra).map(([key,title])=>field(title,key,{body:120,engine:160,trim:160,equipment:400}[key]||100))),
        diagrams.length?catalogSelect('Подтверждённая позиция на схеме','diagram_id',[['','Без связи'],...diagrams],row.diagram_id):null),
      field('Условия, сомнения или причина отклонения','note',1200,{tag:'textarea',rows:2}),
      error);
    const form=el('form',{},body,el('div',{class:'actions'},el('button',{type:'submit',class:'primary',value:'confirmed'},'Подтвердить'),
        el('button',{type:'submit',value:'pending'},'Сохранить черновик'),
        row.id?el('button',{type:'submit',value:'rejected'},'Отклонить'):null,button('Отмена',()=>editor.close())));
    const f=form.elements;
    function sync(){
      form.querySelector('[value=confirmed]').disabled=f.verdict.value==='uncertain';
      form.querySelector('[value=confirmed]').textContent=f.verdict.value==='excluded'?'Подтвердить исключение':'Подтвердить применяемость';
    }
    f.verdict.onchange=sync;sync();
    form.oninput=()=>{
      const field=form.querySelector('[aria-invalid=true]');
      if(field) {
        field.removeAttribute('aria-invalid');field.removeAttribute('aria-describedby');
        form.querySelector('.fit-fields').append(error);error.textContent='';
      }
    };
    form.onkeydown=e=>{
      if(e.key==='Enter' && e.target.tagName==='INPUT') {e.preventDefault();form.requestSubmit(form.querySelector('[value=pending]'));}
    };
    form.onsubmit=e=>{
      e.preventDefault();
      const decision=e.submitter?.value||'pending';
      const {url,diagram_id,...claim}=formValues(form);
      if(decision==='rejected'&&!claim.note.trim()) return invalid(f.note,'Укажите причину отклонения.');
      if(claim.year_from&&claim.year_to&&claim.year_from>claim.year_to) {
        return invalid(f.year_to,'Начальный год больше конечного.');
      }
      save(row,decision,claim,url,diagram_id,form,error);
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
