'use strict';

const relationWorkbenchEndpoint='/api/relations/workbench';

function relationWorkbenchNav(active='approval') {
  const tabs=[['approval','Согласование'],['history','История']];
  return el('nav',{class:'spec-directory-nav','aria-label':'Разделы связей деталей'},tabs.map(([key,label])=>
    catalogLink(label,catalogPath('relations',key==='approval'?'':key),key===active?{class:'active','aria-current':'page'}:{})));
}

function relationWorkbenchCard(id,brand,number,name='') {
  const title=[brand,number].filter(Boolean).join(' ')||'Открыть деталь';
  return el('div',{},id?catalogLink(title,catalogPath('parts',id,new URLSearchParams({block:'relations'})),
    {target:'_blank',rel:'noopener noreferrer'}):el('strong',{},title),name?el('small',{class:'muted'},name):null);
}

function relationWorkbenchEvidence(item) {
  const scope=relationScopeText(item.scope);
  const text=item.source_findings||item.findings||'';
  const reason=item.raw_reason||item.reason||'';
  return el('div',{class:'relation-workbench-evidence'},
    scope?el('small',{class:'muted'},'Область источника · '+scope):null,
    item.conditions?el('small',{},'Условия · '+item.conditions):null,
    item.quantity!=null?el('small',{},'Количество · '+item.quantity):null,
    relationSource(item),
    typeof item.page_exact==='boolean'?el('small',{class:'muted'},item.page_exact?'Исходный бренд и номер найдены на странице':'Точная идентичность исходной детали на странице не подтверждена'):null,
    text||reason||item.raw_conditions?relationHelp('Основание и исходные сведения',
      text?el('p',{},'На странице · '+text):null,reason?el('p',{},'Роль · '+reason):null,
      item.raw_conditions&&item.raw_conditions!==item.conditions?el('p',{},'Исходная заметка · '+item.raw_conditions):null):null);
}

function relationWorkbenchRows(items,choose,previewAction=null) {
  return table(['Исходная деталь','Связанная деталь','Источник и ограничения','Состояние'],items.map(item=>[
    el('div',{class:'spec-choice'},choose?.(item),relationWorkbenchCard(item.part_id,item.owner_brand,item.owner_number,item.owner_name)),
    el('div',{},relationWorkbenchCard(item.target_id,item.brand,item.number,item.name),el('small',{class:'muted'},item.target_id?'Есть карточка':'Справочный номер')),
    el('div',{},relationWorkbenchEvidence(item),previewAction==='confirm'&&item.eligible&&item.copy?el('div',{class:'relation-public-copy'},
      el('strong',{},'Текст для покупателя'),el('small',{lang:'ru'},'RU · '+item.copy.ru),el('small',{lang:'uk'},'UA · '+item.copy.uk)):null),
    el('div',{},previewAction?badge(item.eligible?(previewAction==='confirm'?'Будет подтверждено':'Будет отклонено'):'Будет пропущено',!!item.eligible):
      item.can_confirm?badge(item.requires_copy?'Согласовать условия':'Можно подтвердить',true):badge('Нужна сверка'),
      item.reasons?.length?el('small',{},relationReasonText(item.reasons)):null,
      item.skip?el('small',{class:'muted'},relationReviewReasons[item.skip]||'Состояние записи требует повторной сверки.'):null,
      !previewAction&&!item.can_confirm?el('small',{class:'muted'},relationNextAction(item.reasons)):null),
  ]));
}

function relationWorkbenchToast(host,search) {
  let timer;
  const status=el('div',{class:'notice relation-workbench-toast',role:'status',hidden:true});host.append(status);
  return (message,error=false,retry)=>{
    clearTimeout(timer);status.className='notice relation-workbench-toast '+(error?'error':'success');
    status.replaceChildren(message);
    if(retry)status.append(el('div',{class:'actions'},el('button',{type:'button',onClick:retry},'Обновить список'),
      el('button',{type:'button',onClick:()=>{status.hidden=true;search?.focus({preventScroll:true});}},'Закрыть')));
    status.hidden=false;if(!error&&!retry)timer=setTimeout(()=>{status.hidden=true;},5000);
  };
}

async function relationWorkbenchPage(params) {
  let data=await api(relationWorkbenchEndpoint),page=1,busy=false;
  const manage=has('catalog.manage'),pageSize=25,openGroups=new Set();
  const list=el('div',{class:'relation-workbench-list'}),metrics=el('div',{class:'relation-workbench-metrics'});
  const summary=el('span',{class:'muted',role:'status'});
  const searchField=catalogField('Поиск','relation_workbench_search',params.get('q')||'',{type:'search',placeholder:'Бренд или номер любой стороны'});
  const search=searchField.querySelector('input');
  const kindField=catalogSelect('Роль','relation_workbench_kind',[['','Все роли'],...Object.entries(relationLabels)],params.get('kind')||'');
  const kind=kindField.querySelector('select');
  const statusField=catalogSelect('Готовность','relation_workbench_status',[
    ['','Все'],['ready','Готовы'],['confirmable','Можно согласовать условия'],['review','На ручную сверку'],['stale','Устарели']],params.get('status')||'');
  const state=statusField.querySelector('select');
  const reasonsField=catalogSelect('Причина','relation_workbench_reason',[['','Все причины'],...Object.entries(relationReviewReasons)],params.get('reason')||'');
  const reason=reasonsField.querySelector('select');
  const previous=el('button',{type:'button',onClick:()=>changePage(-1)},'Назад');
  const next=el('button',{type:'button',onClick:()=>changePage(1)},'Далее');
  const pager=el('div',{class:'actions relation-workbench-pager'},previous,next);
  const update=el('button',{type:'button',onClick:()=>reload()},'Обновить');
  const reset=el('button',{type:'button',onClick:()=>{search.value=kind.value=state.value=reason.value='';filter();search.focus();}},'Сбросить');
  const host=el('section',{class:'panel relation-workbench'},el('div',{class:'toolbar'},el('h2',{},'Согласование связей'),
    catalogLink('Запчасти со связями на проверке','#catalog?related=pending')),
    relationHelp('Как обрабатываются связи?',
      'Точные связи с подтверждённой ролью применяются локальной автоматикой. Если второй артикул ещё отсутствует в каталоге, он сохраняется для справки и связывается при появлении точной карточки.',
      '«Готово к подтверждению» — однозначные связи, которые можно применить сразу. «Можно согласовать условия» — связи с точным основанием роли, для которых нужна двуязычная формулировка. Их число входит в показатель «На сверку».',
      'Для остальных предложений откройте исходную карточку и проверьте указанную причину. Отклонение закрывает неверное предложение.',
      'Область источника определяет конфигурацию или схему, на которой найден артикул. Условия применения содержат существенные ограничения для покупателя. Связь сама по себе не подтверждает применимость ко всем автомобилям.'),metrics,
    el('div',{class:'relation-workbench-filters'},searchField,kindField,statusField,reasonsField),
    el('div',{class:'toolbar relation-workbench-results'},summary,el('div',{class:'actions'},reset,update)),list,pager);
  const feedback=relationWorkbenchToast(host,search);

  const normalize=value=>String(value??'').toLocaleLowerCase('ru').replaceAll('ё','е');
  const contains=(text,words)=>words.every(word=>normalize(text).includes(word));
  const groupText=group=>[relationLabels[group.kind],group.condition,relationScopeText(group.scope),relationReasonText(group.reasons)].join(' ');
  function matchingItems(group,words) {
    const candidates=group.items.filter(item=>!reason.value||item.reasons?.includes(reason.value));
    if(!words.length||contains(groupText(group),words))return candidates;
    return candidates.filter(item=>contains([item.owner_brand,item.owner_number,item.owner_name,item.brand,item.number,item.name,groupText(group)].join(' '),words));
  }
  function matches(group,words) {
    if(kind.value&&group.kind!==kind.value)return false;
    if(state.value==='confirmable'&&!group.items.some(item=>item.can_confirm&&item.requires_copy))return false;
    if(state.value==='review'&&(group.status!=='review'||group.items.every(item=>item.can_confirm)))return false;
    if(state.value&&!['review','confirmable'].includes(state.value)&&group.status!==state.value)return false;
    return matchingItems(group,words).length>0;
  }
  function filter(){page=1;openGroups.clear();renderGroups();}
  function changePage(delta){page+=delta;renderGroups();summary.scrollIntoView({block:'nearest'});}
  search.addEventListener('input',filter);for(const field of [kind,state,reason])field.addEventListener('change',filter);
  function anchors(id) {
    const rows=[...list.querySelectorAll('.relation-workbench-group')],index=rows.findIndex(row=>row.dataset.group===id);
    if(index<0)return [];
    const action=rows[index].querySelector('[data-relation-action]'),top=action?.getBoundingClientRect().top??rows[index].getBoundingClientRect().top;
    return [rows[index],rows[index+1],rows[index-1]].filter(Boolean).map(row=>({id:row.dataset.group,top}));
  }
  function restore(positions) {
    if(!positions.length)return;
    const rows=[...list.querySelectorAll('.relation-workbench-group')],position=positions.find(pos=>rows.some(row=>row.dataset.group===pos.id));
    const action=position&&rows.find(row=>row.dataset.group===position.id)?.querySelector('[data-relation-action]');
    if(!action){search.focus({preventScroll:true});search.scrollIntoView({block:'nearest'});return;}
    const rect=action.getBoundingClientRect(),top=Math.max(8,Math.min(position.top,window.innerHeight-rect.height-8));
    window.scrollBy(0,rect.top-top);action.focus({preventScroll:true});
  }
  async function reload(message,id) {
    if(busy)return;busy=true;const positions=anchors(id),showFailures=metrics.querySelector('.relation-workbench-failures')?.open;
    update.disabled=true;list.setAttribute('aria-busy','true');
    try{data=await api(relationWorkbenchEndpoint);if(!host.isConnected)return;render();
      const failed=metrics.querySelector('.relation-workbench-failures');if(failed)failed.open=!!showFailures;
      restore(positions);feedback(message||'Список обновлён.');}
    catch(error){if(host.isConnected)feedback((message?message+' ':'')+'Не удалось обновить список. '+errorText(error),true,()=>reload(message,id));}
    finally{busy=false;update.disabled=false;list.removeAttribute('aria-busy');}
  }
  async function retryJobs(button,parts) {
    if(busy)return;button.disabled=true;
    let response;try{response=await api(relationWorkbenchEndpoint+'/retry',{method:'POST',body:parts?{parts}:{}});}
    catch(error){feedback(errorText(error),true);return;}finally{button.disabled=false;}
    await reload('Поставлено в локальную очередь исследований — '+response.queued_runs+'; сопоставлений — '+response.queued_matches+'.');
  }
  function renderMetrics() {
    const jobs=data.jobs||{},counts=data.summary||{};
    const labels=[['В очереди',jobs.pending??0],['Ошибки обработки',jobs.failed??0],['Готово к подтверждению',counts.ready??0],
      ['На сверку',counts.review??0],['Можно согласовать условия',Math.max(0,(counts.can_confirm??0)-(counts.ready??0))],['Устарели',counts.stale??0]];
    metrics.replaceChildren(el('dl',{class:'type-template-scope'},labels.map(([label,count])=>el('div',{},el('dt',{},label),el('dd',{},count)))));
    if(manage) {
      const retry=el('button',{type:'button',onClick:()=>retryJobs(retry)},'Повторить локальную проверку');
      metrics.append(el('div',{class:'toolbar'},el('p',{class:'help'},'Повторная проверка использует сохранённые результаты и сопоставляет точные номера в локальном каталоге.'),retry));
    }
    if(jobs.failures?.length)metrics.append(el('details',{class:'relation-workbench-failures'},el('summary',{},'Ошибки очереди · '+jobs.failed),
      el('ul',{class:'spec-directory-plain-list'},jobs.failures.map(item=>{
        const button=el('button',{type:'button',onClick:()=>retryJobs(button,[item.part_id])},'Повторить');
        return el('li',{},relationWorkbenchCard(item.part_id,item.brand,item.number),el('small',{class:'muted'},item.error),manage?button:null);
      }))));
  }
  function renderGroup(group,words) {
    const items=matchingItems(group,words),confirmable=items.filter(item=>item.can_confirm),rejectable=items.filter(item=>item.can_reject);
    const canConfirm=manage&&confirmable.length,canReject=manage&&rejectable.length;
    const complete=message=>reload(message,group.id);
    const stateText=group.status==='ready'?'Готово':group.status==='stale'?'Устарело':confirmable.length?'Можно согласовать условия':'Нужна сверка';
    const buttons=el('div',{class:'actions'},canConfirm?el('button',{type:'button',class:'primary','data-relation-action':'true',
      onClick:()=>relationWorkbenchDecision(host,group,items,'confirm',complete)},confirmable.some(item=>item.requires_copy)?'Согласовать условия':'Подтвердить'):null,
      canReject?el('button',{type:'button','data-relation-action':'true',onClick:()=>relationWorkbenchDecision(host,group,items,'reject',complete)},'Отклонить предложения'):null);
    const title=el('div',{},el('strong',{},relationLabels[group.kind]||'Связанная деталь'),
      el('small',{class:'muted'},'Предложений — '+group.count+' · Деталей — '+group.parts_count),
      items.length!==group.items.length?el('small',{class:'muted'},'По фильтрам — '+items.length):null);
    const scope=relationScopeText(group.scope);
    const row=el('article',{class:'relation-workbench-group','data-group':group.id},el('div',{class:'relation-workbench-head'},title,
      el('div',{},badge(stateText,group.status==='ready'||confirmable.length>0),canConfirm?el('small',{class:'muted'},'Можно подтвердить · '+confirmable.length):null),buttons),
      group.reasons?.length?el('p',{class:'relation-workbench-reasons'},relationReasonText(group.reasons)):null,
      scope?el('p',{class:'help'},'Область источника · '+scope):null,
      group.condition?el('p',{},'Условия · '+group.condition):null,
      group.raw_conditions&&group.raw_conditions!==group.condition?relationHelp('Исходная заметка',group.raw_conditions):null,
      !confirmable.length?el('p',{class:'help'},relationNextAction(group.reasons)):null);
    const details=el('details',{class:'relation-workbench-examples',open:openGroups.has(group.id)||!!words.length},
      el('summary',{'data-relation-action':'true'},'Детали и источники · '+items.length));
    function draw(){if(details.open&&!details.querySelector('.table-scroll'))details.append(relationWorkbenchRows(items));}
    details.addEventListener('toggle',()=>{if(details.open)openGroups.add(group.id);else openGroups.delete(group.id);draw();});
    draw();row.append(details);return row;
  }
  function renderGroups() {
    const words=normalize(search.value).trim().split(/\s+/).filter(Boolean);
    const groups=data.groups.filter(group=>matches(group,words));
    const pages=Math.max(1,Math.ceil(groups.length/pageSize));page=Math.min(pages,Math.max(1,page));
    summary.textContent='Групп — '+groups.length+(pages>1?' · Страница '+page+' из '+pages:'');
    previous.disabled=page<=1;next.disabled=page>=pages;pager.hidden=pages===1;
    list.replaceChildren(...(groups.length?groups.slice((page-1)*pageSize,page*pageSize).map(group=>renderGroup(group,words)):
      [el('p',{class:'empty'},'По выбранным условиям связей для сверки пока нет.')]));
  }
  function render(){renderMetrics();renderGroups();}
  render();return host;
}

function relationWorkbenchDecision(host,group,items,action,reload) {
  const confirm=action==='confirm',limit=100,opener=document.activeElement;
  const eligible=items.filter(item=>confirm?item.can_confirm:item.can_reject),selected=new Set(eligible.slice(0,limit).map(item=>item.id));
  const title=confirm?'Подтверждение связей':'Отклонение предложений';
  const reasonField=catalogField(confirm?'Основание решения':'Причина отклонения','relation_workbench_decision_reason',
    confirm?'Сверка по сохранённым источникам':'',{maxLength:500});
  const reason=reasonField.querySelector('input');
  const sourceCondition=group.condition||'';
  const initialRu=confirm&&/[А-Яа-яЁё]/u.test(sourceCondition)&&!/[ІіЇїЄєҐґ]|https?:|www\./iu.test(sourceCondition)&&
    /(?:^|\s)(?:только|для|кроме|до|после|при|если|исключая|без)(?:$|[\s,.;:])/iu.test(sourceCondition)&&sourceCondition.length<=1200?sourceCondition:'';
  const ruField=inputField('Условия для покупателя RU','relation_workbench_copy_ru',initialRu,{tag:'textarea',rows:3,maxLength:1200});
  const ukField=inputField('Условия для покупателя UA','relation_workbench_copy_uk','',{tag:'textarea',rows:3,maxLength:1200});
  const ru=ruField.querySelector('textarea'),uk=ukField.querySelector('textarea');
  const copyFields=el('div',{},relationHelp('Как сформулировать условия?',
    'Сохраните все существенные ограничения, артикулы, числовые значения и исключения из исходных сведений. Формулировки на русском и украинском должны сообщать одинаковые условия.'),
    ruField,ukField);
  const status=el('div',{class:'notice',role:'status',tabIndex:-1}),previewBody=el('div',{class:'relation-workbench-plan'});
  const count=el('span',{class:'muted',role:'status'}),selectAll=el('input',{type:'checkbox','aria-label':'Выбрать все доступные предложения'});
  const checks=new Map();let plan,request,busy=false;
  const preview=el('button',{type:'button',onClick:calculate},'Проверить решение');
  const apply=el('button',{type:'button',class:confirm?'primary':'danger',disabled:true,onClick:commit},confirm?'Подтвердить выбранные':'Отклонить выбранные');
  const cancel=el('button',{type:'button',onClick:()=>dialog.close()},'Отмена');
  const rows=relationWorkbenchRows(eligible,item=>{
    const check=el('input',{type:'checkbox',checked:selected.has(item.id),'aria-label':'Выбрать связь '+item.owner_number+' — '+item.number,
      onChange:()=>{if(check.checked)selected.add(item.id);else selected.delete(item.id);reset();}});checks.set(item.id,check);return check;
  });
  const fields=el('div',{},el('p',{},relationLabels[group.kind]||'Связанная деталь'),
    relationScopeText(group.scope)?el('p',{class:'help'},'Область источника · '+relationScopeText(group.scope)):null,
    group.condition?el('p',{},'Условия в источнике · '+group.condition):null,
    el('div',{class:'toolbar relation-workbench-select'},el('label',{class:'check'},selectAll,eligible.length>limit?'Выбрать первые '+limit:'Выбрать все'),count),
    rows,copyFields,reasonField,
    el('p',{class:'help'},confirm?'Подтверждённые сведения появятся на витрине. При отсутствии второй карточки будет сохранён справочный номер.':
      'Отклонение закрывает выбранные предложения. Подтверждённые связи и другие записи группы сохранят свои решения.'));
  const dialog=el('dialog',{class:'spec-decision relation-decision relation-workbench-dialog','aria-label':title,
    onClose:()=>{dialog.remove();if(opener?.isConnected)opener.focus({preventScroll:true});},onCancel:event=>{if(busy)event.preventDefault();}},
    el('h2',{},title),status,el('div',{class:'spec-report'},fields,previewBody),el('div',{class:'actions spec-confirm'},preview,apply,cancel));
  function message(text,error=false){status.className='notice'+(error?' error':'');status.textContent=text;if(error)status.focus();}
  function requiresCopy(){return confirm&&eligible.some(item=>selected.has(item.id)&&item.requires_copy);}
  function buttons(){fields.inert=busy;cancel.disabled=busy;preview.disabled=busy||!selected.size;apply.disabled=busy||!plan||!plan.counts.ready;}
  function reset(){
    plan=null;previewBody.replaceChildren();status.textContent='';copyFields.hidden=!requiresCopy();
    for(const [id,check] of checks){check.checked=selected.has(id);check.disabled=selected.size>=limit&&!check.checked;}
    const first=eligible.slice(0,limit);selectAll.checked=selected.size===first.length&&first.every(item=>selected.has(item.id));
    selectAll.indeterminate=selected.size>0&&!selectAll.checked;
    count.textContent='Выбрано — '+selected.size+(eligible.length>limit?' · до '+limit+' за раз':'');buttons();
  }
  selectAll.onchange=()=>{selected.clear();if(selectAll.checked)for(const item of eligible.slice(0,limit))selected.add(item.id);reset();};
  for(const field of [ru,uk,reason])field.addEventListener('input',reset);
  function input(){
    if(!selected.size)return null;
    if(!reason.value.trim()){message(confirm?'Укажите основание.':'Укажите причину отклонения.',true);reason.focus();return null;}
    const result={ids:[...selected],action,reason:reason.value.trim()};
    if(requiresCopy()){
      if(!ru.value.trim()||!uk.value.trim()){message('Укажите условия на русском и украинском языках.',true);(!ru.value.trim()?ru:uk).focus();return null;}
      result.copy={ru:ru.value.trim(),uk:uk.value.trim()};
    }
    return result;
  }
  async function calculate(){
    if(busy)return;request=input();if(!request)return;busy=true;plan=null;previewBody.replaceChildren();buttons();message('Проверяем выбранные записи…');
    try{plan=(await api(relationWorkbenchEndpoint+'/decision',{method:'POST',body:request})).plan;
      const c=plan.counts;
      previewBody.replaceChildren(el('dl',{class:'type-template-scope'},[['Выбрано',c.selected],['Готово',c.ready],['Пропущено',c.skipped],
        ...(confirm?[['Связей с карточками',c.linked],['Справочных номеров',c.references]]:[])].map(([label,value])=>el('div',{},el('dt',{},label),el('dd',{},value)))));
      if(plan.items?.length){
        const firstCopy=confirm?plan.items.find(item=>item.eligible&&item.copy)?.copy:null;
        if(firstCopy&&request.copy)previewBody.append(el('div',{class:'relation-public-copy'},el('strong',{},'Текст для покупателя после подтверждения'),
          el('p',{lang:'ru'},'RU · '+firstCopy.ru),el('p',{lang:'uk'},'UA · '+firstCopy.uk)));
        previewBody.append(relationHelp('Результаты по записям и публичный текст',relationWorkbenchRows(plan.items,null,action)));
      }
      message(c.ready?'Расчёт готов. Проверьте охват и подтвердите решение.':'В выбранном наборе нет записей, подходящих для этого действия.');}
    catch(error){message(errorText(error),true);}finally{busy=false;buttons();}
  }
  async function commit(){
    if(busy||!plan||!plan.counts.ready)return;busy=true;buttons();message('Сохраняем решение…');let result;
    try{result=await api(relationWorkbenchEndpoint+'/decision',{method:'POST',body:{...request,confirmation:plan.token}});}
    catch(error){plan=null;previewBody.replaceChildren();message(errorText(error)+' Повторите расчёт.',true);return;}
    finally{busy=false;buttons();}
    dialog.close();await reload(confirm?'Подтверждено — '+result.applied+' · Ссылок на карточки — '+result.linked+' · Справочных номеров — '+result.references+'.':
      'Отклонено предложений — '+result.applied+'.');
  }
  reset();host.append(dialog);dialog.showModal();cancel.focus();if(confirm&&!requiresCopy())calculate();
}

async function relationWorkbenchHistory(params) {
  const manage=has('catalog.manage'),page=Math.max(1,Number(params.get('page'))||1);
  const method=['auto','manual'].includes(params.get('method'))?params.get('method'):'';
  const query=new URLSearchParams({page:String(page)});if(method)query.set('method',method);
  let data=await api(relationWorkbenchEndpoint+'/history?'+query);
  const filter=catalogSelect('Способ обработки','relation_history_method',[['','Все'],['auto','Автоматически'],['manual','Вручную']],method);
  const list=el('div',{class:'relation-history-list'});
  const host=el('section',{class:'panel relation-workbench'},el('div',{class:'toolbar'},el('h2',{},'История связей'),catalogLink('К согласованию','#catalog/relations')),
    filter,relationHelp('Как отменяются решения?', 'Отмена касается выбранной операции. Подтверждённые связи могут исчезнуть с витрины, отклонённые предложения возвращаются к прежнему состоянию. Более поздние ручные изменения защищены.'),list);
  const feedback=relationWorkbenchToast(host,filter.querySelector('select'));
  function path(n,value=method){const p=new URLSearchParams();if(n>1)p.set('page',String(n));if(value)p.set('method',value);return catalogPath('relations','history',p);}
  filter.querySelector('select').onchange=e=>{location.hash=path(1,e.target.value);};
  async function reload(message,id) {
    try{data=await api(relationWorkbenchEndpoint+'/history?'+query);if(!host.isConnected)return;render();feedback(message);
      (list.querySelector('[data-action="'+id+'"]')?.querySelector('button')||filter.querySelector('select')).focus({preventScroll:true});}
    catch(error){feedback(message+' Не удалось обновить историю. '+errorText(error),true,()=>reload(message,id));}
  }
  function render() {
    const methods={api:'Автоматически · API',codex_mcp:'Автоматически · MCP',batch:'Ручная партия',attach:'Автоматическое сопоставление',
      rollback:'Отмена',review:'Ручное согласование',reject:'Ручное отклонение'};
    list.replaceChildren();
    if(!data.items.length)list.append(el('p',{class:'empty'},'Операций по выбранному фильтру пока нет.'));
    for(const item of data.items){const r=item.result||{},summary=item.rollback_of?'Восстановлено — '+(r.restored??0):
      item.method==='reject'?'Отклонено — '+(r.applied??0):'Связей — '+(r.linked??0)+' · Справочных номеров — '+(r.references??0);
      list.append(el('article',{class:'spec-stage','data-action':item.id},el('div',{},badge(methods[item.method]||'Ручная операция',
        ['api','codex_mcp','attach'].includes(item.method)),el('div',{},el('strong',{},date(item.created_at)),item.actor?' · '+item.actor:''),
        el('small',{class:'muted'},'Записей — '+item.claims),item.reason?el('small',{class:'muted'},item.reason):null),el('div',{},summary,' · Пропущено — '+(r.skipped??0)),
        manage&&item.rollback_ready?el('button',{type:'button',onClick:()=>relationWorkbenchRollback(host,item,message=>reload(message,item.id))},'Проверить отмену'):null));}
    list.append(el('div',{class:'actions'},page>1?catalogLink('Назад',path(page-1)):null,data.more?catalogLink('Далее',path(page+1)):null));
  }
  render();return host;
}

function relationWorkbenchRollback(host,item,reload) {
  const endpoint=relationWorkbenchEndpoint+'/history/'+encodeURIComponent(item.id)+'/rollback',opener=document.activeElement;
  let plan,busy=false;
  const status=el('div',{class:'notice',role:'status',tabIndex:-1});
  const reasonField=catalogField('Основание отмены','relation_history_reason','Отмена решения по связям',{maxLength:500});
  const reason=reasonField.querySelector('input');
  const retry=el('button',{type:'button',hidden:true,onClick:calculate},'Повторить расчёт');
  const apply=el('button',{type:'button',class:'danger',disabled:true,onClick:commit},'Отменить операцию');
  const cancel=el('button',{type:'button',onClick:()=>dialog.close()},'Закрыть');
  const dialog=el('dialog',{class:'spec-decision relation-workbench-dialog','aria-label':'Отмена операции',onClose:()=>{
    dialog.remove();if(opener?.isConnected)opener.focus({preventScroll:true});},onCancel:e=>{if(busy)e.preventDefault();}},
    el('h2',{},'Отмена операции'),el('p',{},date(item.created_at),' · Записей — '+item.claims),status,
    el('p',{class:'help'},'Будут восстановлены только те записи, которые после операции не были изменены. Это может изменить показ связей на витрине.'),
    reasonField,el('div',{class:'spec-confirm actions'},retry,apply,cancel));
  function message(text,error=false){status.className='notice'+(error?' error':'');status.textContent=text;if(error)status.focus();}
  function buttons(){cancel.disabled=retry.disabled=reason.disabled=busy;apply.disabled=busy||!plan?.counts.restorable;}
  async function calculate(){if(busy)return;busy=true;plan=null;retry.hidden=true;buttons();message('Проверяем актуальные ревизии…');
    try{plan=(await api(endpoint,{method:'POST',body:{}})).plan;const c=plan.counts;
      message('В операции — '+c.total+' · Можно восстановить — '+c.restorable+' · Пропустить — '+c.skipped+'.');}
    catch(error){message(errorText(error),true);retry.hidden=false;}finally{busy=false;buttons();}}
  async function commit(){if(busy||!plan?.counts.restorable)return;
    if(!reason.value.trim()){message('Укажите основание отмены.',true);reason.focus();return;}
    busy=true;buttons();message('Восстанавливаем предыдущие решения…');let result;
    try{result=await api(endpoint,{method:'POST',body:{confirmation:plan.token,reason:reason.value.trim()}});}
    catch(error){plan=null;retry.hidden=false;message(errorText(error)+' Повторите расчёт.',true);return;}
    finally{busy=false;buttons();}
    dialog.close();await reload('Восстановлено — '+result.restored+' · Пропущено — '+result.skipped+'.');}
  host.append(dialog);dialog.showModal();cancel.focus();calculate();
}
