'use strict';

const vehicleLabel=v=>[v.make,v.model,v.generation,v.modification].filter(Boolean).join(' · ');
const verdictLabel={fits:'Подходит',excluded:'Не подходит',uncertain:'Недостаточно данных'};
function fitmentBlock(part,actions) {
  const path='/api/fitment/parts/'+part.id, manage=has('catalog.manage');
  const count=el('span'),launch=el('span'),list=el('div'),editor=el('div',{class:'pm-spec-editor'});
  const status=el('div',{class:'pm-feedback',role:'status'});
  const button=(label,onClick,cls='')=>el('button',{type:'button',class:cls,onClick},label);
  const panel=el('details',{class:'pm-spec-panel pm-fitment',open:catalogLocation().params.get('block')==='fitment'},
    el('summary',{},'Подходящие автомобили',count),
    el('div',{class:'actions'},launch,manage?button('+ Автомобиль',()=>edit()):null),
    status,editor,list);
  const extra={engine:'Двигатель и код',body:'Кузов',trim:'Комплектация',transmission:'Коробка',drive:'Привод',equipment:'Оборудование и опции'};
  const join=items=>items.filter(Boolean).join(' · ');
  const range=(a,b)=>a && a===b ? a : a || b ? (a||'?')+' – '+(b||'?') : '';
  let data,version=0;
  function entry(row) {
    const years=range(row.year_from,row.year_to),dates=range(row.details.production_from,row.details.production_to);
    const diagram=data.diagrams.find(d=>d.id===row.diagram_id);
    const state=row.decision==='rejected'?'Отклонено':row.stale?'Сверить источник':row.conflict?'Расхождение':
      row.decision==='pending'?'Нужно проверить':'Подтверждено';
    const verified=row.decision==='confirmed' && !row.stale && !row.conflict;
    return el('article',{class:'pm-material'},
      el('div',{},el('strong',{},vehicleLabel(row)),
        el('div',{},join([years && 'Модельные годы '+years,dates && 'Выпуск '+dates,row.market])),
        el('div',{class:'help'},join(Object.entries(extra).map(([k,label])=>row.details[k] && label+' — '+row.details[k]))),
        row.note?el('div',{},row.note):null,
        diagram?el('div',{class:'help'},diagram.title,' · Поз. ',diagram.callout):null,
        sourceLink({url:row.url,source_name:row.search_name||row.source_name})),
      el('div',{},el('strong',{},row.decision==='pending'?'По источнику · ':'',verdictLabel[row.verdict]),
        el('div',{},el('span',{class:'pm-state '+(verified?'ready':'review')},state)),
        el('div',{class:'help'},row.run_id && row.revision==='1'?'Поиск ИИ':row.author,' · ',date(row.updated_at)),
        verified && row.verdict==='fits'?catalogLink('Детали для этой версии',catalogPath('parts','',new URLSearchParams({vehicle_id:row.vehicle_id}))):null),
      manage?button(verified?'Изменить':'Проверить',()=>edit(row),'pm-spec-link'):null);
  }
  function render() {
    const visible=data.claims.filter(r=>r.decision!=='rejected'),rejected=data.claims.filter(r=>r.decision==='rejected');
    const pending=visible.filter(r=>r.decision==='pending'||r.stale||r.conflict).length;
    count.textContent=visible.length?' · '+visible.length+(pending?' · Проверить '+pending:''):'';
    list.replaceChildren(el('div',{class:'help'},'Пустые поля означают, что данных нет. Совместимость с конкретным VIN не проверялась.'));
    if(visible.some(r=>r.conflict)) list.append(el('p',{class:'notice'},'Есть пересечение применяемости и исключений. Сверьте годы, рынок и модификацию. Спорные строки исключены из подбора.'));
    if(data.latest?.uncertainty) list.append(el('details',{open:pending>0},
      el('summary',{},'Примечание последнего поиска'),el('p',{class:'notice'},data.latest.uncertainty)));
    if(data.latest?.total===0) list.append(el('p',{},'Последний поиск не дал подходящих сведений.'));
    list.append(...visible.map(entry));
    if(rejected.length) list.append(el('details',{},el('summary',{},'Отклонено · ',rejected.length),rejected.map(entry)));
  }
  async function refresh() {
    const n=++version;
    try {
      const next=await api(path);
      if(n!==version) return;
      data=next;render();
      if(editor.childElementCount) status.textContent='Есть новые данные. Ввод сохранён в форме, проверьте источники.';
    } catch(error) {status.textContent=errorText(error);}
  }
  actions.refreshFitment=refresh;
  async function edit(row={}) {
    if (editor.childElementCount) {status.textContent='Сохраните или отмените открытую правку.';return;}
    let vehicles;
    try {({vehicles}=await api('/api/fitment/vehicles'));} catch(error) {status.textContent=errorText(error);return;}
    if(!data || editor.childElementCount) return;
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
    const form=el('form',{},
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
      el('div',{class:'actions'},el('button',{type:'submit',class:'primary',value:'confirmed'},'Подтвердить'),
        el('button',{type:'submit',value:'pending'},'Сохранить черновик'),
        row.id?el('button',{type:'submit',value:'rejected'},'Отклонить'):null,button('Отмена',()=>{editor.replaceChildren();status.textContent='';})));
    const f=form.elements;
    function sync(){
      form.querySelector('[value=confirmed]').disabled=f.verdict.value==='uncertain';
      form.querySelector('[value=confirmed]').textContent=f.verdict.value==='excluded'?'Подтвердить исключение':'Подтвердить применяемость';
    }
    f.verdict.onchange=sync;sync();
    form.onkeydown=e=>{
      if(e.key==='Enter' && e.target.tagName==='INPUT') {e.preventDefault();form.requestSubmit(form.querySelector('[value=pending]'));}
    };
    form.onsubmit=e=>{
      e.preventDefault();
      const decision=e.submitter?.value||'pending';
      const {url,diagram_id,...claim}=formValues(form);
      if(decision==='rejected'&&!claim.note.trim()) {status.textContent='Укажите причину отклонения.';f.note.focus();return;}
      if(claim.year_from&&claim.year_to&&claim.year_from>claim.year_to) {status.textContent='Начальный год больше конечного.';return;}
      const body={part_revision:part.revision,brand_revision:part.brand_revision,revision:row.revision||'0',
        id:row.id,source_revision:row.current_revision,url:row.url||url,diagram_id:diagram_id||null,claim,decision};
      catalogSubmit(form,async()=>{
        form.inert=true;
        try {
          data=await api(path,{method:'PUT',body});
          version++;editor.replaceChildren();render();
          status.textContent=decision==='pending'?'Черновик сохранён.':decision==='rejected'?'Запись отклонена.':'Сохранено · '+verdictLabel[claim.verdict]+'.';
          if(!row.id) await Promise.all([actions.reloadContent('fitment'),actions.refreshSpecifications(),actions.refreshMedia()]);
        } finally {form.inert=false;}
      });
    };
    editor.replaceChildren(form);editor.scrollIntoView({block:'nearest'});
  }
  refresh();
  return {panel,launch};
}
