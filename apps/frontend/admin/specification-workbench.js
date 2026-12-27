'use strict';

const specificationWorkbenchEndpoint='/api/specifications/workbench';

function specWorkbenchPart(item) {
  return catalogLink([item.brand,item.number].filter(Boolean).join(' ')||'Открыть запчасть',
    catalogPath('parts',item.part_id,new URLSearchParams({block:'specifications'})),{target:'_blank',rel:'noopener noreferrer'});
}

function specWorkbenchReasons(reasons=[]) {
  return [...new Set(reasons.map(reason=>specReasons[reason]||({deleted_parameter:'Характеристика удалена',
    choice:'Нет подходящего варианта списка',unmapped:'Название не сопоставлено',legacy_api:'Старое исследование API',
    exact_stage:'Точный номер найден, требуется ручная сверка'}[reason])||'Нужна сверка'))].join(' · ');
}

function specWorkbenchHint(reasons,group=false,stage=false) {
  if(reasons.includes('automation_failed'))return 'Локальный обработчик не смог сохранить значение. Откройте карточку или повторите расчёт после устранения ошибки.';
  if(reasons.includes('historical_mapping'))return 'В карточке уже есть значение из прежнего сопоставления. Сверьте его и выберите нужную характеристику.';
  if(reasons.some(reason=>['conflict','storefront_conflict','different_value'].includes(reason)))
    return 'Сравните значения и источники в карточке, выберите подтверждённое значение.';
  if(reasons.includes('conditional'))return 'Проверьте условие применения и уточните значение в карточке.';
  if(reasons.some(reason=>['source_mismatch','missing_source','stale_source','incomplete_evidence','rejected_source','different_sources','different_run','identity_changed','stale_value','stale_version','stale'].includes(reason)))
    return 'Сверьте бренд, артикул и источник. При необходимости выполните дополнительный поиск.';
  if(group)return 'Сверьте предлагаемое значение и источники выбранных деталей перед групповым согласованием.';
  if(stage)return 'Проверьте сохранённые значения и источники в партии, затем утвердите показ на витрине.';
  if(reasons.some(reason=>['free_text','identification'].includes(reason)))return 'Проверьте формулировку и сохраните решение в карточке.';
  if(reasons.some(reason=>['format','unit'].includes(reason)))return 'Проверьте формат и единицу, затем уточните значение в карточке.';
  if(reasons.includes('no_draft'))return 'Проверьте предложение и сохраните черновик в карточке.';
  return 'Откройте карточку и проверьте сохранённые сведения.';
}

function specWorkbenchSources(urls=[]) {
  const links=[];
  for(const url of new Set(urls)) {
    let parsed;try{parsed=new URL(url);}catch{continue;}
    if(!['https:','http:'].includes(parsed.protocol))continue;
    links.push(el('div',{},el('a',{href:parsed.href,target:'_blank',rel:'noopener noreferrer',title:parsed.href},parsed.hostname)));
  }
  return links.length?el('details',{},el('summary',{},'Источники · '+links.length),links):el('small',{class:'muted'},'Источник не указан');
}

function specWorkbenchExamples(examples,group,manage=false) {
  const eligible=new Set((group.review_fields||[]).map(field=>field.part_id+':'+field.parameter_id));
  const used=new Set(), choices=[];
  const fieldKey=item=>item.part_id+':'+(item.parameter_id||group.parameter_id);
  const rows=examples.map(item=>{
    const key=fieldKey(item),parameterId=item.parameter_id||group.parameter_id;
    let check=null;
    if(manage&&parameterId&&!used.has(key)&&eligible.has(key)&&item.can_approve_together!==false) {
      check=el('input',{type:'checkbox','aria-label':'Согласовать '+group.label+' · '+item.brand+' '+item.number});
      used.add(key);choices.push({check,field:{part_id:item.part_id,parameter_id:parameterId}});
    }
    const selected=eligible.has(key);
    return [el('div',{class:'spec-choice'},check,specWorkbenchPart(item)),
      el('div',{},el('strong',{},[item.value,item.unit].filter(Boolean).join(' ')||'—'),specWorkbenchSources(item.source_urls)),
      el('div',{},selected?badge('Можно согласовать',true):item.can_stage?badge('Ручное утверждение'):null,
        el('div',{},specWorkbenchReasons(item.reasons?.length?item.reasons:group.reasons)))];
  });
  return {rows,choices};
}

async function specificationWorkbenchPage(params,mode) {
  const review=mode==='review',manage=has('catalog.manage'),pageSize=25;
  let data,directory,history,manualHistory,rules,page=1,feedbackTimer;
  const openGroups=new Set();
  const status=el('div',{class:'notice spec-workbench-toast',role:'status',hidden:true});
  const summary=el('span',{class:'muted',role:'status'});
  const metrics=el('div',{class:'spec-workbench-metrics'}), list=el('div',{class:'spec-workbench-list'});
  async function load() {
    [data,directory,history,manualHistory,rules]=await Promise.all([api(specificationWorkbenchEndpoint),api(specDirectoryEndpoint),
      review?api(specificationActions+'stages?page=1&method=auto'):Promise.resolve(null),
      review?api(specificationActions+'stages?page=1&method=manual'):Promise.resolve(null),
      !review?api(specificationWorkbenchEndpoint+'/rules'):Promise.resolve(null)]);
  }
  await load();
  const getGroups=()=>review?data.review:data.proposals;
  const typeOptions=()=>[['','Все типы'],['unassigned','Без типа'],...directory.types.map(type=>[type.id,type.name])];
  const fieldKey=group=>group.parameter_id||'name:'+group.label;
  const parameterOptions=()=>[['','Все характеристики'],...new Map(getGroups().map(group=>[fieldKey(group),group.parameter_name||group.label]))]
    .sort((a,b)=>a[0]===''?-1:b[0]===''?1:a[1].localeCompare(b[1],'ru'));
  const typeField=catalogSelect('Тип запчасти','spec_workbench_type',typeOptions(),params.get('type')||'');
  const type=typeField.querySelector('select');
  const parameterField=catalogSelect('Характеристика','spec_workbench_parameter',parameterOptions(),params.get('field')||'');
  const parameter=parameterField.querySelector('select');
  const readinessField=catalogSelect(review?'Готовность':'Вид предложения','spec_workbench_state',review?
    [['','Все исключения'],['eligible','Можно согласовать вместе'],['stage','Ручное утверждение'],['individual','Требуется сверка карточек']]:
    [['','Все предложения'],['unknown','Новые названия'],['format','Формат и варианты']]);
  const readiness=readinessField.querySelector('select');
  const searchField=catalogField('Поиск','spec_workbench_search',params.get('q')||'',{type:'search',placeholder:'Бренд, артикул или характеристика'});
  const search=searchField.querySelector('input');
  const reloadButton=el('button',{type:'button',onClick:()=>reload()},'Обновить');
  const clear=el('button',{type:'button',onClick:()=>{type.value=parameter.value=readiness.value=search.value='';filter();search.focus();}},'Сбросить фильтры');
  const previous=el('button',{type:'button',onClick:()=>changePage(-1)},'Назад');
  const next=el('button',{type:'button',onClick:()=>changePage(1)},'Далее');
  const pager=el('div',{class:'actions spec-workbench-pager'},previous,next);
  const host=el('section',{class:'panel spec-workbench'},el('div',{class:'toolbar'},el('h2',{},review?'Согласование характеристик':'Новые предложения'),
    review?catalogLink('Новые предложения','#catalog/specifications/proposals'):catalogLink('Справочник','#catalog/specifications')),
    metrics,el('div',{class:'spec-workbench-filters'},searchField,typeField,parameterField,readinessField),
    el('div',{class:'toolbar spec-workbench-results'},summary,el('div',{class:'actions'},clear,reloadButton)),list,pager,status);

  function feedback(message,error=false,action) {
    clearTimeout(feedbackTimer);
    status.className='notice spec-workbench-toast '+(error?'error':'success');
    status.replaceChildren(message);
    if(action)status.append(el('div',{class:'actions'},el('button',{type:'button',onClick:action.run},action.label),
      el('button',{type:'button',onClick:()=>{status.hidden=true;search.focus({preventScroll:true});}},'Закрыть')));
    status.hidden=false;
    if(!error&&!action)feedbackTimer=setTimeout(()=>{status.hidden=true;},5000);
  }
  function updateSelect(select,options) {
    const old=select.value;
    select.replaceChildren(...options.map(([value,label])=>el('option',{value},label)));
    if(options.some(([value])=>value===old))select.value=old;
  }
  function anchors(groupId) {
    if(!groupId)return [];
    const rows=[...list.querySelectorAll('.spec-workbench-group')];
    const index=rows.findIndex(row=>row.dataset.group===groupId);
    if(index<0)return [];
    const row=rows[index],action=row.querySelector('[data-workbench-action]');
    const top=action?.getBoundingClientRect().top??row.getBoundingClientRect().top;
    return [row,rows[index+1],rows[index-1]].filter(Boolean).map(item=>({id:item.dataset.group,top}));
  }
  function restore(positions) {
    if(!positions.length)return;
    const rows=[...list.querySelectorAll('.spec-workbench-group')];
    const position=positions.find(item=>rows.some(row=>row.dataset.group===item.id));
    const row=position&&rows.find(row=>row.dataset.group===position.id);
    const action=row?.querySelector('[data-workbench-action]');
    if(!action){search.focus({preventScroll:true});search.scrollIntoView({block:'nearest'});return;}
    const rect=action.getBoundingClientRect(),target=Math.max(8,Math.min(position.top,window.innerHeight-rect.height-8));
    window.scrollBy(0,rect.top-target);action.focus({preventScroll:true});
  }
  async function reload(message,groupId,followup) {
    if(reloadButton.disabled)return;
    const positions=anchors(groupId);
    const rulesOpen=metrics.querySelector('.spec-workbench-rules')?.open;
    const pendingOpen=metrics.querySelector('.spec-workbench-pending')?.open;
    reloadButton.disabled=true;list.setAttribute('aria-busy','true');
    try {await load();if(!host.isConnected)return;updateSelect(type,typeOptions());updateSelect(parameter,parameterOptions());render();
      const rulesDetails=metrics.querySelector('.spec-workbench-rules'),pendingDetails=metrics.querySelector('.spec-workbench-pending');
      if(rulesDetails)rulesDetails.open=!!rulesOpen;if(pendingDetails)pendingDetails.open=!!pendingOpen;
      if(groupId==='rules')rulesDetails?.querySelector('summary').focus({preventScroll:true});
      else if(groupId==='pending')(pendingDetails?.querySelector('summary')||search).focus({preventScroll:true});
      else restore(positions);
      feedback(message||'Данные обновлены.',false,followup);}
    catch(error){if(host.isConnected)feedback((message?message+' ':'')+'Не удалось обновить список: '+errorText(error),true,
      {label:'Обновить список',run:()=>reload(message,groupId,followup)});}
    finally{reloadButton.disabled=false;list.removeAttribute('aria-busy');}
  }
  function filter(){page=1;openGroups.clear();renderGroups();}
  function changePage(delta){page+=delta;renderGroups();summary.scrollIntoView({block:'nearest'});}
  search.addEventListener('input',filter);
  for(const select of [type,parameter,readiness])select.addEventListener('change',filter);
  function normalize(text){return String(text??'').toLocaleLowerCase('ru').replaceAll('ё','е');}
  function contains(text,words){const value=normalize(text);return words.every(word=>value.includes(word));}
  function groupWords(group){return [group.label,group.type_name,group.parameter_name,group.unit,...group.values.map(item=>item.value)].join(' ');}
  function examplesFor(group,words) {
    if(!words.length||contains(groupWords(group),words))return group.examples;
    return group.examples.filter(item=>contains([item.brand,item.number,item.value,item.unit,groupWords(group)].join(' '),words));
  }
  function matches(group,words) {
    if(type.value==='unassigned'&&group.type_id||type.value&&type.value!=='unassigned'&&group.type_id!==type.value)return false;
    if(parameter.value&&fieldKey(group)!==parameter.value)return false;
    if(review) {
      if(readiness.value==='eligible'&&!group.can_approve_together)return false;
      if(readiness.value==='stage'&&!(group.manual_stage_parts||[]).length)return false;
      if(readiness.value==='individual'&&!group.examples.some(item=>!item.can_approve_together&&!item.can_stage))return false;
    } else if(readiness.value&&readiness.value!==group.kind)return false;
    return !words.length||contains(groupWords(group),words)||examplesFor(group,words).length>0;
  }
  function renderMetrics() {
    if(!review){metrics.replaceChildren(el('p',{class:'help'},'Сопоставьте новое название, определите характеристику или согласуйте вариант списка. Решение применяется к затронутым деталям по сохранённым исследованиям.'),
      specWorkbenchRules(host,rules?.rules||[],manage,message=>reload(message,'rules')));return;}
    const auto=history?.automation;
    const counts=[['В очереди автоматически',auto?.pending??'—'],['Ошибки автоматизации',auto?.failed??'—'],
      ['Групп на сверку',data.review.length],['Новых предложений',data.proposals.length]];
    const last=history?.stages?.[0];
    const pending=(manualHistory?.stages||[]).filter(item=>item.pending>0);
    const pendingList=pending.length?el('details',{class:'spec-workbench-pending'},el('summary',{},'Ручные партии до публикации · '+pending.length),
      el('ul',{class:'spec-directory-plain-list'},pending.map(item=>el('li',{},el('div',{},date(item.created_at),' · ',item.author,' · Значений — '+item.pending),
        manage?el('button',{type:'button',onClick:()=>specificationDecision(host,{kind:'publish',stage_id:item.id},message=>reload(message,'pending'))},'Проверить показ'):null))),
      catalogLink('Все ручные партии','#catalog/specifications/history?method=manual')):null;
    metrics.replaceChildren(el('dl',{class:'type-template-scope'},counts.map(([label,count])=>el('div',{},el('dt',{},label),el('dd',{},count)))),
      el('p',{class:'help'},last?`Последняя автоматическая партия ${date(last.created_at)} · согласовано ${last.summary.changed}. `:'Автоматических согласований пока нет. ',
        catalogLink('История автоматических решений','#catalog/specifications/history?method=auto')));
    if(pendingList)metrics.append(pendingList);
    if(auto?.failures?.length) {
      const retry=manage?el('button',{type:'button',onClick:async event=>{
        const button=event.currentTarget;button.disabled=true;
        try {
          const result=await api(specificationWorkbenchEndpoint+'/retry',{method:'POST',body:{}});
          await reload('Повторный локальный расчёт поставлен в очередь для деталей: '+result.queued+'.');
        } catch(error) {feedback(errorText(error),true);}
        finally{button.disabled=false;}
      }},'Повторить локальный расчёт'):null;
      metrics.append(el('details',{class:'spec-workbench-failures'},el('summary',{},'Ошибки автоматизации · '+auto.failed),
        el('ul',{class:'spec-directory-plain-list'},auto.failures.map(item=>el('li',{},specWorkbenchPart(item),el('div',{class:'muted'},item.error)))),retry));
    }
  }
  function renderGroup(group,words) {
    const examples=examplesFor(group,words);
    const eligibleCount=(group.review_fields||[]).length;
    const stageParts=new Set(group.manual_stage_parts||[]);
    const title=el('div',{class:'spec-workbench-group-title'},el('strong',{},group.label),
      group.parameter_name&&group.parameter_name!==group.label?el('small',{class:'muted'},'Параметр '+group.parameter_name):null,
      el('small',{class:'muted'},group.type_name||'Без типа',group.unit?' · '+group.unit:''));
    const kind=review?(eligibleCount?'Можно согласовать вместе':stageParts.size?'Ручное утверждение':'Требуется сверка'):group.kind==='unknown'?'Новое название':'Формат или вариант';
    const state=el('div',{class:'spec-workbench-group-state'},badge(kind,review&&!!eligibleCount),
      el('small',{class:'muted'},'Деталей: '+group.parts_count),
      review&&eligibleCount?el('small',{class:'muted'},'Готово к групповому согласию: '+eligibleCount):null,
      review&&stageParts.size?el('small',{class:'muted'},'Для ручной партии: '+stageParts.size):null);
    const values=group.values.map(item=>item.value+' ('+item.count+')');
    const complete=message=>reload(message,group.id);
    const previewButton=!review&&manage?el('button',{type:'button',class:'primary','aria-label':'Разобрать предложение '+group.label,'data-workbench-action':'true',
      onClick:()=>specWorkbenchProposalDialog(host,group,directory,complete)},'Разобрать предложение'):null;
    const body=el('article',{class:'spec-workbench-group','data-group':group.id},el('div',{class:'spec-workbench-group-head'},title,state,previewButton),
      el('div',{class:'spec-workbench-reasons'},specWorkbenchReasons(group.reasons)),
      values.length?el('p',{class:'help'},'Значения: '+values.slice(0,5).join(' · ')+(values.length>5?' · ещё '+(values.length-5):'')):null,
      review?el('p',{class:'help'},specWorkbenchHint(group.reasons,!!eligibleCount,!!stageParts.size)):null);
    if(!examples.length)return body;
    const details=el('details',{class:'spec-workbench-examples',open:!!words.length||openGroups.has(group.id)},el('summary',{'data-workbench-action':'true'},
      'Карточки и источники · '+examples.length+(examples.length!==group.examples.length?' из '+group.examples.length:'')));
    function draw(){
      if(!details.open||details.querySelector('.table-scroll'))return;
      const {rows,choices}=specWorkbenchExamples(examples,group,review&&manage);
      if(choices.length) {
      const limit=100;
      const count=el('span',{role:'status',class:'muted'});
        const selectAll=el('input',{type:'checkbox','aria-label':'Выбрать все доступные значения группы '+group.label});
        const approve=el('button',{type:'button',class:'primary',disabled:true,onClick:()=>{
          const fields=choices.filter(item=>item.check.checked).map(item=>item.field);
          specWorkbenchReviewDialog(host,fields,complete);
        }},'Проверить согласование');
        function update(){const selected=choices.filter(item=>item.check.checked).length;
          count.textContent='Выбрано значений: '+selected+(choices.length>limit?' · до '+limit+' за раз':'');
          selectAll.checked=selected===Math.min(choices.length,limit);selectAll.indeterminate=selected>0&&!selectAll.checked;approve.disabled=!selected;
          for(const item of choices)item.check.disabled=selected>=limit&&!item.check.checked;}
        selectAll.addEventListener('change',()=>{
          const selected=selectAll.checked;
          for(const [index,item] of choices.entries())item.check.checked=selected&&index<limit;
          update();
        });
        for(const item of choices)item.check.addEventListener('change',update);
        details.append(el('div',{class:'toolbar spec-workbench-group-tools'},el('label',{class:'check'},selectAll,
          choices.length>limit?'Выбрать первые '+limit:'Выбрать доступные'),count,approve));update();
      }
      if(review&&manage&&stageParts.size) {
        const matching=[...new Set(examples.filter(item=>stageParts.has(item.part_id)).map(item=>item.part_id))];
        if(matching.length)details.append(el('div',{class:'actions spec-workbench-group-tools'},
          el('button',{type:'button',class:'primary',onClick:()=>specificationDecision(host,{kind:'stage',parts:matching.slice(0,100)},(message,answer)=>
            reload(message,group.id,{label:'Проверить показ',run:()=>specificationDecision(host,{kind:'publish',stage_id:answer.command_id},
              nextMessage=>reload(nextMessage,'pending'))}))},
            'Проверить ручную партию · '+Math.min(matching.length,100)),
          matching.length>100?el('span',{class:'muted'},'По 100 деталей за один раз'):null));
      }
      details.append(table(['Запчасть','Предложенное значение','Решение и причина'],rows));
    }
    details.addEventListener('toggle',()=>{if(details.open)openGroups.add(group.id);else openGroups.delete(group.id);draw();});
    draw();body.append(details);return body;
  }
  function renderGroups() {
    const words=normalize(search.value).trim().split(/\s+/).filter(Boolean);
    const groups=getGroups().filter(group=>matches(group,words));
    const totalPages=Math.max(1,Math.ceil(groups.length/pageSize));page=Math.min(totalPages,Math.max(1,page));
    summary.textContent=`Найдено групп: ${groups.length}`+(totalPages>1?` · Страница ${page} из ${totalPages}`:'');
    previous.disabled=page<=1;next.disabled=page>=totalPages;pager.hidden=totalPages===1;
    list.replaceChildren(...(groups.length?groups.slice((page-1)*pageSize,page*pageSize).map(group=>renderGroup(group,words)):
      [el('p',{class:'empty'},'По выбранным условиям групп пока нет.')]));
  }
  function render(){renderMetrics();renderGroups();}
  render();return host;
}

function specWorkbenchReviewDialog(host,fields,reload) {
  const endpoint=specificationWorkbenchEndpoint+'/review',opener=document.activeElement;
  const status=el('div',{class:'notice',role:'status',tabIndex:-1}),body=el('div',{class:'spec-report'});
  let plan=null,busy=false;
  const retry=el('button',{type:'button',hidden:true,onClick:calculate},'Повторить расчёт');
  const apply=el('button',{type:'button',class:'primary',disabled:true,onClick:commit},'Согласовать и опубликовать');
  const cancel=el('button',{type:'button',onClick:()=>dialog.close()},'Отмена');
  const dialog=el('dialog',{class:'spec-decision spec-workbench-dialog','aria-label':'Групповое согласование',onClose:()=>{
    dialog.remove();if(opener?.isConnected)opener.focus({preventScroll:true});
  },onCancel:event=>{if(busy)event.preventDefault();}},el('h2',{},'Групповое согласование'),status,body,
    el('div',{class:'spec-confirm actions'},retry,apply,cancel));
  function message(text,error=false){status.className='notice'+(error?' error':'');status.textContent=text;if(error)status.focus();}
  function buttons(){cancel.disabled=retry.disabled=busy;apply.disabled=busy||!plan||!plan.counts.values;}
  function renderPlan(){
    const {counts,items}=plan;
    body.replaceChildren(el('p',{},'Деталей — '+counts.parts+' · К публикации — '+counts.values+' · Пропущено — '+counts.skipped),
      el('p',{class:'help'},'Проверьте значения и источники. Подтверждённые менеджером подходящие значения будут опубликованы.'),
      table(['Запчасть','Характеристика','Значение и источники','Решение'],items.map(item=>[
        specWorkbenchPart(item),item.name||'—',specificationProof(item),item.skip?specWorkbenchReasons(item.reasons?.length?item.reasons:[item.skip]):'Будет опубликовано'])));
  }
  async function calculate(){
    if(busy)return;busy=true;plan=null;retry.hidden=true;body.replaceChildren();buttons();message('Проверяем значения, источники и ручные правки…');
    try{const response=await api(endpoint,{method:'POST',body:{fields}});plan=response.plan;renderPlan();message('Расчёт готов.');}
    catch(error){retry.hidden=false;message(errorText(error)+' Повторите расчёт.',true);}finally{busy=false;buttons();}
  }
  async function commit(){
    if(busy||!plan||!plan.counts.values)return;busy=true;buttons();message('Сохраняем согласованные значения…');
    let response;
    try{response=await api(endpoint,{method:'POST',body:{fields,confirmation:plan.token}});}
    catch(error){plan=null;retry.hidden=false;body.replaceChildren();message(errorText(error)+' Повторите расчёт.',true);return;}
    finally{busy=false;buttons();}
    dialog.close();await reload('Согласовано и опубликовано значений: '+response.counts.values+'.');
  }
  host.append(dialog);dialog.showModal();cancel.focus();calculate();
}

function specWorkbenchProposalDialog(host,group,directory,reload) {
  const endpoint=specificationWorkbenchEndpoint+'/decision',opener=document.activeElement;
  const active=directory.parameters.filter(parameter=>specificationDefinitionState(parameter)==='active'&&!parameter.identification);
  const actions=[];
  if(group.kind==='unknown') {
    actions.push(['map_global','Сопоставить для всех типов']);
    if(group.type_id)actions.push(['map_type','Сопоставить только для этого типа']);
    actions.push(['create','Создать характеристику']);
  }
  if(group.kind==='format')actions.push(['map_value','Сопоставить значение с другой характеристикой']);
  if(group.kind==='format'&&group.parameter_kind==='choice'&&group.reasons.includes('format')&&active.some(parameter=>parameter.id===group.parameter_id))
    actions.push(['add_option','Добавить вариант в список']);
  actions.push(['ignore','Игнорировать предложение']);
  const actionField=catalogSelect('Решение','spec_proposal_action',actions);
  const action=actionField.querySelector('select');
  const targetSearchField=catalogField('Поиск характеристики','spec_proposal_search','',{type:'search',placeholder:'Название или синоним'});
  const targetSearch=targetSearchField.querySelector('input');
  const targetField=catalogSelect('Параметр справочника','spec_proposal_target',[['','Выберите характеристику']]);
  const target=targetField.querySelector('select');
  const nameField=catalogField('Название','spec_proposal_name',group.label,{maxLength:120});
  const name=nameField.querySelector('input');
  const kindField=catalogSelect('Формат значения','spec_proposal_kind',Object.entries(specDirectoryKinds),group.unit?'number':'text');
  const kind=kindField.querySelector('select');
  const unitField=catalogField('Единица измерения','spec_proposal_unit',group.unit||'',{maxLength:24});
  const unit=unitField.querySelector('input');
  const optionsField=inputField('Допустимые варианты','spec_proposal_options',[...new Set(group.values.map(item=>item.value))].join('\n'),{tag:'textarea',rows:4});
  const options=optionsField.querySelector('textarea');
  const common=el('input',{type:'checkbox'});
  const assign=el('input',{type:'checkbox',checked:true});
  const optionValueField=catalogSelect('Вариант для списка','spec_proposal_option',group.values.map(item=>[item.value,item.value+' ('+item.count+')']));
  const optionValue=optionValueField.querySelector('select');
  const mapping=el('div',{},el('div',{class:'fields'},targetSearchField,targetField));
  const valueMappingHelp=el('p',{class:'help'},'Сопоставление действует для этого значения и единицы в пределах текущего типа.');
  const definition=el('fieldset',{},el('legend',{},'Новое определение'),nameField,el('div',{class:'fields'},kindField,unitField),optionsField,
    el('label',{class:'check'},common,'Общая характеристика'),el('p',{class:'help'},'Используется как общий параметр справочника. В наборы типов добавляется отдельно.'));
  const assignment=el('label',{class:'check'},assign,'Добавить характеристику в затронутые наборы типов');
  const ignoreText=el('p',{class:'help'},'Предложение будет исключено из очереди для этого названия или значения.');
  const status=el('div',{class:'notice',role:'status',tabIndex:-1}),result=el('div');
  const fields=el('div',{class:'spec-proposal-fields'},actionField,mapping,valueMappingHelp,definition,optionValueField,assignment,ignoreText);
  let plan=null,busy=false;
  const preview=el('button',{type:'button',onClick:calculate},'Проверить решение');
  const apply=el('button',{type:'button',class:'primary',disabled:true,onClick:commit},'Применить решение');
  const cancel=el('button',{type:'button',onClick:()=>dialog.close()},'Отмена');
  const dialog=el('dialog',{class:'spec-decision spec-workbench-dialog','aria-labelledby':'spec-proposal-title',onClose:()=>{
    dialog.remove();if(opener?.isConnected)opener.focus({preventScroll:true});
  },onCancel:event=>{if(busy)event.preventDefault();}},el('h2',{id:'spec-proposal-title'},'Разобрать предложение'),
    el('div',{class:'spec-report'},el('p',{},el('strong',{},group.label),' · '+(group.type_name||'Без типа')),
      el('p',{class:'help'},'Деталей: '+group.parts_count+' · '+specWorkbenchReasons(group.reasons)),fields,status,result),
    el('div',{class:'spec-confirm actions'},preview,apply,cancel));
  function message(text,error=false){status.className='notice'+(error?' error':'');status.textContent=text;if(error)status.focus();}
  function reset(){plan=null;result.replaceChildren();status.textContent='';buttons();}
  function updateFields(){
    const value=action.value,map=['map_global','map_type','map_value'].includes(value),create=value==='create',add=value==='add_option';
    mapping.hidden=!map;definition.hidden=!create;optionValueField.hidden=!add;assignment.hidden=!map&&!create;ignoreText.hidden=value!=='ignore';
    valueMappingHelp.hidden=value!=='map_value';unitField.hidden=kind.value!=='number';optionsField.hidden=kind.value!=='choice';reset();
  }
  function filterTargets(){
    const selected=target.value,query=targetSearch.value.trim().toLocaleLowerCase('ru');
    const matches=active.filter(parameter=>(group.kind!=='format'||parameter.id!==group.parameter_id)&&
      [parameter.name,...parameter.aliases].join(' ').toLocaleLowerCase('ru').includes(query));
    target.replaceChildren(el('option',{value:''},'Выберите характеристику'),...matches.map(parameter=>el('option',{value:parameter.id},
      specificationDefinitionLabel(parameter)+' · '+specDirectoryKinds[parameter.kind])));
    if(matches.some(item=>item.id===selected))target.value=selected;
    reset();
  }
  function buttons(){fields.inert=busy;cancel.disabled=preview.disabled=busy;apply.disabled=busy||!plan;}
  function decision(){
    const value=action.value,input={group_id:group.id,action:value};
    if(['map_global','map_type','map_value'].includes(value)){
      if(!target.value){message('Выберите характеристику справочника.',true);target.focus();return null;}
      input.parameter_id=target.value;input.assign_to_type=assign.checked;
      if(value==='map_value'&&group.values.length===1)input.value=group.values[0].value;
    }
    if(value==='create'){
      if(!name.value.trim()){message('Укажите название характеристики.',true);name.focus();return null;}
      const variants=kind.value==='choice'?options.value.split(/\r?\n/).map(item=>item.trim()).filter(Boolean):[];
      const normalized=variants.map(item=>item.toLocaleLowerCase('ru').replace(/\s+/g,' ').replaceAll('ё','е'));
      if(kind.value==='choice'&&(variants.length<2||variants.length>50||new Set(normalized).size!==variants.length||variants.some(item=>item.length>100))){
        message('Укажите от 2 до 50 разных допустимых вариантов.',true);options.focus();return null;
      }
      input.definition={name:name.value.trim(),kind:kind.value,unit:kind.value==='number'?unit.value.trim():'',options:variants,common:common.checked};
      input.assign_to_type=assign.checked;
    }
    if(value==='add_option'){input.parameter_id=group.parameter_id;input.value=optionValue.value;}
    if(value==='ignore'&&group.kind==='format'&&group.values.length===1)input.value=group.values[0].value;
    return input;
  }
  let request;
  async function calculate(){
    if(busy)return;request=decision();if(!request)return;
    busy=true;plan=null;result.replaceChildren();buttons();message('Рассчитываем охват решения…');
    try{const response=await api(endpoint,{method:'POST',body:request});plan=response.plan;
      result.replaceChildren(el('dl',{class:'type-template-scope'},[['Деталей',plan.affected_parts],['Типов',plan.affected_types]].map(([label,count])=>
        el('div',{},el('dt',{},label),el('dd',{},count)))));
      if(plan.parameter_name)result.append(el('p',{},'Характеристика: '+plan.parameter_name));
      message('Расчёт готов. Проверьте охват и подтвердите решение.');}
    catch(error){message(errorText(error),true);}finally{busy=false;buttons();}
  }
  async function commit(){
    if(busy||!plan)return;busy=true;buttons();message('Сохраняем решение…');let response;
    try{response=await api(endpoint,{method:'POST',body:{...request,confirmation:plan.token}});}
    catch(error){plan=null;result.replaceChildren();message(errorText(error)+' Проверьте решение повторно.',true);return;}
    finally{busy=false;buttons();}
    dialog.close();await reload('Решение сохранено. Деталей — '+response.affected_parts+', типов — '+response.affected_types+'.');
  }
  action.addEventListener('change',updateFields);kind.addEventListener('change',updateFields);
  targetSearch.addEventListener('input',filterTargets);
  for(const item of [target,name,unit,options,common,assign,optionValue])item.addEventListener('input',reset);
  filterTargets();updateFields();host.append(dialog);dialog.showModal();action.focus();
}

function specWorkbenchRuleLabel(rule) {
  return rule.kind==='ignore'?'Игнорирование предложения':'Сопоставление значения';
}

function specWorkbenchRules(host,rules,manage,reload) {
  const current=rules.filter(rule=>!rule.revoked_at),revoked=rules.filter(rule=>rule.revoked_at);
  function item(rule) {
    return el('li',{class:'spec-workbench-rule'},el('div',{},el('strong',{},specWorkbenchRuleLabel(rule)),
      el('div',{},rule.parameter_name||rule.label||'—',rule.value?' · '+rule.value:'',rule.unit?' '+rule.unit:''),
      rule.target_parameter_name?el('div',{},'Назначено характеристике «'+rule.target_parameter_name+'»'):null,
      el('small',{class:'muted'},rule.type_name||'Без типа',' · ',date(rule.created_at)),
      rule.revoked_at?el('small',{class:'muted'},'Отменено '+date(rule.revoked_at)):null),
      manage&&!rule.revoked_at?el('button',{type:'button',onClick:()=>specWorkbenchRevokeRuleDialog(host,rule,reload)},'Отменить правило'):null);
  }
  function list(items){return el('ul',{class:'spec-directory-plain-list'},items.map(item));}
  return el('details',{class:'spec-workbench-rules'},el('summary',{},'Действующие правила обработки · '+current.length),
    el('p',{class:'help'},'Отмените сохранённое правило, если соответствующие предложения нужно снова проверить.'),
    current.length?list(current):el('p',{class:'muted'},'Правил игнорирования и сопоставления значений пока нет.'),
    revoked.length?el('details',{},el('summary',{},'Отменённые правила · '+revoked.length),list(revoked)):null);
}

function specWorkbenchRevokeRuleDialog(host,rule,reload) {
  const endpoint=specificationWorkbenchEndpoint+'/rules/'+encodeURIComponent(rule.id)+'/revoke',opener=document.activeElement;
  let plan,busy=false;
  const message=el('div',{class:'notice',role:'status',tabIndex:-1});
  const retry=el('button',{type:'button',hidden:true,onClick:calculate},'Повторить расчёт');
  const apply=el('button',{type:'button',class:'primary',disabled:true,onClick:commit},'Отменить правило');
  const cancel=el('button',{type:'button',onClick:()=>dialog.close()},'Закрыть');
  const dialog=el('dialog',{class:'spec-decision spec-workbench-dialog','aria-label':'Отменить правило',
    onClose:()=>{dialog.remove();if(opener?.isConnected)opener.focus({preventScroll:true});},onCancel:event=>{if(busy)event.preventDefault();}},
    el('h2',{},'Отменить правило'),el('p',{},specWorkbenchRuleLabel(rule),' · ',rule.parameter_name||rule.label,' · ',rule.value||rule.unit||''),
    el('p',{class:'help'},'Предложения снова станут доступны для сверки. Ранее сохранённые решения по значениям останутся в силе.'),
    message,el('div',{class:'spec-confirm actions'},retry,apply,cancel));
  function update(text,error=false){message.className='notice'+(error?' error':'');message.textContent=text;if(error)message.focus();}
  function buttons(){cancel.disabled=retry.disabled=busy;apply.disabled=busy||!plan;}
  async function calculate(){
    if(busy)return;busy=true;plan=null;retry.hidden=true;buttons();update('Проверяем актуальность правила…');
    try{plan=(await api(endpoint,{method:'POST',body:{}})).plan;update('Подтвердите отмену правила.');}
    catch(error){update(errorText(error),true);retry.hidden=false;}finally{busy=false;buttons();}
  }
  async function commit(){
    if(busy||!plan)return;busy=true;buttons();update('Отменяем правило…');
    try{await api(endpoint,{method:'POST',body:{confirmation:plan.token}});}
    catch(error){plan=null;retry.hidden=false;update(errorText(error)+' Повторите расчёт.',true);return;}
    finally{busy=false;buttons();}
    dialog.close();await reload('Правило отменено. Предложения пересчитаны.');
  }
  host.append(dialog);dialog.showModal();cancel.focus();calculate();
}
