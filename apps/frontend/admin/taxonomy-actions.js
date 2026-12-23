'use strict';

const taxonomyDecisionReasons={
  protected:'Есть сохранённое решение',
  stale:'Изменились данные детали или источника',
  pending_research:'Новое исследование',
  dismissed:'Предложение отклонено',
  seen:'Предложение уже обработано',
  conflicting:'Расхождение в предложениях',
  evidence:'Недостаточно подтверждений назначения',
  legacy_evidence:'В старом результате не указано точное основание',
  missing_type:'Типа нет в справочнике',
  missing_path:'Пути нет в рубрикаторе',
  changed_type:'Тип изменился',
  changed_path:'Путь изменился',
  tree_change:'Предложено изменение рубрикатора',
  invalid:'Проверьте формат предложения',
  no_research:'Нет результата исследования',
};

function taxonomyDecision(host, parts, beforeSave=()=>true) {
  if (!has('catalog.read') || !has('catalog.manage') || !parts.length) return;
  const labels = new Map(parts.map(part => [part.id, [part.brand_name, part.primary_number ||
    part.numbers?.find(n => n.id===part.primary_number_id)?.number].filter(Boolean).join(' · ') || part.name]));
  const selection = [...labels.keys()];
  if (selection.length>100) {
    notice('Выберите до 100 запчастей для проверки типов и рубрик.', 'error');
    return;
  }
  const endpoint = '/api/taxonomy/actions';
  const title = el('h2', {id:'taxonomy-action-title'}, 'Проверка типов и рубрик');
  const message = el('div', {class:'notice',role:'status',tabIndex:-1});
  const body = el('div', {class:'spec-report'});
  const defaultReason = 'Сверка по сохранённым источникам';
  const reason = inputField('Основание решения','taxonomy_action_reason',defaultReason,{maxLength:500,required:true});
  const input = reason.querySelector('input');
  reason.hidden=true;
  const submit = el('button',{type:'button',class:'primary',hidden:true,onClick:save},'Назначить');
  const back = el('button',{type:'button',hidden:true,onClick:preview},'Назад');
  const close = el('button',{type:'button',onClick:()=>dialog.close()},'Закрыть');
  const returnFocus = document.activeElement;
  const dialog = el('dialog',{class:'spec-decision taxonomy-decision','aria-labelledby':title.id,
    onClose:()=>{dialog.remove();if(returnFocus?.isConnected)returnFocus.focus();},
    onCancel:event=>{if(close.disabled)event.preventDefault();}},
    title,message,body,el('div',{class:'spec-confirm'},reason,el('div',{class:'actions'},submit,back,close)));
  let plan, undo, commandId, refresh, request=0;

  function status(text,error=false) {
    message.className='notice'+(error?' error':'');
    message.textContent=text;
    if (error) message.focus();
  }
  function partLink(item) {
    return catalogLink(labels.get(item.part_id)||[item.brand||item.brand_name,item.number||item.primary_number].filter(Boolean).join(' · ')||'Карточка детали · '+shortId(item.part_id),
      catalogPath('parts',item.part_id,new URLSearchParams({block:'taxonomy'})),
      {target:'_blank',rel:'noopener noreferrer'});
  }
  function paths(value) {
    return (value||[]).map(path=>Array.isArray(path)?path.join(' / '):path).filter(Boolean).sort((a,b)=>a.localeCompare(b,'ru'));
  }
  function explanation(item) {
    return [...new Set((item.reasons||[]).map(code=>taxonomyDecisionReasons[code]||'Проверить предложение'))].join(' · ');
  }
  function groups(items, ready=false) {
    const found=new Map();
    for (const item of items) {
      const proposed=item.proposed_type||'Тип не предложен';
      const originalPaths=paths(item.proposed_paths);
      const chosenType=item.type_name||proposed;
      const chosenPaths=paths(item.category_paths);
      const key=JSON.stringify([proposed,originalPaths,ready?chosenType:null,ready?chosenPaths:null]);
      if (!found.has(key)) found.set(key,{proposed,originalPaths,chosenType,chosenPaths,rows:[]});
      found.get(key).rows.push(item);
    }
    return [...found.values()].sort((a,b)=>b.rows.length-a.rows.length || a.proposed.localeCompare(b.proposed,'ru'));
  }
  function groupRow(group, ready) {
    const {proposed,originalPaths,chosenType,chosenPaths,rows}=group;
    const changed=ready&&(chosenType!==proposed||JSON.stringify(chosenPaths)!==JSON.stringify(originalPaths));
    const reasons=[...new Set(rows.flatMap(item=>item.reasons||[]).map(code=>taxonomyDecisionReasons[code]||'Проверить предложение'))];
    const details=el('details',{class:'taxonomy-decision-group',open:!ready&&rows.length<=3},
      el('summary',{},el('span',{class:'taxonomy-group-title'},el('strong',{},ready?chosenType:proposed),
        el('span',{class:'muted'},rows.length+' дет.')),
      el('span',{class:'taxonomy-group-path'},(ready?chosenPaths:originalPaths).join(' · ')||'Рубрика не предложена'),
      !ready&&reasons.length?el('span',{class:'help taxonomy-group-path'},reasons.join(' · ')):null),
      changed?el('p',{class:'help'},'Предложение ИИ — '+proposed,originalPaths.length?' · '+originalPaths.join(' · '):null):null,
      el('ul',{class:'taxonomy-decision-parts'},rows.map(item=>el('li',{},partLink(item),
        !ready&&explanation(item)?el('small',{},explanation(item)):null))));
    return details;
  }
  function report() {
    const {summary,items}=plan;
    status('Выбрано — '+summary.parts+' · Готово — '+summary.ready+' · На сверку — '+summary.review+' · Без новой классификации — '+summary.none);
    body.replaceChildren();
    if (summary.ready) body.append(el('p',{},'Типы и рубрики готовых деталей сразу обновятся в каталоге и подборе на витрине.'));
    const review=items.filter(item=>item.outcome==='review');
    const ready=items.filter(item=>item.outcome==='ready');
    const none=items.filter(item=>item.outcome==='none');
    if (review.length) body.append(el('h3',{},'Нужна сверка · '+review.length),...groups(review).map(group=>groupRow(group,false)));
    if (ready.length) body.append(el('h3',{},'Будет назначено · '+ready.length),...groups(ready,true).map(group=>groupRow(group,true)));
    if (none.length) body.append(el('details',{class:'spec-group'},el('summary',{},'Без новой классификации · '+none.length),
      el('ul',{class:'taxonomy-decision-parts'},none.map(item=>el('li',{},partLink(item),
        el('small',{},explanation(item)||'Нет нового предложения'))))));
    if (!items.length) body.append(el('p',{},'Новых предложений по выбранным деталям нет.'));
    if (selection.length>1) body.append(el('p',{class:'help'},'История и отмена доступны при выборе одной детали из операции.'));
    reason.hidden=submit.hidden=!summary.ready;
    submit.textContent='Назначить · '+summary.ready;
  }
  function historyRows(items) {
    const rolled=new Set(items.map(action=>action.rollback_of).filter(Boolean));
    const methods={api:'API',codex_mcp:'Codex',batch:'Партия',rollback:'Отмена'};
    return table(['Дата','Запуск','Итог по всей операции','Действие'],items.map(action=>{
      const result=action.result||{};
      return [date(action.created_at),methods[action.method]||'Классификация',
        action.rollback_of?'Отменено — '+(result.restored||0)+' · Пропущено — '+(result.skipped||0):
          'Назначено — '+(result.applied??action.parts),
        action.rollback_of?'—':rolled.has(action.id)?'Отмена выполнена':
          el('button',{type:'button',onClick:()=>confirmUndo(action)},'Проверить отмену')];
    }));
  }
  function confirmUndo(action) {
    request++;
    undo=action;
    commandId=crypto.randomUUID();
    refresh=false;
    title.textContent='Отмена классификации';
    status('Операция от '+date(action.created_at)+' · Назначено деталей — '+(action.result?.applied??action.parts));
    body.replaceChildren(el('p',{},el('strong',{},'Отмена затрагивает всю операцию, включая другие детали партии.')),
      el('p',{},'Изменение классификации отразится на витрине. Более поздние решения менеджера сохранятся.'));
    reason.hidden=submit.hidden=back.hidden=false;
    submit.className='danger';
    submit.textContent='Отменить всю операцию';
    input.value='Отмена решения по классификации';
    input.focus();
  }
  async function preview() {
    const sequence=++request;
    if (undo) input.value=defaultReason;
    undo=plan=null;
    refresh=false;
    commandId=crypto.randomUUID();
    title.textContent='Проверка типов и рубрик';
    body.replaceChildren();
    reason.hidden=submit.hidden=back.hidden=true;
    submit.className='primary';
    status('Проверяем предложения, справочники и сохранённые решения…');
    const tasks=[api(endpoint+'/preview',{method:'POST',body:{parts:selection}})];
    if (selection.length===1) tasks.push(api(endpoint+'?part_id='+encodeURIComponent(selection[0])));
    const [proposals,history]=await Promise.allSettled(tasks);
    if (!dialog.open || sequence!==request) return;
    if (proposals.status==='fulfilled') {
      plan=proposals.value;
      report();
    } else {
      refresh=true;
      submit.hidden=false;
      submit.textContent='Повторить расчёт';
      status(errorText(proposals.reason),true);
    }
    if (history?.status==='fulfilled') {
      const items=history.value.items||[];
      const details=el('details',{class:'spec-group',open:!plan?.summary.ready},
        el('summary',{},'История и отмена · '+items.length),historyRows(items));
      body.append(details);
    } else if (history?.status==='rejected') {
      body.append(el('p',{role:'alert'},'История недоступна. '+errorText(history.reason),
        el('button',{type:'button',onClick:preview},'Повторить расчёт')));
    }
  }
  async function save() {
    if (refresh) return preview();
    if (!undo&&!plan?.summary.ready) return;
    if (!input.value.trim()) {
      input.setAttribute('aria-invalid','true');
      status('Укажите основание решения.',true);
      input.focus();
      return;
    }
    if (!beforeSave()) return;
    input.removeAttribute('aria-invalid');
    close.disabled=submit.disabled=back.disabled=input.disabled=body.inert=true;
    submit.setAttribute('aria-busy','true');
    status(undo?'Проверяем поздние изменения и отменяем назначения…':'Повторно проверяем и назначаем типы и рубрики…');
    const args=undo?{action_id:undo.id}:{parts:selection,token:plan.token};
    try {
      const result=await api(endpoint+(undo?'/rollback':'/apply'),{method:'POST',
        body:{...args,command_id:commandId,reason:input.value.trim()}});
      if (!host.isConnected) return;
      dialog.close();
      await renderPage(undo?'Отменено назначений — '+result.restored+'. Пропущено — '+result.skipped+'.':
        'Классификация сохранена для деталей — '+result.applied+'. Пропущено — '+result.skipped+'.');
    } catch (error) {
      close.disabled=submit.disabled=back.disabled=input.disabled=body.inert=false;
      submit.removeAttribute('aria-busy');
      if (error.status===409) {
        refresh=true;
        submit.textContent='Пересчитать';
        submit.className='primary';
      }
      status(errorText(error),true);
    }
  }
  host.append(dialog);
  dialog.showModal();
  preview();
}

async function taxonomyGroupsPage(data) {
  const endpoint='/api/taxonomy/actions';
  const manage=has('catalog.manage');
  const message=el('div',{class:'notice',role:'status',tabIndex:-1});
  const results=el('div',{class:'taxonomy-groups-list'});
  const search=taxonomySearch('Найти тип или предложенную рубрику',filter);
  const body=el('div',{class:'taxonomy-groups'},message,search,results);
  const page=section('Группы предложений ИИ',body,catalogLink('← Типы запчастей',catalogPath('types')));
  let editor, opener, busy=false;
  let report=await api(endpoint+'/groups');

  function status(text,kind='') {
    message.className='notice'+(kind?' '+kind:'');
    message.textContent=text;
    if(kind==='error'||kind==='success') message.focus();
  }
  function filter(query) {
    for (const row of results.querySelectorAll('.taxonomy-proposal-group'))
      row.hidden=!taxonomyMatches(row.dataset.search,query);
    const empty=results.querySelector('.taxonomy-groups-empty');
    if(empty) empty.hidden=[...results.querySelectorAll('.taxonomy-proposal-group')].some(row=>!row.hidden);
  }
  function pathList(group) {
    return group.proposed_paths.map(path=>path.join(' / '));
  }
  function render(resultMessage='') {
    const groups=report.groups;
    const {parts,ready,review,none}=report.summary;
    status((resultMessage?resultMessage+' ':'')+'Деталей — '+parts+' · Готово — '+ready+' · На сверку — '+review+
      ' · Без новой классификации — '+none,resultMessage?'success':'');
    editor=opener=null;
    results.replaceChildren();
    for(const group of groups) {
      const paths=pathList(group);
      const reasons=Object.entries(group.reasons).sort((a,b)=>b[1]-a[1]).map(([code,count])=>
        (taxonomyDecisionReasons[code]||'Проверить предложение')+' — '+count);
      const typeName=group.proposed_type||'Тип не предложен';
      const row=el('div',{class:'taxonomy-proposal-group'});
      row.dataset.search=[typeName,...paths].join(' ');
      const title=el('div',{class:'taxonomy-group-heading'},
        el('strong',{},typeName),el('span',{class:'muted'},group.parts.length+' дет. · Готово — '+group.ready));
      const details=el('div',{class:'taxonomy-proposal-summary'},title,
        paths.length ? el('details',{class:'taxonomy-proposed-paths',open:paths.length<=2},
          el('summary',{},'Предложенные пути · '+paths.length),
          el('ul',{},paths.map(path=>el('li',{},path)))):el('p',{class:'help'},'Рубрики пока не предложены.'),
        reasons.length?el('p',{class:'help'},reasons.join(' · ')):null);
      const actions=el('div',{class:'actions'});
      if (manage&&group.proposed_type) {
        const choose=el('button',{type:'button',onClick:()=>{if(!busy)editRule(group,row,choose);}},'Настроить назначение');
        actions.append(choose);
      }
      if(manage) for(let offset=0;offset<group.parts.length;offset+=100) {
        const chunk=group.parts.slice(offset,offset+100);
        const label=group.parts.length>100?'Проверить '+(offset+1)+'–'+(offset+chunk.length):'Проверить детали';
        actions.append(el('button',{type:'button',onClick:()=>{if(!busy)taxonomyDecision(page,chunk.map(id=>({id})));}},label));
      }
      row.append(details,actions);
      results.append(row);
    }
    results.append(el('p',{class:'muted taxonomy-groups-empty'},groups.length?'Ничего не найдено.':'Нет предложений для групповой проверки.'));
    filter(search.value);
  }
  async function reload(resultMessage='') {
    status(resultMessage+' Обновляем список предложений…');
    results.replaceChildren();
    try {
      [data,report]=await Promise.all([api('/api/taxonomy'),api(endpoint+'/groups')]);
      if(page.isConnected) render(resultMessage);
    } catch(error) {
      status((resultMessage?resultMessage+' ':'')+errorText(error),true);
      results.append(el('button',{type:'button',onClick:()=>reload(resultMessage)},'Повторить загрузку'));
    }
  }
  function editRule(group,row,button) {
    if(editor?.dataset.dirty&&!confirm('Закрыть форму с несохранёнными изменениями?')) return;
    editor?.remove();
    opener=button;
    const names=pathList(group);
    const current=taxonomyTypeMatch(data.types,group.proposed_type);
    const typeField=catalogSelect('Тип запчасти','group_type',[['','Выберите тип…'],
      ...data.types.map(type=>[type.id,type.name]),['new','Создать новый тип']],current?.id||'');
    const type=typeField.querySelector('select');
    const newName=inputField('Название нового типа','group_type_name',group.proposed_type,{maxLength:200});
    const name=newName.querySelector('input');
    const categoryField=catalogSelect('Рубрика','group_category',[['','Выберите рубрику…'],
      ...data.categories.map(category=>[category.id,category.path]),['new','Создать новый путь']]);
    const category=categoryField.querySelector('select');
    const newPath=inputField('Новый путь по уровням, каждый с новой строки','group_category_path',
      names.length===1?group.proposed_paths[0].join('\n'):'',{tag:'textarea',rows:4,maxLength:2411});
    const path=newPath.querySelector('textarea');
    const suggested=catalogSelect('Путь из предложения ИИ','group_path_suggestion',[['','Выберите для заполнения…'],
      ...names.map((name,index)=>[String(index),name])]);
    const preset=suggested.querySelector('select');
    preset.addEventListener('change',()=>{
      if(preset.value!=='') path.value=group.proposed_paths[Number(preset.value)].join('\n');
    });
    const categoryHint=el('div',{class:'help'});
    const typeHint=el('p',{class:'help'});
    const error=el('div',{class:'notice error',role:'alert',tabIndex:-1});
    const save=el('button',{type:'submit',class:'primary'},'Утвердить тип и рубрику');
    const close=el('button',{type:'button',onClick:()=>{
      editor.remove();
      editor=null;
      opener?.focus();
    }},'Отмена');
    function selectCategory() {
      const entry=data.types.find(item=>item.id===type.value);
      if(entry?.category_ids.length===1) category.value=entry.category_ids[0];
      else if(!category.value) {
        const matches=data.categories.filter(item=>names.includes(item.path));
        if(matches.length===1) category.value=matches[0].id;
      }
      update();
    }
    function update() {
      newName.hidden=name.disabled=type.value!=='new';
      name.required=!name.disabled;
      newPath.hidden=path.disabled=category.value!=='new';
      path.required=!path.disabled;
      suggested.hidden=preset.disabled=category.value!=='new'||!names.length;
      const entry=data.types.find(item=>item.id===type.value);
      const target=entry?.name||(type.value==='new'?name.value.trim():'');
      typeHint.textContent=target&&target.toLowerCase()!==group.proposed_type.trim().toLowerCase()?
        'Название «'+group.proposed_type+'» будет связано с типом «'+target+'» для будущих исследований.':'';
      typeHint.hidden=!typeHint.textContent;
      categoryHint.replaceChildren();
      if(entry?.category_ids.length) {
        const recommended=data.categories.filter(item=>entry.category_ids.includes(item.id)).map(item=>item.path);
        categoryHint.append('Рекомендовано для типа — '+recommended.join(' · '),' ',
          catalogLink('Открыть настройки типа',catalogPath('types',entry.id),{target:'_blank',rel:'noopener noreferrer'}));
      }
      save.disabled=!type.value||!category.value;
    }
    type.addEventListener('change',selectCategory);
    category.addEventListener('change',update);
    name.addEventListener('input',update);
    const form=el('form',{class:'taxonomy-group-rule tax-editor',onInput:()=>{form.dataset.dirty='true';},
      onSubmit:async event=>{
        event.preventDefault();
        if(busy||save.disabled) return;
        const categoryPath=path.value.split('\n').map(level=>level.trim()).filter(Boolean);
        if(type.value==='new'&&!name.value.trim()) {
          error.textContent='Укажите название типа.';
          name.focus();
          return;
        }
        if(category.value==='new'&&(!categoryPath.length||categoryPath.length>12||categoryPath.some(level=>level.length>200))) {
          error.textContent='Укажите до 12 уровней пути с названиями до 200 символов.';
          path.focus();
          return;
        }
        error.textContent='';
        const payload={proposed_type:group.proposed_type,type_id:type.value==='new'?null:type.value,
          category_id:category.value==='new'?null:category.value,
          ...(type.value==='new'?{type_name:name.value.trim()}:{}),
          ...(category.value==='new'?{category_path:categoryPath}:{})};
        busy=true;
        results.inert=true;
        save.setAttribute('aria-busy','true');
        status('Сохраняем решение для группы…');
        let response;
        try {
          response=await api(endpoint+'/group-rule',{method:'POST',body:payload});
        } catch(err) {
          status('Не удалось сохранить решение. Проверьте форму.',true);
          error.replaceChildren(errorText(err),err.status===409?
            el('div',{class:'actions'},el('button',{type:'button',onClick:()=>reload()},'Загрузить актуальные справочники')):null);
          results.inert=false;
          error.focus();
        } finally {
          busy=false;
          results.inert=false;
          save.removeAttribute('aria-busy');
        }
        if(response&&page.isConnected) await reload('Правило сохранено для предложенного типа «'+group.proposed_type+
          '». Деталей в группе — '+response.parts+'. Проверьте готовые назначения.');
      }},
      el('h3',{},'Назначение для группы'),
      el('p',{class:'help'},'Выбранная рубрика используется для подтверждённых предложений этого типа. Проверьте назначения после сохранения.'),
      error,el('div',{class:'fields'},typeField,newName,categoryField),typeHint,categoryHint,suggested,newPath,
      el('div',{class:'actions'},save,close));
    type.required=category.required=true;
    editor=form;
    row.append(editor);
    selectCategory();
    type.focus();
  }
  render();
  return page;
}
