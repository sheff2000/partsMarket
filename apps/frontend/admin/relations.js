'use strict';

const relationLabels={
  original:'Оригинальная деталь (OE)',
  replaced_by:'Новый номер взамен текущего',replaces:'Прежний номер до текущего',
  alternative:'Аналог для текущей детали',pair:'Парная деталь',hardware:'Крепёж',
  required_with:'Обязательно при установке',optional_with:'Дополнительно при установке',
  same_assembly:'В том же узле',service_kit:'Сервисный комплект',repair_related:'Для сопутствующего ремонта',
};
const incomingLabels={
  original:'Аналог этой оригинальной детали',
  replaced_by:relationLabels.replaces,replaces:relationLabels.replaced_by,alternative:'Эта деталь указана как аналог для',
  pair:'Парная деталь',hardware:'Эта деталь служит крепежом для',
  required_with:'Эта деталь обязательна при установке',optional_with:'Эта деталь предложена при установке',
  same_assembly:'В том же узле',service_kit:'Эта деталь указана как сервисный комплект для',
  repair_related:'Для сопутствующего ремонта',
};

const relationOriginLabels={manufacturer:'Производитель',catalog:'Каталог запчастей',dealer:'Дилер',retailer:'Магазин',marketplace:'Маркетплейс',
  forum:'Форум',other:'Другой источник'};

function relationHelp(title,...content) {
  return el('details',{class:'relation-help'},el('summary',{},title),el('div',{class:'relation-help-text'},
    content.map(item=>typeof item==='string'?el('p',{},item):item)));
}

function relationScopeText(scope) {
  if(!scope)return '';
  if(typeof scope==='string')return scope;
  const labels={model:'Модель',year:'Год',configuration:'Исполнение',market:'Рынок',catalog_code:'Код каталога'};
  return Object.entries(labels).filter(([key])=>scope[key]).map(([key,label])=>label+' — '+scope[key]).join(' · ');
}

function relationSource(item) {
  const url=item.source_url||item.url;
  if(!url)return el('small',{class:'muted'},'Источник не указан');
  let parsed;try{parsed=new URL(url);}catch{return el('small',{class:'muted'},'Ссылка недоступна');}
  if(!['https:','http:'].includes(parsed.protocol))return el('small',{class:'muted'},'Ссылка недоступна');
  return el('div',{},sourceLink({url:parsed.href,source_name:item.search_name||item.source_name||parsed.hostname}),
    item.source_origin?el('small',{class:'muted'},' · '+(relationOriginLabels[item.source_origin]||'Источник')):null);
}

function relationBlock(part,actions) {
  const path='/api/relations/parts/'+part.id,manage=has('catalog.manage');
  const count=el('span'),launch=el('span'),list=el('div'),editor=el('div',{class:'pm-spec-editor'});
  const status=el('div',{class:'pm-feedback',role:'status'});
  const button=(label,onClick,cls='')=>el('button',{type:'button',class:cls,onClick},label);
  const panel=el('section',{class:'panel pm-spec-panel pm-relations'},
    el('h2',{},'Замены, аналоги и связанные детали',count),
    el('div',{class:'actions'},launch,manage?button('+ Связь',()=>edit()):null,
      manage?button('Проверить связи',()=>{
        if(editor.childElementCount) {status.textContent='Сначала сохраните или отмените открытую правку.';return;}
        relationDecision(panel,[part],async message=>{
          feedback(message);
          await refresh();
        });
      }):null),relationHelp('Что делают эти действия?',
      '«Проверить связи» рассчитает по сохранённым источникам, что можно подтвердить, а что требует ручной сверки. Готовые связи после подтверждения будут доступны на витрине.',
      '«+ Связь» добавляет одну запись вручную. Для номера без карточки можно подтвердить справочный артикул. При появлении точной карточки система свяжет его автоматически.',
      'Назначение ролей не переносит применимость к автомобилям, комплектность и ограничения с одной детали на другую.'),
    status,editor,list);
  const feedback=relationWorkbenchToast(panel);
  const current=part.brand_name+' '+part.numbers.find(n=>n.is_primary).number;
  const link=(id,text)=>id && id!==part.id ? catalogLink(text,catalogPath('parts',id,new URLSearchParams({block:'relations'}))) : el('strong',{},text);
  const replacement=kind=>kind==='replaced_by'||kind==='replaces';
  const direction=(kind,other)=>kind==='replaced_by'?current+' → '+other:other+' → '+current;
  let data,version=0;
  function entry(r) {
    const incoming=r.part_id!==part.id,reference=!incoming&&r.decision==='confirmed'&&!r.target_id;
    const target=incoming?r.part_id:reference?null:r.target_id||r.match_id;
    const available=reference&&r.match_id&&r.match_id!==part.id;
    const label=incoming?r.owner_brand+' '+r.owner_number:r.brand+' '+r.number;
    const name=incoming?r.owner_name:(reference||r.target_id&&r.target_id!==r.match_id)?r.name:r.match_name||r.name;
    const state=r.decision==='rejected'?'Отклонено':r.stale?'Сверить заново':r.decision==='pending'?'Нужно проверить':
      reference?'Подтверждённый номер':'Подтверждено';
    const warning=r.decision==='pending' || r.stale,reasons=r.assessment_reasons||r.reasons||[];
    const scope=relationScopeText(r.scope);
    const conditions=r.actual_conditions??r.unresolved_conditions??r.conditions;
    return el('article',{class:'pm-material','data-relation-claim':r.id},
      el('div',{},el('div',{class:'help'},(incoming?incomingLabels:relationLabels)[r.kind]),
        link(target,label),name?' · '+name:'',
        scope?el('div',{class:'help'},'Область источника · ',scope):null,
        conditions?el('div',{},'Условия · ',conditions):null,
        r.quantity?el('div',{},'Количество · ',r.quantity):null,
        r.reason?el('div',{class:'help'},r.reason):null,
        relationSource(r)),
      el('div',{},el('span',{class:'pm-state '+(warning?'review':'done')},state),
        !target && r.decision==='pending'?el('div',{class:'help'},'Карточки с точным номером пока нет. Можно подтвердить справочный номер.'):null,
        available?el('div',{class:'help'},'Найдена карточка с точным номером. Можно оформить связь.'):null,
        warning&&reasons.length?el('div',{class:'help'},relationReasonText(reasons),el('div',{},relationNextAction(reasons))):null,
        el('div',{class:'help'},r.run_id && r.revision==='1'?'Поиск ИИ':r.author,' · ',date(r.updated_at))),
      incoming?link(r.part_id,'К исходной записи'):manage?el('div',{class:'pm-rel-actions'},
        button(r.decision==='rejected'?'Вернуть в работу':warning?'Проверить':available?'Связать с карточкой':'Изменить',()=>edit(r),'pm-spec-link'),
        r.kind==='alternative' && r.decision!=='rejected'?button('Указать как оригинал',()=>edit({...r,kind:'original'}),'pm-spec-link'):null):null);
  }
  function render() {
    const visible=data.claims.filter(r=>r.decision!=='rejected'),rejected=data.claims.filter(r=>r.decision==='rejected');
    const pending=visible.filter(r=>r.stale||r.decision==='pending').length;
    const verified=visible.length-pending;
    actions.report('relations',{value:'Подтверждено · '+verified,filled:verified>0,review:pending?'Проверить · '+pending:null});
    count.textContent=visible.length?' · '+visible.length+(pending?' · Проверить '+pending:''):'';
    list.replaceChildren();
    if(data.latest?.uncertainty) list.append(el('details',{open:pending>0},el('summary',{},'Примечание последнего поиска'),
      el('p',{class:'notice'},data.latest.uncertainty)));
    if(!data.latest?.drafted && data.latest) list.append(el('p',{class:'help'},'Последний поиск не добавил новых связей.'));
    if(!visible.length) list.append(el('p',{class:'help'},'Укажите другую деталь по бренду и номеру. Найденные связи сохраняются для проверки.'));
    if(data.chain.length) list.append(el('div',{class:'pm-chain'},el('strong',{},'Замены производителя · от старого номера к новому'),
      data.chain.map(e=>el('div',{},link(e.older,e.old_brand+' '+e.old_number),' → ',link(e.newer,e.new_brand+' '+e.new_number),
        e.conditions?' · '+e.conditions:'',' · ',sourceLink(e))),
      el('small',{},'Условия сверяются для каждого перехода. Обратная замена не подразумевается.',
        data.limited?' Показано до 10 шагов в каждую сторону и до 100 строк.':'')));
    const groups=[['Оригинальные детали',r=>r.kind==='original' && r.part_id===part.id],
      ['Аналоги',r=>r.kind==='alternative'||(r.kind==='original' && r.part_id!==part.id)],
      ['Замены производителя',r=>replacement(r.kind)],
      ['Для установки и ремонта',r=>!replacement(r.kind)&&!['alternative','original'].includes(r.kind)]];
    for(const [title,filter] of groups) {
      const rows=visible.filter(filter);
      if(!rows.length) continue;
      list.append(el('h3',{},title));
      const newer=new Set(),older=new Set();
      for(const row of rows.filter(r=>replacement(r.kind)&&!r.stale)) {
        const own=row.part_id===part.id;
        const other=own?row.target_id||row.match_id||JSON.stringify([row.brand,row.number]).toLowerCase():row.part_id;
        const direction=own===(row.kind==='replaced_by')?newer:older;
        direction.add(other);
      }
      if([...newer].some(id=>older.has(id)))
        list.append(el('p',{class:'notice'},'Указаны противоположные направления замены. Сверьте страницы перед подтверждением.'));
      list.append(...rows.map(entry));
    }
    if(rejected.length) list.append(el('details',{},el('summary',{},'Отклонено · ',rejected.length),rejected.map(entry)));
  }
  async function refresh() {
    const n=++version;
    try {
      const next=await api(path);
      if(n!==version) return;
      data=next;render();
      if(editor.childElementCount) status.textContent='Сведения обновились. Проверьте открытую запись перед сохранением.';
    } catch(error) {if(n===version){actions.report('relations',{error:true});status.textContent=errorText(error);}}
  }
  actions.refreshRelations=refresh;
  function edit(row={}) {
    if(editor.childElementCount) {status.textContent='Сначала сохраните или отмените открытую правку.';return;}
    status.textContent='';const returnFocus=document.activeElement;
    const field=(label,key,maxLength,props={})=>inputField(label,key,row[key]??'',{id:'rel-'+key,maxLength,...props});
    const hint=el('p',{class:'help'}),result=el('div',{class:'pm-rel-match',role:'status'});
    const approve=el('button',{type:'submit',class:'primary',value:'confirmed',disabled:true},'Подтвердить связь');
    const create=el('button',{type:'submit',value:'create_target',hidden:true,disabled:true},'Создать карточку и связать');
    const cancel=button('Закрыть без сохранения',()=>{clearTimeout(timer);editor.replaceChildren();status.textContent='';
      if(returnFocus?.isConnected){returnFocus.focus({preventScroll:true});returnFocus.scrollIntoView({block:'nearest'});}});
    const role=catalogSelect('Роль другой детали','kind',Object.entries(relationLabels),row.kind||'original');
    role.querySelector('select').id=role.querySelector('label').htmlFor='rel-kind';
    const form=el('form',{},el('strong',{},'Текущая деталь · ',current),role,hint,
      relationHelp('Как выбрать роль?', 'Оригинал (OE) указан для текущей детали как её оригинальный номер. Аналог — возможная замена текущей детали. У замен изготовителя есть направление от старого номера к новому.',
        'Парная деталь относится к противоположной стороне или паре. Позиции одного узла могут требоваться для ремонта, но комплектность определяется отдельно.'),
      row.id?el('div',{},relationSource(row),row.findings && !row.stale?el('p',{class:'help'},row.findings):null):field('Страница с подтверждением','url',2048,{type:'url',required:true}),
      row.stale?el('p',{class:'notice'},'Изменился источник или один из артикулов. Сверьте оба номера заново.'):null,
      el('div',{class:'fields'},field('Бренд другой детали','brand',200,{required:true}),field('Другой артикул','number',200,{required:true})),
      result,el('div',{class:'fields'},field('Название другой детали','name',500),field('Количество, если известно','quantity',5,{type:'number',min:1,max:10000})),
      relationScopeText(row.scope)?el('div',{class:'notice'},'Указанная источником конфигурация · ',relationScopeText(row.scope),
        row.actual_conditions?el('div',{},'Выделенные ограничения · '+row.actual_conditions):null):null,
      field('Ограничения и условия','conditions',1200,{tag:'textarea',rows:2}),
      relationHelp('Что записывать в условия?', 'Условия сообщают покупателю, когда связь применима: например, только конкретное исполнение, сторона или диапазон. Область каталога показывает, к какой схеме или конфигурации относится источник. Она сама по себе не исключает остальные варианты.'),
      field('Основание связи или причина отклонения','reason',1000,{tag:'textarea',rows:2}),
      relationHelp('Что указывать в основании?', 'Коротко укажите, какие сведения страницы подтверждают конкретный артикул и роль. При отклонении запишите, почему предложение неверно. Основание хранится для менеджера.'),
      row.id?el('div',{class:'help'},row.decision==='rejected'?'Проверьте сведения и сохраните черновик или подтвердите связь.':
        (row.target_id?'При отклонении связь между деталями снимется. ':'')+'Отклонённую запись можно вернуть из раздела «Отклонено».'):null,
      el('div',{class:'actions'},approve,create,el('button',{type:'submit',value:'pending'},'Сохранить черновик'),
        row.id && row.decision!=='rejected'?el('button',{type:'submit',value:'rejected'},'Отклонить'):null,cancel));
    form.append(relationHelp('Что произойдёт после сохранения?',
      '«Подтвердить связь» публикует отношение между двумя точными карточками. «Подтвердить номер» публикует справочный бренд и артикул без создания новой карточки.',
      '«Сохранить черновик» оставляет запись на проверке. «Отклонить» скрывает её с витрины и сохраняет решение в истории. Если карточки действительно нет, «Создать карточку и связать» создаёт отдельную каталожную деталь.'));
    const f=form.elements;
    let timer,seq=0,match,checked;
    const address=()=>new URLSearchParams({brand:f.brand.value.trim(),number:f.number.value.trim()}).toString();
    const problem=el('small',{id:'rel-error',class:'pm-rel-error',role:'alert'});
    function invalid(input,message) {
      input.after(problem);problem.textContent=message;
      input.setAttribute('aria-invalid','true');input.setAttribute('aria-describedby',problem.id);
      input.focus();
    }
    function clearError() {
      const field=form.querySelector('[aria-invalid=true]');
      if(field) {
        field.removeAttribute('aria-invalid');field.removeAttribute('aria-describedby');problem.remove();
      }
    }
    form.addEventListener('input',clearError);
    function setAction() {
      const original=f.kind.value==='original';
      approve.textContent=match?(original?'Связать с оригиналом':'Подтвердить связь'):
        'Подтвердить номер';
      create.hidden=create.disabled=!!match||checked!==address();
      create.textContent=original?'Создать оригинал и связать':'Создать карточку и связать';
    }
    function explain() {
      const kind=f.kind.value,other=[f.brand.value.trim(),f.number.value.trim()].filter(Boolean).join(' ')||(kind==='original'?'с указанным ниже номером':'Другая деталь');
      const original=kind==='original';
      form.querySelector('[for=rel-brand]').textContent=original?'Бренд оригинала':'Бренд другой детали';
      form.querySelector('[for=rel-number]').textContent=original?'Артикул оригинала':'Другой артикул';
      form.querySelector('[for=rel-name]').textContent=original?'Название оригинала':'Название другой детали';
      setAction();
      hint.textContent=original?current+' — аналог детали '+other+'.':
        replacement(kind)?'Старый → новый · '+direction(kind,other):
        kind==='alternative'?'Проверьте ограничения замены. Совместимость с автомобилями не переносится.':
        'Связь с другой деталью сама по себе не означает, что она входит в комплект.';
    }
    function lookup(delay=250) {
      clearTimeout(timer);checked=null;match=null;explain();approve.disabled=true;
      const token=++seq,query=address();
      result.replaceChildren();
      if(!f.brand.value.trim()||!f.number.value.trim()) return;
      result.textContent='Поиск в каталоге…';
      timer=setTimeout(async()=>{
        try {
          const found=await api('/api/relations/match?'+query);
          if(seq!==token || query!==address()) return;
          checked=query;match=found.match;
          if(match?.id===part.id) {result.textContent='Это номер текущей детали.';return;}
          result.replaceChildren();
          if(match) {
            result.append('Найдено · ',link(match.id,match.brand+' '+match.number),' · ',match.name);
          } else {
            result.append('Точного совпадения нет. Можно подтвердить номер для справки. Для создания карточки укажите название и проверьте бренд.');
            if(found.candidates.length) result.append(el('div',{},'Похожие номера · ',found.candidates.map(c=>
              button(c.brand+' '+c.number+' · '+c.name,()=>{f.number.value=c.number;lookup(0);},'pm-spec-link'))));
          }
          setAction();approve.disabled=false;
        } catch(error) {if(seq===token) result.replaceChildren(errorText(error),' ',button('Повторить',()=>lookup(0)));}
      },delay);
    }
    f.kind.onchange=explain;
    f.brand.oninput=f.number.oninput=()=>lookup();
    form.onkeydown=e=>{
      if(e.key==='Enter' && e.target.tagName==='INPUT') {e.preventDefault();form.requestSubmit(form.querySelector('[value=pending]'));}
    };
    form.onsubmit=e=>{
      e.preventDefault();
      const createTarget=e.submitter?.value==='create_target';
      const decision=createTarget?'confirmed':e.submitter?.value||'pending',confirmed=decision==='confirmed';
      const referenceOnly=confirmed&&!match&&!createTarget;
      const {url,...relation}=formValues(form);
      clearError();
      if(decision!=='pending'&&!relation.reason.trim()) return invalid(f.reason,'Укажите основание для решения.');
      if(confirmed && (checked!==address() || match?.id===part.id)) {lookup(0);return;}
      if(createTarget && match) return lookup(0);
      if(createTarget && !relation.name.trim()) return invalid(f.name,'Укажите название для новой карточки.');
      if(createTarget && !confirm('Создать отдельную карточку '+relation.brand+' '+relation.number+' и связать с '+current+'? Если бренда нет, он будет добавлен.')) return;
      const body={part_revision:part.revision,brand_revision:part.brand_revision,id:row.id,revision:row.revision||'0',
        url:row.url||url,source_revision:row.current_revision,decision,relation,
        ...(confirmed?(match?{target_id:match.id}:createTarget?{create_target:true}:{reference_only:true}):{})};
      catalogSubmit(form,async()=>{
        form.inert=true;
        try {
          data=await api(path,{method:'PUT',body});
          version++;clearTimeout(timer);editor.replaceChildren();render();
          const resultMessage=referenceOnly?'Номер подтверждён.':confirmed?'Связь подтверждена.':
            decision==='pending'?'Черновик сохранён.':'Запись перенесена в «Отклонено». Её можно вернуть через «Вернуть в работу».';
          feedback(resultMessage);
          if(confirmed && relation.kind==='original') {
            const saved=data.claims.find(r=>r.part_id===part.id && r.kind==='original' && r.url===body.url &&
              r.decision==='confirmed' && r.brand===relation.brand.trim() && r.number===relation.number.trim());
            if(saved) status.replaceChildren('Оригинал ',link(saved.target_id,saved.brand+' '+saved.number),
              referenceOnly?' подтверждён как справочный номер.':createTarget?' создан и связан с этой деталью.':' связан с этой деталью.');
          }
          const savedRow=row.id?list.querySelector('[data-relation-claim="'+row.id+'"]'):null;
          const rowAction=savedRow?.querySelector('button');
          const nextFocus=rowAction?.getClientRects().length?rowAction:returnFocus?.isConnected?returnFocus:panel.querySelector('.actions button');
          if(nextFocus){nextFocus.focus({preventScroll:true});nextFocus.scrollIntoView({block:'nearest'});}
          if(!row.id) await Promise.all([actions.reloadContent('relations'),actions.refreshSpecifications(),actions.refreshMedia(),actions.refreshFitment()]);
        } finally {form.inert=false;}
      });
    };
    editor.replaceChildren(form);lookup(0);
    f.kind.focus({preventScroll:true});editor.scrollIntoView({block:'start'});
  }
  refresh();
  return {panel,launch};
}
