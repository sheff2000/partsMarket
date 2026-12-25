'use strict';

const snapshotsEndpoint='/api/taxonomy/snapshots';
const rubricUpdatesEndpoint=snapshotsEndpoint+'/rubric/updates';
const snapshotPath=(id='')=>catalogPath('research','snapshots',id?new URLSearchParams({snapshot:id}):null);
const recommendedRubricPath=(update='')=>catalogPath('research','snapshots',
  new URLSearchParams({rubric:'1',...(update?{update}:{})}));

function snapshotSectionNav(rubric=false) {
  return el('nav',{class:'catalog-tabs','aria-label':'Снимки и собственный рубрикатор'},
    catalogLink('Снимки внешних рубрикаторов',snapshotPath(),rubric?{}:{class:'active','aria-current':'page'}),
    catalogLink('Рекомендуемый рубрикатор partsMarket',recommendedRubricPath(),rubric?{class:'active','aria-current':'page'}:{}));
}
const suggestedSnapshotSources=[
  ['EXIST.UA','https://exist.ua/'],['Avto.pro','https://avto.pro/'],
  ['AUTODOC','https://www.autodoc.co.uk/'],['RockAuto','https://www.rockauto.com/'],
  ['PartSouq','https://partsouq.com/'],['Amayama','https://www.amayama.com/'],
  ['Bosch Aftermarket','https://www.boschaftermarket.com/']
];

function snapshotDownload(name,body,type) {
  const url=URL.createObjectURL(new Blob([body],{type}));
  const link=el('a',{href:url,download:name});
  document.body.append(link);link.click();link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

function snapshotTree(nodes,onChoose) {
  const root={children:new Map()};
  for(const node of nodes) {
    let parent=root;
    node.path.forEach((name,index)=>{
      if(!parent.children.has(name)) parent.children.set(name,{name,ru:node.ru_path[index],path:node.path.slice(0,index+1),children:new Map()});
      parent=parent.children.get(name);
    });
    parent.url=node.source_url;
  }
  const host=el('div',{class:'snapshot-tree'});
  const count=el('p',{class:'help',role:'status'});
  function build(tree,query) {
    const rows=[];
    for(const node of tree.children.values()) {
      const visible=taxonomyMatches(node.path.join(' ')+' '+node.ru,query);
      const children=build(node,visible?'':query);
      if(!visible&&!children.length) continue;
      const title=el('span',{},node.name,node.ru!==node.name?el('span',{class:'muted'},' · '+node.ru):null);
      const actions=el('span',{class:'snapshot-node-actions'},
        node.url?el('a',{href:node.url,target:'_blank',rel:'noopener noreferrer'},'Источник'):null,
        onChoose?el('button',{type:'button',onClick:()=>onChoose(node.path)},'Исследовать ветвь'):null);
      rows.push(node.children.size?el('details',{open:!!query},
        el('summary',{},title),el('div',{class:'snapshot-node-actions'},actions),
        children.length?el('div',{class:'snapshot-tree-children'},children):null):
        el('div',{class:'snapshot-tree-leaf'},title,actions));
    }
    return rows;
  }
  function render(query='') {
    const rows=build(root,query);
    host.replaceChildren(...(rows.length?rows:[el('p',{class:'muted'},nodes.length?'Ничего не найдено.':'Снимок пока пуст.')]));
    count.textContent='Рубрик с источниками — '+nodes.length+' · Максимальная глубина — '+Math.max(0,...nodes.map(n=>n.path.length));
  }
  const search=taxonomySearch('Поиск по оригинальным и русским названиям',render);
  render();
  return el('div',{},search,count,host);
}

function continueSnapshotButton(id) {
  const button=el('button',{type:'button',class:'primary catalog-write',onClick:()=>catalogSubmit(button,async()=>{
    const result=await api(snapshotsEndpoint+'/'+encodeURIComponent(id)+'/continue',{method:'POST',body:{}});
    await catalogNavigate(snapshotPath(result.id),result.reused?'Открыт существующий черновик продолжения.':'Создан черновик с результатами предыдущего исследования.');
  })},'Продолжить исследование');
  return button;
}

function snapshotDeleteButton(target,id,name,compact=false) {
  const all=target==='source';
  return el('button',{type:'button',class:'danger catalog-write'+(compact?' tax-merge-link':''),
    'aria-label':(all?'Удалить источник ':'Удалить снимок ')+name,
    onClick:event=>snapshotDeleteDialog(event.currentTarget,target,id)},
  all?'Удалить источник…':'Удалить снимок…');
}

function snapshotDeleteDialog(trigger,target,id) {
  const all=target==='source',endpoint=snapshotsEndpoint+(all?'/sources/':'/')+encodeURIComponent(id);
  const title=el('h2',{id:'snapshot-delete-title'},all?'Удаление источника':'Удаление снимка');
  const info=el('p',{class:'help',role:'status'},'Проверяем объём удаления…');
  const details=el('div');
  const error=el('div',{class:'notice error',role:'alert',tabIndex:-1,hidden:true});
  const cancel=el('button',{type:'button',onClick:()=>dialog.close()},'Отмена');
  const retry=el('button',{type:'button',hidden:true,onClick:preview},'Перепроверить');
  const remove=el('button',{type:'button',class:'danger',disabled:true,onClick:commit},all?'Удалить источник и версии':'Удалить снимок');
  const confirmHistory=el('input',{type:'checkbox',onChange:()=>{
    remove.disabled=!plan?.allowed||loading||committing||!confirmHistory.checked;
  }});
  const confirmation=el('label',{class:'check snapshot-delete-confirmation'},confirmHistory,
    all?'Подтверждаю удаление источника с использованными снимками.':'Подтверждаю удаление использованного снимка.');
  let plan=null,loading=false,committing=false;
  const dialog=el('dialog',{class:'tax-merge','aria-labelledby':title.id,
    onCancel:event=>{if(committing)event.preventDefault();},
    onClose:()=>{dialog.remove();if(trigger.isConnected)trigger.focus();}},
  title,info,details,error,el('div',{class:'actions'},cancel,retry,remove));
  (trigger.closest('section')||document.body).append(dialog);
  dialog.showModal();
  cancel.focus();
  preview();

  function showError(messages) {
    error.replaceChildren(el('ul',{},messages.map(message=>el('li',{},message))));
    error.hidden=false;
    error.focus();
    retry.hidden=false;
  }
  async function preview() {
    if(loading||committing)return;
    loading=true;plan=null;retry.hidden=true;remove.disabled=true;error.hidden=true;
    confirmHistory.checked=false;confirmHistory.disabled=false;
    info.textContent='Проверяем объём удаления…';details.replaceChildren();
    try {
      const result=await api(endpoint+'/delete-preview',{method:'POST',body:{}});
      if(!dialog.open)return;
      plan=result;
      const selected=result.versions[0];
      info.textContent=result.source.name+(all?'':selected?' · '+date(selected.created_at):'');
      const history=result.history;
      details.replaceChildren(el('div',{},
        el('p',{},'Версий — '+result.versions.length+' · Путей — '+result.paths+' · Исследований — '+result.observations.sections),
        result.versions.some(version=>version.active)?
          el('p',{class:'help'},'Активная версия перестанет участвовать в новых подсказках ИИ. Другую версию можно активировать вручную.'):null,
        result.dependencies?el('p',{class:'help'},'Зависимых версий — '+result.dependencies):null,
        el('p',{class:'help'},'История использования · Классификации — '+history.classifications+
          ' · Обновления проекта — '+history.rubric_updates+' · Согласования групп — '+history.group_rules),
        el('p',{class:'help'},'История исследований, согласованные рубрики, карточки и использованный лимит запросов ИИ сохраняются.'),
        result.allowed?el('p',{},el('strong',{},'Удаление без возможности восстановления.')):null,
        result.allowed&&result.requires_history_confirmation?confirmation:null));
      if(!result.allowed)showError(result.blockers);
      else remove.disabled=result.requires_history_confirmation;
    } catch(err) {
      if(dialog.open)showError([errorText(err)]);
    } finally {loading=false;}
  }
  async function commit() {
    if(!plan?.allowed||loading||committing||(plan.requires_history_confirmation&&!confirmHistory.checked))return;
    committing=true;remove.disabled=cancel.disabled=retry.disabled=true;error.hidden=true;
    confirmHistory.disabled=true;
    remove.setAttribute('aria-busy','true');
    try {
      await api(endpoint,{method:'DELETE',body:{token:plan.token,...(plan.requires_history_confirmation?{confirm_history:true}:{})}});
      if(!dialog.open)return;
      dialog.close();
      await catalogNavigate(snapshotPath(),all?'Источник и его снимки удалены.':'Снимок удалён.');
    } catch(err) {
      if(dialog.open){plan=null;confirmHistory.checked=false;showError([errorText(err)]);}
    } finally {
      committing=false;cancel.disabled=retry.disabled=false;
      remove.removeAttribute('aria-busy');
    }
  }
}

async function snapshotSourcesPage() {
  const {sources}=await api(snapshotsEndpoint);
  const manage=has('catalog.manage');
  const rows=sources.map(source=>{
    const active=source.snapshots.find(item=>item.active);
    const draft=source.snapshots.find(item=>!item.activated_at);
    const previous=active||source.snapshots.find(item=>item.activated_at);
    const action=el('div',{class:'actions'});
    const versions=el('div',{class:'snapshot-versions'},source.snapshots.map(v=>el('div',{},
      el('div',{class:'snapshot-version-action'},
        catalogLink(date(v.created_at)+(v.active?' · Активный':v.activated_at?' · Архив':' · Черновик')+(v.continued_from?' · Продолжение':''),snapshotPath(v.id)),
        manage?snapshotDeleteButton('snapshot',v.id,source.name+' · '+date(v.created_at)+
          (v.active?' · Активный':v.activated_at?' · Архив':' · Черновик'),true):null),
      el('p',{class:'help'},'Исследований — '+v.completed,
        v.continued_from?' · Унаследовано — '+v.inherited_count:''))));
    let primary;
    if(manage) {
      const create=el('button',{type:'button',class:'catalog-write',onClick:()=>catalogSubmit(create,async()=>{
        const value=await api(snapshotsEndpoint+'/sources/'+source.id+'/versions',{method:'POST',body:{}});
        await catalogNavigate(snapshotPath(value.id),'Создан пустой снимок для исследования с нуля.');
      })},'Новый снимок с нуля');
      const toggle=el('button',{type:'button',class:'catalog-write',onClick:()=>catalogSubmit(toggle,async()=>{
        await api(snapshotsEndpoint+'/sources/'+source.id,{method:'PUT',body:{revision:source.revision,enabled:!source.enabled}});
        await renderPage('Настройка источника сохранена.');
      })},source.enabled?'Исключить из ИИ':'Использовать в ИИ');
      if(active) primary=continueSnapshotButton(active.id);
      else if(draft) primary=catalogLink('Продолжить исследование',snapshotPath(draft.id),{class:'catalog-action-link primary'});
      else if(previous) primary=continueSnapshotButton(previous.id);
      if(primary) action.append(create);
      else {
        create.classList.add('primary');
        primary=create;
      }
      action.append(toggle,snapshotDeleteButton('source',source.id,source.name));
    }
    return el('tr',{},el('td',{},el('strong',{},source.name),el('div',{class:'help snapshot-source-url'},
      el('a',{href:source.url,target:'_blank',rel:'noopener noreferrer'},source.url)),
      primary?el('div',{class:'snapshot-source-primary'},primary):null),
      el('td',{},el('span',{class:'snapshot-source-label'},'Использование'),source.enabled?'Включён':'Выключен'),
      el('td',{},el('span',{class:'snapshot-source-label'},'Активный снимок'),active?[
        catalogLink(date(active.captured_at||active.created_at),snapshotPath(active.id)),
        el('p',{class:'help'},active.node_count+' рубрик · '+active.max_depth+' ур. · '+(active.coverage_complete?'Охват отмечен полным':'Частичный охват'))
      ]:'Нет активного снимка'),
      el('td',{},el('span',{class:'snapshot-source-label'},'Версии и действия'),versions,action));
  });
  const table=el('div',{class:'table-scroll snapshot-source-table'},el('table',{},el('thead',{},el('tr',{},
    ['Источник','Использование','Активный снимок','Версии и действия'].map(label=>el('th',{scope:'col'},label)))),
    el('tbody',{},rows.length?rows:el('tr',{},el('td',{colSpan:4},'Источники ещё не добавлены.')))));
  const body=el('div',{},snapshotSectionNav(),
    el('p',{class:'help'},'Чтобы расширить сохранённое дерево, нажмите «Продолжить исследование». Откроется черновик с имеющимися результатами. «Новый снимок с нуля» открывает пустой черновик.'),
    el('p',{class:'help'},'Активные снимки включённых источников помогают ИИ подбирать и предлагать рубрики. Проект рубрик утверждается отдельно.'),table);
  if(manage) {
    const name=catalogField('Название','snapshot_source_name','',{required:true,maxLength:200});
    const url=catalogField('Публичный адрес','snapshot_source_url','',{required:true,type:'url',maxLength:2048});
    const choices=catalogSelect('Предложенные источники','snapshot_source_preset',[['','Выбрать или ввести свой…'],
      ...suggestedSnapshotSources.filter(([,url])=>!sources.some(s=>s.url===url)).map(([name,url])=>[url,name])]);
    choices.querySelector('select').onchange=event=>{
      const preset=suggestedSnapshotSources.find(([,url])=>url===event.target.value);
      if(preset) {name.querySelector('input').value=preset[0];url.querySelector('input').value=preset[1];}
    };
    const form=el('form',{class:'tax-editor',onSubmit:event=>{
      event.preventDefault();
      catalogSubmit(form,async()=>{
        const values=formValues(form);
        await api(snapshotsEndpoint+'/sources',{method:'POST',body:{name:values.snapshot_source_name,url:values.snapshot_source_url}});
        await renderPage('Источник добавлен.');
      });
    }},el('h3',{},'Добавить источник'),choices,el('div',{class:'fields'},name,url),
      el('button',{type:'submit',class:'primary catalog-write'},'Добавить источник'));
    body.append(form);
  }
  const page=section('Снимки рубрикаторов',body,catalogLink('← Настройки ИИ',catalogPath('research')));
  page.classList.add('taxonomy-snapshot-panel');
  return page;
}

async function snapshotVersionPage(id) {
  const endpoint=snapshotsEndpoint+'/'+encodeURIComponent(id);
  const {snapshot,sections,nodes}=await api(endpoint);
  const manage=has('catalog.manage'),editable=manage&&!snapshot.activated_at;
  const running=sections.filter(s=>s.state==='running').length;
  const inherited=sections.filter(item=>item.inherited).length;
  const inheritedEffective=sections.filter(item=>item.inherited&&item.effective).length;
  const newCompleted=sections.filter(item=>!item.inherited&&item.state==='completed').length;
  const scopeField=catalogField('Область исследования · уровни с новой строки','snapshot_scope','',{tag:'textarea',rows:3,maxLength:2411});
  const scopeInput=scopeField.querySelector('textarea');
  let invalidatePrompt=()=>{};
  const choose=path=>{
    scopeInput.value=path.join('\n');
    invalidatePrompt();
    scopeInput.focus();
    scopeInput.scrollIntoView({block:'nearest'});
  };
  const scope=()=>scopeInput.value.split('\n').map(s=>s.trim()).filter(Boolean);
  const actions=el('div',{class:'actions'},
    el('button',{type:'button',onClick:()=>renderPage()},'Обновить'),
    el('button',{type:'button',onClick:()=>snapshotDownload('taxonomy-'+id+'.json',JSON.stringify({snapshot,sections,nodes},null,2),'application/json')},'JSON'),
    el('button',{type:'button',onClick:()=>{
      const csvCell=value=>'"'+String(value).replace(/"/g,'""').replace(/^[=+@-]/,"'$&")+'"';
      const lines=[['Оригинальный путь','Русский путь','URL'],...nodes.map(n=>[n.path.join(' / '),n.ru_path.join(' / '),n.source_url])];
      snapshotDownload('taxonomy-'+id+'.csv','\ufeff'+lines.map(row=>row.map(csvCell).join(',')).join('\r\n'),'text/csv;charset=utf-8');
    }},'CSV'));
  if(manage&&!snapshot.active&&nodes.length&&!running) actions.append(el('button',{type:'button',class:(snapshot.activated_at?'':'primary ')+'catalog-write',onClick:event=>{
    const button=event.currentTarget;
    if(!confirm('Сделать эту версию активным снимком для ИИ? Проверьте охват и пробелы.')) return;
    catalogSubmit(button,async()=>{
      await api(endpoint+'/activate',{method:'POST',body:{revision:snapshot.revision}});
      await renderPage('Снимок активирован.');
    });
  }},'Активировать снимок'));
  if(manage&&snapshot.activated_at) actions.prepend(continueSnapshotButton(snapshot.id));
  if(manage) actions.append(snapshotDeleteButton('snapshot',snapshot.id,snapshot.source_name+' · '+date(snapshot.created_at)));
  const status=el('p',{class:'notice',role:'status'},snapshot.active?'Активный снимок':snapshot.activated_at?'Архивный снимок':'Черновой снимок',' · В работе: '+running);
  const failures=el('div',{class:'notice error',role:'status','aria-atomic':'true',hidden:true});
  function showFailures(items) {
    const latest=new Map();
    for(const item of items) if(!item.inherited) latest.set(JSON.stringify(item.scope),item);
    const failed=[...latest.values()].filter(item=>item.state==='failed');
    failures.hidden=!failed.length;
    const messages=failed.map(item=>el('p',{},el('strong',{},item.scope.join(' / ')||'Верхние уровни'),
      ' · '+(item.model||'MCP')+' — '+(item.error||'Причина не сохранена.')));
    failures.replaceChildren(...(messages.length?[el('strong',{},'Области с ошибками ('+failed.length+')'),...messages]:[]));
  }
  showFailures(sections);
  const body=el('div',{},el('p',{},el('a',{href:snapshot.source_url,target:'_blank',rel:'noopener noreferrer'},snapshot.source_url),
    ' · Создан '+date(snapshot.created_at)),status,failures,
    snapshot.continued_from?el('div',{class:'snapshot-continuation-info'},
      el('strong',{},'Продолжение исследования'),el('p',{},'Основа — ',
        catalogLink('предыдущий снимок',snapshotPath(snapshot.continued_from)),
        ' · Унаследовано блоков — '+inherited+' · Новых завершённых исследований — '+newCompleted),
      el('p',{class:'help'},'Всего рубрик в дереве — '+nodes.length+'. Унаследованных блоков в текущем результате — '+inheritedEffective+'.')):null,
    actions,
    manage&&snapshot.activated_at?el('p',{class:'help'},'Продолжение откроет черновик с сохранёнными результатами этой версии. Исследование запускается отдельно через MCP или API. После проверки черновик можно активировать.'):null);

  if(editable) {
    const config=await api('/api/research/settings');
    const modelField=el('div',{},...researchPicker(config,false,()=>{}));
    const prompt=el('textarea',{id:'snapshot-prompt','aria-label':'Задание для Codex',rows:8,readOnly:true,hidden:true});
    const copy=el('button',{type:'button',hidden:true,onClick:async()=>{
      try {await navigator.clipboard.writeText(prompt.value);notice('Промпт скопирован.','success');}
      catch {prompt.focus();prompt.select();}
    }},'Скопировать');
    invalidatePrompt=()=>{prompt.value='';prompt.hidden=copy.hidden=true;};
    scopeInput.addEventListener('input',invalidatePrompt);
    const prepare=el('button',{type:'button',class:'catalog-write',onClick:()=>catalogSubmit(prepare,async()=>{
      const requested=scope();
      const result=await api(endpoint+'/prompt',{method:'POST',body:{scope:requested}});
      if(!prompt.isConnected||JSON.stringify(requested)!==JSON.stringify(scope())) return;
      prompt.value=result.prompt;prompt.hidden=copy.hidden=false;prompt.focus();prompt.select();
    })},'Подготовить задание MCP');
    const launch=el('button',{type:'button',class:'catalog-write',onClick:()=>{
      if(!confirm('Запустить платное исследование выбранной области через API?')) return;
      catalogSubmit(launch,async()=>{
        const model=modelField.querySelector('[name=model]').value;
        await api(endpoint+'/research',{method:'POST',body:{revision:snapshot.revision,settings_revision:config.revision,scope:scope(),model}});
        await renderPage();
      });
    }},'Исследовать через API');
    body.append(el('div',{class:'tax-editor'},el('h3',{},'Исследовать рубрикатор'),scopeField,
      el('p',{class:'help'},'Пустое поле — верхние уровни. Для продолжения нажмите «Исследовать ветвь» в дереве или введите полный оригинальный путь.'),
      el('p',{class:'help'},'Частичное исследование дополняет сохранённые пути. Полная повторная проверка может заменить результаты выбранной области.'),
      el('div',{class:'actions'},prepare),prompt,copy,
      modelField,el('p',{class:'help'},'API: '+config.used+' из '+config.daily_limit+' запусков сегодня.'),
      el('div',{class:'actions'},launch)));
  }
  const history=el('div');
  const historySummary=el('summary');
  function renderHistory(items) {
    const focused=history.contains(document.activeElement)?document.activeElement:null;
    const rows=items.map(item=>el('div',{class:'snapshot-section'},
      el('div',{class:'toolbar'},el('strong',{},item.scope.join(' / ')||'Верхние уровни'),
        el('div',{class:'snapshot-section-states'},
          item.inherited?el('span',{class:'pm-state'},'Унаследовано'):null,
          el('span',{class:'pm-state '+(item.state==='running'?'running':item.state==='failed'?'failed':item.complete?'ready':'review')},
            item.state==='running'?'В работе':item.state==='failed'?'Ошибка':item.complete?'Полное покрытие':'Частичное покрытие'),
          item.state==='completed'&&typeof item.effective==='boolean'?
            el('span',{class:'pm-state'},item.effective?'В текущем дереве':'В истории'):null)),
      el('p',{class:'help'},date(item.started_at)+' · '+(item.model||'MCP')+' · '+item.count+' рубрик',
        item.inherited&&item.origin_snapshot_id?[' · ',catalogLink('Исходный снимок',snapshotPath(item.origin_snapshot_id),{'data-section-id':item.id})]:null),
      item.coverage?el('p',{},item.coverage):null,item.error?el('p',{class:'error'},item.error):null,
      editable?el('button',{type:'button','data-section-id':item.id,onClick:()=>choose(item.scope)},'Выбрать область'):null));
    historySummary.textContent='История исследования · '+items.length+(inherited?' · Унаследовано — '+inherited:'');
    history.replaceChildren(...rows);
    if(focused?.dataset.sectionId) [...history.querySelectorAll('[data-section-id]')].find(control=>
      control.tagName===focused.tagName&&control.dataset.sectionId===focused.dataset.sectionId)?.focus();
  }
  renderHistory(sections);
  body.append(el('details',{open:running>0||!failures.hidden},historySummary,history),
    el('h3',{},'Дерево рубрик'),snapshotTree(nodes,editable?choose:null));
  const page=section(snapshot.source_name,body,catalogLink('← Снимки рубрикаторов',snapshotPath()));
  page.classList.add('taxonomy-snapshot-panel');
  if(running) {
    let lastRevision=snapshot.revision;
    const pending=new Set(sections.filter(item=>item.state==='running').map(item=>item.id));
    const poll=async()=>{
      if(!page.isConnected) return;
      try {
        const fresh=await api(endpoint);
        if(!page.isConnected) return;
        const remaining=fresh.sections.filter(item=>item.state==='running').length;
        if(fresh.snapshot.revision!==lastRevision || !remaining) {
          lastRevision=fresh.snapshot.revision;
          showFailures(fresh.sections);
          renderHistory(fresh.sections);
          const failed=fresh.sections.some(item=>pending.has(item.id)&&item.state==='failed');
          status.textContent=(remaining?'В работе: '+remaining+'. ':failed?'Исследование завершилось с ошибкой. ':'Исследование завершено. ')+
            'Нажмите «Обновить», чтобы загрузить дерево и продолжить работу.';
        }
        if(remaining) setTimeout(poll,4000);
      } catch { if(page.isConnected) status.textContent='Не удалось проверить состояние. Нажмите «Обновить». '; }
    };
    setTimeout(poll,4000);
  }
  return page;
}

async function taxonomySnapshotsPage(params) {
  if(params.get('rubric')==='1') return params.get('update')?rubricUpdatePage(params.get('update')):recommendedRubricPage();
  const id=params.get('snapshot');
  return id?await snapshotVersionPage(id):await snapshotSourcesPage();
}

function rubricUpdateScope(update) {
  return update.scope.join(' / ')||'Весь рубрикатор';
}

function rubricUpdateBadge(update) {
  const states={draft:['review','Черновик'],running:['running','Исследование'],
    completed:['ready','Подготовлено'],failed:['failed','Ошибка']};
  let [kind,label]=states[update.state]||states.draft;
  if(update.state==='completed') {
    if(!update.change_count) label='Без изменений';
    else if(update.accepted_count===update.change_count) label='Согласовано';
    else if(update.accepted_count) {kind='review';label='Частично согласовано';}
  }
  return el('span',{class:'pm-state '+kind},label);
}

function rubricUpdateHistory(updates) {
  if(!updates.length) return el('p',{class:'help'},'Обновления проекта ещё не готовились.');
  const pending=updates.filter(update=>update.state==='draft'||update.state==='running'||
    update.state==='completed'&&update.change_count>update.accepted_count).length;
  return el('details',{class:'rubric-update-history',open:pending>0},
    el('summary',{},'История обновлений · '+updates.length+(pending?' · Требуют внимания — '+pending:'')),
    el('ul',{},updates.map(update=>el('li',{},
      el('div',{},catalogLink(rubricUpdateScope(update),recommendedRubricPath(update.id)),
        el('p',{class:'help'},date(update.created_at),update.method?' · '+(update.model||'MCP'):null),
        update.error?el('p',{class:'error'},update.error):null),
      el('div',{class:'rubric-update-history-state'},rubricUpdateBadge(update),
        update.state==='completed'?el('p',{class:'help'},'Принято — '+update.accepted_count+' из '+update.change_count):null)))));
}

function rubricLinkDialog(page,node,projectPath,data,onSaved,returnFocus) {
  const catalog=data.catalog||[],byId=new Map(catalog.map(category=>[category.id,category]));
  const linked=new Map(data.nodes.filter(item=>item.category_id&&item.code!==node.code).map(item=>[item.category_id,item.ru]));
  const title=el('h2',{id:'rubric-link-title'},node.category_id?'Изменить связь с каталогом':'Связать с существующей категорией');
  const searchField=catalogField('Поиск действующей категории','rubric_link_search','',
    {type:'search',placeholder:'Название или полный путь'});
  const search=searchField.querySelector('input');
  const select=el('select',{id:'rubric-link-category',required:true});
  const categoryField=el('div',{class:'field'},el('label',{htmlFor:select.id},'Действующая категория'),select);
  const found=el('p',{class:'help',role:'status'}),result=el('p',{class:'rubric-link-target',role:'status'});
  const error=el('div',{class:'notice error',role:'alert',tabIndex:-1});
  const save=el('button',{type:'submit',class:'primary'},node.category_id?'Изменить связь':'Связать');
  const cancel=el('button',{type:'button',onClick:()=>dialog.close()},'Отмена');
  const current=byId.get(node.category_id);
  const label=category=>category.names?.join(' / ')||category.path;
  let selected=node.category_id||'',busy=false;
  function showChoice() {
    selected=select.value;
    const target=byId.get(selected);
    save.disabled=busy||!target||selected===node.category_id||linked.has(selected);
    result.textContent=target?'Будет связано с — '+label(target):'';
  }
  function filter() {
    const matches=catalog.filter(category=>taxonomyMatches(label(category),search.value));
    const visible=matches.some(category=>category.id===selected)||!byId.has(selected)?matches:[byId.get(selected),...matches];
    select.replaceChildren(el('option',{value:''},'Выберите категорию'),...visible.map(category=>el('option',
      {value:category.id,disabled:linked.has(category.id)},label(category)+(linked.has(category.id)?' · Уже связана с «'+linked.get(category.id)+'»':''))));
    select.value=selected;
    found.textContent='Найдено — '+matches.length+' из '+catalog.length;
    showChoice();
  }
  search.addEventListener('input',filter);select.addEventListener('change',showChoice);
  const form=el('form',{onSubmit:async event=>{
    event.preventDefault();
    const target=byId.get(select.value);
    if(save.disabled||busy||!target)return;
    busy=save.disabled=cancel.disabled=true;select.disabled=search.disabled=true;error.textContent='';
    save.setAttribute('aria-busy','true');
    try {
      await api(snapshotsEndpoint+'/rubric/'+encodeURIComponent(node.code)+'/link',{method:'POST',body:{
        revision:node.revision,category_id:target.id,category_revision:target.revision}});
      if(!page.isConnected)return;
      try {await onSaved();} catch(err) {notice('Связь сохранена. Обновите страницу. '+errorText(err),'error');}
      dialog.close();
    } catch(err) {error.textContent=errorText(err);error.focus();}
    finally {busy=cancel.disabled=select.disabled=search.disabled=false;save.removeAttribute('aria-busy');showChoice();}
  }},el('p',{},el('strong',{},'В проекте — '),projectPath.join(' / ')),
    node.category_id?el('p',{class:'help'},'Текущая связь — '+(current?label(current):node.category_path||'Не найдена')):null,
    el('p',{class:'help'},'Меняется соответствие в проекте рубрикатора. Действующие категории, привязки карточек и дочерние связи сохраняются.'),
    error,searchField,categoryField,found,result,el('div',{class:'actions'},save,cancel));
  const dialog=el('dialog',{class:'tax-merge rubric-link-dialog','aria-labelledby':title.id,
    onCancel:event=>{if(busy)event.preventDefault();},onClose:()=>{dialog.remove();returnFocus()?.focus();}},title,form);
  filter();page.append(dialog);dialog.showModal();search.focus();
}

async function recommendedRubricPage() {
  const endpoint=snapshotsEndpoint+'/rubric',manage=has('catalog.manage');
  let data=await api(endpoint),nodes=data.nodes;
  const updates=el('div',{class:'rubric-update-history-host'});
  async function loadUpdates() {
    try {
      const result=await api(rubricUpdatesEndpoint);
      updates.replaceChildren(rubricUpdateHistory(result.updates));
    } catch(err) {
      updates.replaceChildren(el('p',{class:'error',role:'status'},errorText(err)),
        el('button',{type:'button',onClick:loadUpdates},'Повторить загрузку истории'));
    }
  }
  await loadUpdates();
  const selected=new Set(),expanded=new Set(),searchCollapsed=new Set();
  let byCode,children,paths,matches,visible,controls;
  const tree=el('div',{class:'rubric-tree'});
  const message=el('div',{class:'notice',role:'status',tabIndex:-1});
  const summary=el('p',{class:'rubric-summary',role:'status'});
  const found=el('p',{class:'help',role:'status'});
  const selectedStatus=el('strong',{role:'status'});
  const searchField=catalogField('Поиск по названиям RU / UA','rubric_search','',{type:'search',placeholder:'Название или полный путь'});
  const search=searchField.querySelector('input');
  const previewButton=el('button',{type:'button',class:'primary catalog-write',onClick:preview},'Проверить выбранные');
  const selectAll=el('button',{type:'button',onClick:()=>{
    for(const code of matches) if(!byCode.get(code).category_id) selected.add(code);
    updateSelection();
    if(selectAll.disabled) previewButton.focus();
  }},'Выбрать найденные');
  const clear=el('button',{type:'button',onClick:()=>{selected.clear();updateSelection();(selectAll.disabled?search:selectAll).focus();}},'Снять выбор');
  const expandAll=el('button',{type:'button',onClick:()=>{
    for(const node of nodes) if(children.has(node.code)) expanded.add(node.code);
    searchCollapsed.clear();
    render();
  }},'Развернуть все');
  const collapseAll=el('button',{type:'button',onClick:()=>{
    expanded.clear();
    for(const node of nodes) if(children.has(node.code)) searchCollapsed.add(node.code);
    render();
  }},'Свернуть все');
  const scopeField=catalogSelect('Область исследования','rubric_update_scope',[['','Весь рубрикатор']]);
  const scopeInput=scopeField.querySelector('select');
  const prepareUpdate=el('button',{type:'button',class:'primary catalog-write',onClick:()=>catalogSubmit(prepareUpdate,async()=>{
    const scope=scopeInput.value?paths.get(scopeInput.value)?.ru:[];
    if(!scope) return;
    const result=await api(rubricUpdatesEndpoint,{method:'POST',body:{scope}});
    if(page.isConnected) await catalogNavigate(recommendedRubricPath(result.id));
  })},'Подготовить обновление рубрикатора');
  const updatesSection=el('div',{class:'rubric-update-start'},el('h3',{},'Обновления проекта'),
    manage?el('div',{class:'rubric-update-start-controls'},scopeField,prepareUpdate):null,
    manage?el('p',{class:'help'},'Сравните проект с сохранёнными внешними снимками и действующим справочником. Предложения можно будет согласовать по отдельности.'):null,
    updates);
  const body=el('div',{class:'rubric-workspace'},snapshotSectionNav(true),
    data.basis?el('p',{class:'help'},'Исходный проект от '+new Date(data.basis.date).toLocaleDateString('ru-RU',{timeZone:'UTC'})+
      ' · Источников — '+data.basis.source_count+' · Наблюдавшихся путей — '+data.basis.observed_paths):null,
    message,summary,updatesSection,el('p',{class:'help'},'Утверждение заполняет справочник категорий. Назначение рубрик карточкам выполняется отдельно.'),searchField,
    el('div',{class:'actions rubric-view-actions'},expandAll,collapseAll),
    found,
    manage?el('div',{class:'rubric-selection'},selectedStatus,
      el('div',{class:'actions'},selectAll,clear,previewButton),
      el('p',{class:'help'},'Отметьте отдельные рубрики или целую ветвь. Недостающие родители будут включены в расчёт.')):null,
    tree);
  const page=section('Рекомендуемый рубрикатор partsMarket',body,catalogLink('← Настройки ИИ',catalogPath('research')));
  page.classList.add('taxonomy-snapshot-panel','rubric-panel');

  function status(text,kind='') {
    message.className='notice'+(kind?' '+kind:'');
    message.textContent=text;
    if(kind) message.focus();
  }
  function rebuild() {
    byCode=new Map(nodes.map(node=>[node.code,node]));
    children=new Map();
    paths=new Map();
    for(const node of nodes) {
      if(!children.has(node.parent_code)) children.set(node.parent_code,[]);
      children.get(node.parent_code).push(node);
    }
    for(const group of children.values()) group.sort((a,b)=>a.sort_order-b.sort_order||a.ru.localeCompare(b.ru,'ru'));
    function visit(node,parentPath={ru:[],uk:[]}) {
      const path={ru:[...parentPath.ru,node.ru],uk:[...parentPath.uk,node.uk]};
      paths.set(node.code,path);
      for(const child of children.get(node.code)||[]) visit(child,path);
    }
    for(const node of children.get(null)||[]) visit(node);
    const previous=scopeInput.value;
    scopeInput.replaceChildren(el('option',{value:''},'Весь рубрикатор'),
      ...[...paths].map(([code,path])=>el('option',{value:code},path.ru.join(' / '))));
    if(paths.has(previous)) scopeInput.value=previous;
  }
  function branchPending(node) {
    return [...(node.category_id?[]:[node.code]),...(children.get(node.code)||[]).flatMap(branchPending)];
  }
  function updateSelection() {
    for(const [code,control] of controls) {
      if(control.checkbox) control.checkbox.checked=selected.has(code);
      if(control.branch) {
        const all=control.pending.every(item=>selected.has(item));
        const count=control.pending.filter(item=>!selected.has(item)).length;
        control.branch.textContent=all?'Снять выбор ветви':'Выбрать ветвь · '+count;
        control.branch.setAttribute('aria-label',all?'Снять выбор ветви «'+byCode.get(code).ru+'»':
          'Выбрать ветвь «'+byCode.get(code).ru+'» · '+count);
      }
    }
    const countText='Выбрано — '+selected.size;
    if(selectedStatus.textContent!==countText) selectedStatus.textContent=countText;
    previewButton.disabled=clear.disabled=!selected.size;
    const available=[...matches].filter(code=>!byCode.get(code).category_id&&!selected.has(code)).length;
    selectAll.disabled=!available;
    selectAll.textContent=search.value.trim()?'Выбрать найденные · '+available:'Выбрать все · '+available;
  }
  function render() {
    controls=new Map();
    matches=new Set();
    visible=new Set();
    const query=search.value.trim();
    for(const node of nodes) {
      const path=paths.get(node.code);
      if(!taxonomyMatches([...path.ru,...path.uk].join(' '),query)) continue;
      matches.add(node.code);
      for(let current=node;current;current=byCode.get(current.parent_code)) visible.add(current.code);
    }
    function item(node) {
      const branch=(children.get(node.code)||[]).filter(child=>visible.has(child.code));
      const pending=branchPending(node);
      const checkbox=manage&&!node.category_id?el('input',{type:'checkbox',checked:selected.has(node.code),
        onChange:event=>{
          if(event.target.checked) selected.add(node.code);
          else selected.delete(node.code);
          updateSelection();
        }}):null;
      const label=el(checkbox?'label':'div',{class:'rubric-node-label'},checkbox,
        el('span',{class:'rubric-node-names'},el('strong',{lang:'ru'},node.ru),el('small',{lang:'uk'},node.uk),
          node.category_path&&node.category_path!==paths.get(node.code).ru.join(' / ')?
            el('small',{class:'muted'},'В каталоге — '+node.category_path):null));
      const action=manage&&!node.category_id?el('button',{type:'button','aria-label':'Изменить названия «'+node.ru+'»',
        onClick:()=>edit(node)},'Изменить'):null;
      const link=manage?el('button',{type:'button','aria-label':(node.category_id?'Изменить связь «':'Связать с существующей «')+node.ru+'»',
        onClick:()=>rubricLinkDialog(page,node,paths.get(node.code).ru,data,async()=>{
          await refresh();status('Связь рубрики сохранена.','success');
        },()=>controls.get(node.code)?.link||search)},node.category_id?'Изменить связь':'Связать с существующей'):null;
      const branchAction=manage&&children.has(node.code)&&pending.length?el('button',{type:'button',
        title:'Изменить выбор всей ветви, включая скрытые подрубрики.',onClick:()=>{
          const all=pending.every(code=>selected.has(code));
          for(const code of pending) {
            if(all) selected.delete(code);
            else selected.add(code);
          }
          updateSelection();
        }}):null;
      const container=branch.length?el('ul',{class:'rubric-tree-children'},branch.map(item)):null;
      const opened=query?!searchCollapsed.has(node.code):expanded.has(node.code);
      const disclose=container?el('button',{type:'button',class:'rubric-disclose','aria-expanded':String(opened),
        'aria-label':(opened?'Свернуть':'Развернуть')+' ветвь «'+node.ru+'»',onClick:()=>{
          const open=container.hidden;
          container.hidden=!open;
          if(query) {
            if(open) searchCollapsed.delete(node.code);
            else searchCollapsed.add(node.code);
          } else if(open) expanded.add(node.code);
          else expanded.delete(node.code);
          disclose.setAttribute('aria-expanded',String(open));
          disclose.setAttribute('aria-label',(open?'Свернуть':'Развернуть')+' ветвь «'+node.ru+'»');
          disclose.textContent=open?'▾':'▸';
        }},opened?'▾':'▸'):el('span',{'aria-hidden':'true'});
      if(container) container.hidden=!opened;
      controls.set(node.code,{checkbox,branch:branchAction,pending,edit:action,link});
      return el('li',{},el('div',{class:'rubric-row'},disclose,label,
        el('div',{class:'rubric-node-actions'},
          el('span',{class:'pm-state '+(node.category_id?'ready':'review')},node.category_id?'Утверждена':'На согласовании'),
          branchAction,action,link)),container);
    }
    const roots=(children.get(null)||[]).filter(node=>visible.has(node.code)).map(item);
    tree.replaceChildren(roots.length?el('ul',{},roots):el('p',{class:'muted'},nodes.length?'Ничего не найдено.':'Рекомендуемый рубрикатор пока пуст.'));
    found.textContent=query?'Найдено — '+matches.size+' рубрик.':'Раскройте ветвь для просмотра подрубрик.';
    summary.textContent='Рубрик — '+data.summary.total+' · Утверждено — '+data.summary.approved+
      ' · На согласовании — '+(data.summary.total-data.summary.approved);
    expandAll.disabled=collapseAll.disabled=!roots.length;
    updateSelection();
  }
  async function refresh() {
    data=await api(endpoint);
    nodes=data.nodes;
    rebuild();
    for(const code of selected) if(!byCode.has(code)||byCode.get(code).category_id) selected.delete(code);
    render();
  }

  function edit(node) {
    let busy=false;
    const title=el('h2',{id:'rubric-edit-title'},'Редактирование названий');
    const ru=catalogField('Название RU','rubric_name_ru',node.ru,{required:true,maxLength:200,lang:'ru'});
    const uk=catalogField('Название UA','rubric_name_uk',node.uk,{required:true,maxLength:200,lang:'uk'});
    const error=el('div',{class:'notice error',role:'alert',tabIndex:-1});
    const save=el('button',{type:'submit',class:'primary'},'Сохранить');
    const cancel=el('button',{type:'button',onClick:()=>dialog.close()},'Отмена');
    const form=el('form',{onSubmit:async event=>{
      event.preventDefault();
      if(busy) return;
      const values=formValues(form);
      const names={ru:values.rubric_name_ru.trim(),uk:values.rubric_name_uk.trim()};
      if(!names.ru||!names.uk) {
        error.textContent='Укажите оба названия.';
        (!names.ru?ru:uk).querySelector('input').focus();
        return;
      }
      busy=save.disabled=cancel.disabled=true;
      save.setAttribute('aria-busy','true');
      error.textContent='';
      try {
        const result=await api(endpoint+'/'+encodeURIComponent(node.code),{method:'PUT',body:{revision:node.revision,...names}});
        if(!page.isConnected) return;
        nodes=nodes.map(item=>item.code===node.code?{...item,...result.node}:item);
        rebuild();
        render();
        status('Названия рубрики обновлены.');
        dialog.close();
      } catch(err) {
        error.textContent=errorText(err);
        error.focus();
      } finally {
        busy=save.disabled=cancel.disabled=false;
        save.removeAttribute('aria-busy');
      }
    }},el('p',{class:'help'},paths.get(node.code).ru.join(' / ')),error,ru,uk,
      el('div',{class:'actions'},save,cancel));
    const dialog=el('dialog',{class:'tax-merge rubric-edit','aria-labelledby':title.id,onCancel:event=>{if(busy)event.preventDefault();},
      onClose:()=>{dialog.remove();(controls.get(node.code)?.edit||search).focus();}},title,form);
    page.append(dialog);
    dialog.showModal();
    ru.querySelector('input').focus();
  }

  function preview() {
    if(!selected.size) return;
    const codes=[...selected];
    let plan,busy=false;
    const title=el('h2',{id:'rubric-preview-title'},'Проверка выбранных рубрик');
    const info=el('div',{class:'notice',role:'status',tabIndex:-1});
    const report=el('div',{class:'spec-report rubric-plan'});
    const alert=el('div',{class:'notice error',role:'alert',tabIndex:-1});
    const approve=el('button',{type:'button',class:'primary',disabled:true,onClick:commit},'Утвердить рубрики');
    const retry=el('button',{type:'button',hidden:true,onClick:calculate},'Пересчитать');
    const cancel=el('button',{type:'button',onClick:()=>dialog.close()},'Закрыть');
    const confirm=el('div',{class:'spec-confirm'},alert,el('div',{class:'actions'},approve,retry,cancel));
    const dialog=el('dialog',{class:'spec-decision rubric-decision','aria-labelledby':title.id,
      onCancel:event=>{if(busy)event.preventDefault();},onClose:()=>{dialog.remove();if(previewButton.disabled)search.focus();else previewButton.focus();}},
      title,info,report,confirm);
    async function calculate() {
      plan=null;
      approve.disabled=true;
      retry.hidden=true;
      alert.textContent='';
      info.textContent='Проверяем выбранные рубрики и необходимые родительские категории…';
      report.replaceChildren();
      try {
        const result=await api(endpoint+'/preview',{method:'POST',body:{codes}});
        if(!dialog.open) return;
        plan=result;
        const totals=plan.summary;
        info.textContent='Выбрано — '+totals.selected+' · Родители — '+totals.ancestors+
          ' · Создать — '+totals.create+' · Использовать существующие — '+totals.existing+
          ' · Уже утверждены — '+totals.approved;
        const labels={create:'Создать',existing:'Использовать существующую',approved:'Уже утверждена'};
        report.replaceChildren(el('ul',{class:'rubric-plan-list'},plan.items.map(item=>el('li',{},
          el('div',{},el('strong',{lang:'ru'},item.path.join(' / ')),el('small',{lang:'uk'},item.uk)),
          el('div',{},el('span',{class:'pm-state '+(item.status==='create'?'review':'ready')},labels[item.status]||item.status),
            item.implicit?el('small',{},'Добавлен родитель'):null)))));
        if(plan.conflicts.length) {
          alert.replaceChildren(el('strong',{},'Требуется сверка'),el('ul',{},plan.conflicts.map(conflict=>el('li',{},conflict))));
          alert.focus();
        } else {
          const count=totals.create+totals.existing;
          approve.disabled=!count;
          approve.textContent='Утвердить рубрики · '+count;
          if(count) approve.focus();
        }
      } catch(err) {
        if(!dialog.open) return;
        alert.textContent=errorText(err);
        retry.hidden=false;
        alert.focus();
      }
    }
    async function commit() {
      if(busy||!plan||approve.disabled) return;
      busy=true;
      approve.disabled=cancel.disabled=true;
      approve.setAttribute('aria-busy','true');
      info.textContent='Проверяем актуальность расчёта и утверждаем рубрики…';
      alert.textContent='';
      try {
        const result=await api(endpoint+'/approve',{method:'POST',body:{codes,token:plan.token}});
        if(!page.isConnected) return;
        selected.clear();
        updateSelection();
        const text='Создано — '+result.created+' · Существующих согласовано — '+result.existing+' · Уже утверждены — '+result.approved;
        dialog.close();
        try {
          await refresh();
          status(text,'success');
        } catch(err) {
          status(text+' · '+errorText(err),'error');
          message.append(' ',el('button',{type:'button',onClick:()=>renderPage()},'Обновить'));
        }
      } catch(err) {
        if(!dialog.open) return;
        alert.textContent=errorText(err);
        retry.hidden=false;
        alert.focus();
      } finally {
        busy=cancel.disabled=false;
        approve.removeAttribute('aria-busy');
      }
    }
    page.append(dialog);
    dialog.showModal();
    calculate();
  }
  search.addEventListener('input',()=>{searchCollapsed.clear();render();});
  rebuild();
  render();
  return page;
}

const rubricChangeLabels={add:'Добавить',rename:'Переименовать',move:'Перенести'};

function rubricUpdateBasis(basis) {
  const coverage=[];
  if(basis.project_partial) coverage.push('Проект включён частично');
  if(basis.catalog_partial) coverage.push('Справочник включён частично');
  if(basis.reference_partial) coverage.push('Использована выборка внешних путей');
  return el('div',{class:'rubric-update-basis'},el('strong',{},'Данные для исследования'),
    el('p',{},'Рубрик проекта — '+basis.project_count+' · Действующих категорий — '+basis.catalog_count),
    el('p',{},'Источников — '+basis.source_count+' · Внешних путей — '+basis.reference_count+' из '+basis.reference_total),
    coverage.length?el('p',{class:'help'},coverage.join(' · ')):null);
}

function rubricChangePaths(change) {
  return el('div',{class:'rubric-change-paths'},
    change.from_path?.length?el('p',{class:'rubric-change-from'},el('span',{class:'muted'},'Было'),
      ' ',change.from_path.join(' / ')):null,
    el('p',{},el('strong',{lang:'ru'},change.path.join(' / '))),
    el('p',{class:'help',lang:'uk'},change.uk_path.join(' / ')));
}

function rubricChangeSources(sources=[]) {
  if(!sources.length) return el('p',{class:'help'},'Связанные внешние пути не указаны.');
  return el('details',{class:'rubric-change-sources'},el('summary',{},'Источники · '+sources.length),
    el('ul',{},sources.map(source=>el('li',{},
      el('strong',{},source.source_name),
      el('span',{class:'help'},' · '+source.snapshot_date+(source.complete?'':' · Частичный снимок')),
      source.source_url&&/^https?:\/\//i.test(source.source_url)?
        el('p',{},el('a',{href:source.source_url,target:'_blank',rel:'noopener noreferrer'},source.path.join(' / '))):
        el('p',{},source.path.join(' / ')),
      source.path.join(' / ')!==source.ru_path.join(' / ')?el('p',{class:'help'},source.ru_path.join(' / ')):null))));
}

async function rubricUpdatePage(id) {
  const endpoint=rubricUpdatesEndpoint+'/'+encodeURIComponent(id),manage=has('catalog.manage');
  let data=await api(endpoint),update=data.update,busy=false;
  const selected=new Set(),expanded=new Set(),searchCollapsed=new Set();
  let query='',showWholeTree=false;
  const pathKey=path=>JSON.stringify(path.map(value=>value.trim().toLowerCase()));
  const status=el('div',{class:'notice',role:'status',tabIndex:-1});
  const metadata=el('div');
  const stage=el('div');
  const refreshButton=el('button',{type:'button',onClick:()=>refresh(true)},'Обновить');
  const body=el('div',{class:'rubric-workspace rubric-update-workspace'},snapshotSectionNav(true),
    metadata,el('div',{class:'actions'},refreshButton),status,stage);
  const page=section('Обновление рекомендованного рубрикатора',body,
    catalogLink('← Рекомендуемый рубрикатор',recommendedRubricPath()));
  page.classList.add('taxonomy-snapshot-panel','rubric-panel');

  function showStatus(text,kind='') {
    status.className='notice'+(kind?' '+kind:'');
    status.textContent=text;
  }

  function render() {
    metadata.replaceChildren(el('div',{class:'toolbar rubric-update-heading'},
      el('strong',{},rubricUpdateScope(update)),rubricUpdateBadge(update)),
      el('p',{class:'help'},'Создано '+date(update.created_at),update.method?' · '+(update.model||'MCP'):null,
        update.finished_at?' · Завершено '+date(update.finished_at):null),rubricUpdateBasis(update.basis));
    if(update.state==='running') {
      showStatus('Исследование выполняется. Статус обновляется автоматически.');
      stage.replaceChildren();
    } else if(update.state==='draft') {
      showStatus('');
      stage.replaceChildren(manage?draftControls():el('p',{class:'help'},'Обновление ожидает запуска исследования.'));
    } else if(update.state==='failed') {
      showStatus(update.error||'Исследование завершилось с ошибкой.','error');
      const retry=el('button',{type:'button',class:'catalog-write',onClick:()=>catalogSubmit(retry,async()=>{
        const result=await api(rubricUpdatesEndpoint,{method:'POST',body:{scope:update.scope}});
        if(page.isConnected) await catalogNavigate(recommendedRubricPath(result.id));
      })},'Подготовить новое обновление');
      stage.replaceChildren(...(manage?[retry]:[]));
    } else {
      showStatus('');
      renderChanges();
    }
  }

  function draftControls() {
    const prompt=el('textarea',{class:'rubric-update-prompt','aria-label':'Задание для Codex MCP',rows:8,readOnly:true,hidden:true});
    const copy=el('button',{type:'button',hidden:true,onClick:async()=>{
      try {await navigator.clipboard.writeText(prompt.value);showStatus('Задание скопировано.','success');}
      catch {prompt.focus();prompt.select();}
    }},'Скопировать');
    const prepare=el('button',{type:'button',class:'catalog-write',onClick:()=>catalogSubmit(prepare,async()=>{
      busy=true;
      try {
        const result=await api(endpoint+'/prompt',{method:'POST',body:{revision:update.revision}});
        if(prompt.isConnected) {
          prompt.value=result.prompt;
          prompt.hidden=copy.hidden=false;
          prompt.focus();prompt.select();
        }
      } finally {busy=false;}
    })},'Подготовить задание MCP');
    const launch=el('button',{type:'button',class:'primary catalog-write',onClick:()=>catalogSubmit(launch,async()=>{
      busy=true;
      try {
        const choice=await researchOrder({title:'Исследовать обновление рубрикатора',detail:rubricUpdateScope(update),
          approval:'Провайдер получит названия путей проекта, действующих категорий и сохранённых внешних снимков. Исследование не изменит категории.'});
        if(!choice||!page.isConnected) return;
        await api(endpoint+'/research',{method:'POST',body:{revision:update.revision,...choice}});
      } finally {busy=false;}
      await refresh(true);
    })},'Исследовать через API');
    return el('div',{class:'rubric-update-step'},el('h3',{},'Исследовать обновление'),
      el('p',{class:'help'},'Выберите MCP для работы через Codex или API для одного платного запроса к модели.'),
      el('div',{class:'actions'},prepare,launch),prompt,copy);
  }

  function renderChanges() {
    const available=data.changes.filter(change=>!change.accepted);
    const pending=new Set(available.map(change=>change.id));
    for(const id of selected) if(!pending.has(id)) selected.delete(id);
    const count=el('strong',{role:'status'});
    const tree=el('div',{class:'rubric-tree rubric-update-tree'}),found=el('p',{class:'help',role:'status'});
    const checks=new Map(),branchChecks=[];
    const searchField=catalogField('Поиск по названиям RU / UA','rubric_update_search',query,
      {type:'search',placeholder:'Название или полный путь'});
    const search=searchField.querySelector('input');
    const whole=el('input',{type:'checkbox',checked:showWholeTree,onChange:event=>{
      showWholeTree=event.target.checked;renderTree();
    }});
    let foundIds=new Set();
    const nodes=new Map(),roots=[];
    function insertPath(path,ukPath=[]) {
      let parent=null;
      for(let index=0;index<path.length;index++) {
        const key=pathKey(path.slice(0,index+1));
        let node=nodes.get(key);
        if(!node) {
          node={key,parent,name:path[index],uk:ukPath[index],path:path.slice(0,index+1),ukPath:ukPath.slice(0,index+1),changes:[],children:[]};
          nodes.set(key,node);
          (parent?parent.children:roots).push(node);
        } else if(!node.uk&&ukPath[index]) {
          node.uk=ukPath[index];node.ukPath=ukPath.slice(0,index+1);
        }
        parent=node;
      }
      return parent;
    }
    for(const entry of data.parents?.project||[]) insertPath(entry.path,entry.uk_path).project=entry;
    for(const entry of data.parents?.catalog||[]) insertPath(entry.path,entry.uk_path).catalog=entry;
    for(const change of data.changes) insertPath(change.path,change.uk_path).changes.push(change);
    function prepareNode(node) {
      node.children.forEach(prepareNode);
      node.children.sort((a,b)=>a.name.localeCompare(b.name,'ru'));
      node.allIds=[...node.changes.map(change=>change.id),...node.children.flatMap(child=>child.allIds)];
      node.pending=node.allIds.filter(id=>pending.has(id));
    }
    roots.forEach(prepareNode);
    roots.sort((a,b)=>a.name.localeCompare(b.name,'ru'));
    const expandAll=el('button',{type:'button',onClick:()=>{
      for(const node of nodes.values()) if(node.children.length) expanded.add(node.key);
      searchCollapsed.clear();renderTree();
    }},'Развернуть все');
    const collapseAll=el('button',{type:'button',onClick:()=>{
      expanded.clear();for(const node of nodes.values()) if(node.children.length) searchCollapsed.add(node.key);
      renderTree();
    }},'Свернуть все');
    const previewButton=el('button',{type:'button',class:'primary catalog-write',disabled:true,onClick:preview},'Проверить выбранные изменения');
    const selectAll=el('button',{type:'button',onClick:()=>{
      for(const id of foundIds) selected.add(id);
      sync();
      if(selectAll.disabled) previewButton.focus();
    }},'Выбрать все');
    const clear=el('button',{type:'button',onClick:()=>{selected.clear();sync();(selectAll.disabled?search:selectAll).focus();}},'Снять выбор');
    function sync() {
      for(const [id,check] of checks) check.checked=selected.has(id);
      for(const {node,button} of branchChecks) {
        const remaining=node.pending.filter(id=>!selected.has(id)).length;
        button.textContent=remaining?'Выбрать ветвь · '+remaining:'Снять выбор ветви';
        button.setAttribute('aria-label',(remaining?'Выбрать ветвь «':'Снять выбор ветви «')+node.name+'»'+(remaining?' · '+remaining:''));
      }
      count.textContent='Выбрано — '+selected.size+' из '+available.length;
      previewButton.disabled=clear.disabled=!selected.size;
      const foundCount=[...foundIds].filter(id=>!selected.has(id)).length;
      selectAll.disabled=!foundCount;
      selectAll.textContent=(query.trim()?'Выбрать найденные':'Выбрать все')+' · '+foundCount;
    }

    function catalogContext(node) {
      const actual=node.catalog?.catalog_path||node.project?.catalog_path;
      return actual&&pathKey(actual)!==pathKey(node.path)?el('small',{},'В каталоге — '+actual.join(' / ')):null;
    }
    function changeLabel(change,node) {
      const check=manage&&!change.accepted?el('input',{type:'checkbox',checked:selected.has(change.id),
        'aria-label':'Выбрать изменение «'+change.path.join(' / ')+'»',onChange:event=>{
          if(event.target.checked) selected.add(change.id);else selected.delete(change.id);
          sync();
        }}):null;
      if(check) checks.set(change.id,check);
      return el(check?'label':'div',{class:'rubric-node-label'},check,
        el('span',{class:'rubric-node-names'},el('strong',{lang:'ru'},change.path.at(-1)),
          el('small',{lang:'uk'},change.uk_path.at(-1)),catalogContext(node)));
    }
    function changeActions(change) {
      return [el('span',{class:'pm-state '+(change.accepted?'ready':'review')},rubricChangeLabels[change.kind]),
        change.edited?el('span',{class:'pm-state review'},'Изменено'):null,
        change.accepted?el('span',{class:'pm-state ready'},'Принято'):null,
        manage&&!change.accepted?el('button',{type:'button','data-rubric-edit':change.id,
          'aria-label':'Изменить предложение «'+change.path.join(' / ')+'»',onClick:()=>editProposal(change)},'Изменить'):null];
    }
    function changeDetails(change) {
      return el('details',{class:'rubric-proposal-details'},el('summary',{},
        'Обоснование'+(change.sources?.length?' · Источников — '+change.sources.length:'')),
        rubricChangePaths(change),change.edited&&change.original?el('p',{class:'help'},'Исходное предложение ИИ — '+change.original.path.join(' / ')):null,
        el('p',{class:'rubric-change-reason'},change.reason),rubricChangeSources(change.sources));
    }
    function currentBadge(node) {
      return node.catalog?el('span',{class:'pm-state ready'},'В каталоге'):
        node.project?el('span',{class:'pm-state'},'В проекте'):
        !node.changes.length?el('span',{class:'muted rubric-context-label'},'Предложенный уровень'):null;
    }
    function renderTree() {
      checks.clear();branchChecks.length=0;
      const visible=new Set();foundIds=new Set();
      const term=query.trim();
      for(const node of nodes.values()) {
        if(!showWholeTree&&!node.allIds.length) continue;
        const text=[...node.path,...node.ukPath,...(node.catalog?.catalog_path||[]),...(node.project?.catalog_path||[]),
          ...node.changes.flatMap(change=>[...change.uk_path,...(change.original?.path||[]),...(change.original?.uk_path||[]),...change.from_path])].join(' ');
        if(!taxonomyMatches(text,term)) continue;
        for(const change of node.changes) if(pending.has(change.id)) foundIds.add(change.id);
        for(let item=node;item;item=item.parent) visible.add(item.key);
      }
      function renderNode(node) {
        const children=node.children.filter(child=>visible.has(child.key));
        const single=node.changes.length===1?node.changes[0]:null;
        const levelProposal=manage&&!node.project&&!node.catalog&&!node.changes.length?
          data.changes.find(change=>change.kind==='add'&&node.pending.includes(change.id)&&
            pathKey((change.original||change).path.slice(0,node.path.length))===node.key):null;
        const levelAction=levelProposal?el('button',{type:'button',
          'aria-label':'Использовать уровень «'+node.name+'»',title:'Подготовить только этот уровень из предложенного пути.',
          onClick:()=>editProposal(levelProposal,node.path.length-1)},'Использовать уровень'):null;
        const linkAction=manage&&node.project?el('button',{type:'button','data-rubric-link':node.project.id,
          'aria-label':'Связь с каталогом «'+node.name+'»',onClick:async()=>{
            if(busy)return;
            busy=linkAction.disabled=true;
            try {
              const current=await api(snapshotsEndpoint+'/rubric');
              const projectNode=current.nodes.find(item=>item.code===node.project.id);
              if(!page.isConnected)return;
              if(!projectNode) {showStatus('Рубрика проекта изменилась. Обновите дерево.','error');return;}
              const byCode=new Map(current.nodes.map(item=>[item.code,item])),projectPath=[];
              for(let item=projectNode;item;item=byCode.get(item.parent_code)) projectPath.unshift(item.ru);
              rubricLinkDialog(page,projectNode,projectPath,current,async()=>{
                await refresh(true);showStatus('Связь рубрики сохранена.','success');
              },()=>[...stage.querySelectorAll('[data-rubric-link]')].find(button=>button.dataset.rubricLink===projectNode.code)||search);
            } catch(err) {if(page.isConnected)showStatus(errorText(err),'error');}
            finally {busy=linkAction.disabled=false;}
          }},node.project.catalog_path?'Связь с каталогом':'Связать с существующей'):null;
        const isOpen=term?!searchCollapsed.has(node.key):expanded.has(node.key);
        const list=children.length?el('ul',{class:'rubric-tree-children',hidden:!isOpen},children.map(renderNode)):null;
        const disclose=list?el('button',{type:'button',class:'rubric-disclose','aria-expanded':String(isOpen),
          'aria-label':(isOpen?'Свернуть':'Развернуть')+' ветвь «'+node.name+'»',onClick:()=>{
            const open=list.hidden;list.hidden=!open;
            if(term) {if(open) searchCollapsed.delete(node.key);else searchCollapsed.add(node.key);}
            else if(open) expanded.add(node.key);else expanded.delete(node.key);
            disclose.setAttribute('aria-expanded',String(open));disclose.textContent=open?'▾':'▸';
            disclose.setAttribute('aria-label',(open?'Свернуть':'Развернуть')+' ветвь «'+node.name+'»');
          }},isOpen?'▾':'▸'):el('span',{'aria-hidden':'true'});
        const groupSelect=manage&&node.children.length&&node.pending.length?el('button',{type:'button',
          title:'Выбор всех предложений ветви, включая скрытые подрубрики.',onClick:()=>{
            const all=node.pending.every(id=>selected.has(id));
            for(const id of node.pending) {if(all) selected.delete(id);else selected.add(id);}
            sync();
          }}):null;
        if(groupSelect) branchChecks.push({node,button:groupSelect});
        return el('li',{},el('div',{class:'rubric-row'},disclose,
          single?changeLabel(single,node):el('div',{class:'rubric-node-label'},el('span',{class:'rubric-node-names'},
            el('strong',{lang:'ru'},node.name),node.uk?el('small',{lang:'uk'},node.uk):null,catalogContext(node))),
          el('div',{class:'rubric-node-actions'},currentBadge(node),single?changeActions(single):null,levelAction,linkAction,
            node.children.length&&node.allIds.length?el('span',{class:'muted rubric-context-label'},'Изменений — '+node.allIds.length):null,groupSelect)),
          single?changeDetails(single):node.changes.map(change=>el('div',{class:'rubric-multiple-change'},
            el('div',{class:'rubric-row'},el('span',{'aria-hidden':'true'}),changeLabel(change,node),
              el('div',{class:'rubric-node-actions'},changeActions(change))),changeDetails(change))),list);
      }
      const rendered=roots.filter(node=>visible.has(node.key)).map(renderNode);
      tree.replaceChildren(rendered.length?el('ul',{},rendered):el('p',{class:'muted'},'Ничего не найдено.'));
      found.textContent=term?'Найдено предложений на согласовании — '+foundIds.size:
        'Раскройте ветвь для просмотра предложений.';
      expandAll.disabled=collapseAll.disabled=!rendered.length;
      sync();
    }
    search.addEventListener('input',()=>{query=search.value;searchCollapsed.clear();renderTree();});
    stage.replaceChildren(el('div',{class:'rubric-update-step'},el('h3',{},'Предложенные изменения · '+data.changes.length),
      el('p',{class:'help'},'Принято — '+(data.changes.length-available.length)+' · На согласовании — '+available.length),
      update.note?el('details',{class:'rubric-update-note'},el('summary',{},'Выводы исследования'),el('p',{},update.note)):null,
      data.changes.length?el('div',{class:'rubric-update-filters'},searchField,
        el('label',{class:'check'},whole,'Показать весь рубрикатор'),
        el('div',{class:'actions rubric-view-actions'},expandAll,collapseAll),found):null,
      manage&&available.length?el('div',{class:'rubric-selection'},count,el('div',{class:'actions'},selectAll,clear,previewButton),
        el('p',{class:'help'},'Редактируйте пути перед проверкой. Действующий справочник согласуется отдельно.')):null,
      data.changes.length?tree:el('p',{class:'help'},'Изменения не предложены.')));
    renderTree();

    function editProposal(change,initialLevel) {
      const original=change.original||change;
      const addition=original.kind==='add';
      const revision=update.revision;
      let saving=false;
      const parentOptions=new Map();
      for(const kind of ['project','catalog']) for(const entry of data.parents?.[kind]||[]) {
        parentOptions.set(kind+':'+entry.id,{...entry,kind});
      }
      function parentLabel(entry) {
        const actual=entry.catalog_path||entry.path;
        if(pathKey(entry.path)===pathKey(actual)) return entry.path.join(' / ');
        return entry.kind==='project'?entry.path.join(' / ')+' (в каталоге: '+actual.join(' / ')+')':
          actual.join(' / ')+' (в проекте: '+entry.path.join(' / ')+')';
      }
      const levelField=addition?catalogSelect('Уровень исходного предложения','rubric_edit_level',
        original.path.map((name,index)=>[String(index),(index+1)+'. '+name]),String(original.path.length-1)):null;
      const levelInput=levelField?.querySelector('select');
      const suffix=addition?el('input',{type:'checkbox'}):null;
      const suffixLabel=addition?el('label',{class:'check'},suffix,'Вместе с оставшимися подуровнями'):null;
      const parentSelect=el('select',{id:'rubric-edit-parent',name:'parent'},
        el('option',{value:'manual'},'Указать полный путь вручную'),el('option',{value:'root'},'Корень рубрикатора'),
        ...['project','catalog'].map(kind=>el('optgroup',{label:kind==='project'?'Рекомендуемый проект':'Действующий каталог'},
          [...parentOptions].filter(([,entry])=>entry.kind===kind).map(([value,entry])=>el('option',{value},
            parentLabel(entry))))));
      const initialParent=change.parent?change.parent.kind+':'+change.parent.id:'manual';
      parentSelect.value=initialLevel===undefined&&parentOptions.has(initialParent)?initialParent:'manual';
      const parentField=el('div',{class:'field'},el('label',{htmlFor:parentSelect.id},'Родительская рубрика'),parentSelect);
      const parentSearch=el('input',{type:'search',placeholder:'Найти родительскую рубрику',
        'aria-label':'Поиск родительской рубрики',onInput:()=>{
          for(const option of parentSelect.options) {
            const entry=parentOptions.get(option.value);
            option.hidden=Boolean(entry)&&!taxonomyMatches([...entry.path,...entry.uk_path,...(entry.catalog_path||[])].join(' '),
              parentSearch.value)&&option.value!==parentSelect.value;
          }
        }});
      parentField.insertBefore(parentSearch,parentSelect);
      const fields=el('div',{class:'rubric-edit-levels'});
      const warning=el('p',{class:'help'}),targetPreview=el('p',{class:'rubric-edit-target',role:'status'});
      const error=el('div',{class:'notice error',role:'alert',tabIndex:-1});
      const save=el('button',{type:'submit',class:'primary'},'Сохранить изменение');
      const reset=el('button',{type:'button',onClick:()=>submit(true),hidden:!change.edited},'Вернуть предложение ИИ');
      const cancel=el('button',{type:'button',onClick:()=>dialog.close()},'Отмена');
      const title=el('h2',{id:'rubric-proposal-edit-title'},'Изменить предложение');
      const activeParent=()=>parentOptions.get(parentSelect.value);
      let prefixLength=activeParent()?.path.length??(change.path.length-1);
      let rows=change.path.map((ru,index)=>({ru,uk:change.uk_path[index]||''}));
      function readRows() {
        return [...fields.querySelectorAll('.rubric-edit-level')].map(row=>({
          ru:row.querySelector('input[lang=ru]').value.trim(),uk:row.querySelector('input[lang=uk]').value.trim()
        }));
      }
      function updatePreview() {
        const levels=readRows();
        targetPreview.textContent='Итоговый путь: '+levels.map(row=>row.ru||'…').join(' / ');
        warning.textContent=levels.some((row,index)=>index<(activeParent()?.path.length||0)&&!row.uk)?
          'У родителя отсутствует украинский перевод. Заполните недостающие названия UA.':'';
      }
      function renderLevels() {
        const parent=activeParent(),locked=parent?.path.length||0;
        fields.replaceChildren(...rows.map((row,index)=>{
          const fixed=index<locked;
          const ru=catalogField('Уровень '+(index+1)+' · RU','rubric_path_ru_'+index,row.ru,
            {lang:'ru',required:true,maxLength:200,readOnly:fixed});
          const uk=catalogField('Уровень '+(index+1)+' · UA','rubric_path_uk_'+index,row.uk,
            {lang:'uk',required:true,maxLength:200,readOnly:fixed&&Boolean(parent.uk_path[index])});
          const remove=el('button',{type:'button','aria-label':'Удалить уровень '+(index+1),
            disabled:fixed||rows.length<=locked+1,onClick:()=>{
              rows=readRows();rows.splice(index,1);
              if(index<prefixLength) prefixLength--;
              prefixLength=Math.min(prefixLength,rows.length-1);
              renderLevels();fields.querySelectorAll('input[lang=ru]')[Math.min(index,rows.length-1)]?.focus();
            }},'Удалить');
          return el('div',{class:'rubric-edit-level'},ru,uk,fixed?null:remove);
        }));
        if(rows.length<12) fields.append(el('button',{type:'button',class:'rubric-add-level',onClick:()=>{
          rows=readRows();rows.push({ru:'',uk:''});renderLevels();fields.querySelectorAll('input[lang=ru]')[rows.length-1]?.focus();
        }},'Добавить уровень'));
        updatePreview();
      }
      fields.addEventListener('input',updatePreview);
      function parentRows(parent) {
        return parent.path.map((ru,index)=>({ru,uk:parent.uk_path[index]||''}));
      }
      function applyParent() {
        rows=readRows();const part=rows.slice(prefixLength),parent=activeParent();
        if(parent) {rows=[...parentRows(parent),...part];prefixLength=parent.path.length;}
        else if(parentSelect.value==='root') {rows=part;prefixLength=0;}
        renderLevels();
      }
      parentSelect.addEventListener('change',applyParent);
      function chooseLevel() {
        const index=Number(levelInput.value),end=suffix.checked?original.path.length:index+1,parent=activeParent();
        const originalRows=original.path.map((ru,index)=>({ru,uk:original.uk_path[index]||''}));
        const prefix=parent?parentRows(parent):parentSelect.value==='root'?[]:originalRows.slice(0,index);
        prefixLength=prefix.length;rows=[...prefix,...originalRows.slice(index,end)];
        suffix.disabled=index===original.path.length-1;
        renderLevels();
      }
      if(levelInput) {
        if(initialLevel!==undefined) levelInput.value=String(initialLevel);
        suffix.disabled=Number(levelInput.value)===original.path.length-1;
        levelInput.addEventListener('change',chooseLevel);suffix.addEventListener('change',chooseLevel);
      }
      async function submit(restore=false) {
        if(saving) return;
        const levels=readRows();
        if(!restore&&(!levels.length||levels.length>12||levels.some(row=>!row.ru||!row.uk))) {
          error.textContent='Укажите от одного до 12 уровней полного пути. Заполните названия RU и UA.';error.focus();return;
        }
        const parent=activeParent();
        saving=save.disabled=reset.disabled=cancel.disabled=true;error.textContent='';busy=true;
        save.setAttribute('aria-busy','true');
        try {
          await api(endpoint+'/changes/'+encodeURIComponent(change.id),{method:'PUT',body:restore?{revision,reset:true}:{revision,
            path:levels.map(row=>row.ru),uk_path:levels.map(row=>row.uk),parent:parent?{kind:parent.kind,id:parent.id}:null}});
          if(!page.isConnected) return;
          const path=restore?original.path:levels.map(row=>row.ru);
          for(let index=1;index<path.length;index++) expanded.add(pathKey(path.slice(0,index)));
          searchCollapsed.clear();
          busy=false;
          const refreshed=await refresh(true);
          dialog.close();
          showStatus(refreshed?'Предложение обновлено.':'Изменение сохранено. Нажмите «Обновить», чтобы загрузить результат.',refreshed?'success':'error');
        } catch(err) {error.textContent=errorText(err);error.focus();}
        finally {saving=busy=save.disabled=reset.disabled=cancel.disabled=false;save.removeAttribute('aria-busy');}
      }
      const form=el('form',{onSubmit:event=>{event.preventDefault();submit();}},
        el('p',{class:'help'},'Предложение ИИ — '+original.path.join(' / ')),
        original.from_path?.length?el('p',{class:'help'},'Исходная ветвь — '+original.from_path.join(' / ')):null,
        levelField,suffixLabel,parentField,error,fields,warning,targetPreview,el('div',{class:'actions'},save,reset,cancel));
      const dialog=el('dialog',{class:'tax-merge rubric-proposal-edit','aria-labelledby':title.id,
        onCancel:event=>{if(saving)event.preventDefault();},onClose:()=>{
          dialog.remove();(stage.querySelector('[data-rubric-edit="'+change.id+'"]')||stage.querySelector('input[type=search]')||refreshButton).focus();
        }},title,form);
      if(initialLevel!==undefined&&levelInput) chooseLevel();else renderLevels();
      page.append(dialog);dialog.showModal();(levelInput||parentSelect).focus();
    }

    function preview() {
      if(!selected.size)return;
      const ids=[...selected];
      const revision=update.revision;
      let plan,committing=false,calculating=false;
      const title=el('h2',{id:'rubric-update-preview-title'},'Проверка выбранных изменений');
      const info=el('div',{class:'notice',role:'status'});
      const report=el('div',{class:'spec-report rubric-plan'});
      const error=el('div',{class:'notice error',role:'alert',tabIndex:-1});
      const approve=el('button',{type:'button',class:'primary',disabled:true,onClick:commit},'Утвердить изменения');
      const retry=el('button',{type:'button',hidden:true,onClick:calculate},'Пересчитать');
      const close=el('button',{type:'button',onClick:()=>dialog.close()},'Закрыть');
      const dialog=el('dialog',{class:'spec-decision rubric-decision','aria-labelledby':title.id,
        onCancel:event=>{if(committing)event.preventDefault();},onClose:()=>{
          dialog.remove();if(previewButton.isConnected)previewButton.focus();else refreshButton.focus();
        }},title,info,report,el('div',{class:'spec-confirm'},error,el('div',{class:'actions'},approve,retry,close)));
      async function calculate() {
        if(calculating)return;
        calculating=true;
        plan=null;approve.disabled=true;retry.hidden=true;error.textContent='';report.replaceChildren();
        info.textContent='Проверяем выбранные изменения и зависимости…';
        try {
          const result=await api(endpoint+'/preview',{method:'POST',body:{revision,ids}});
          if(!dialog.open)return;
          plan=result;
          const blocked=plan.items.filter(item=>item.status==='blocked').length;
          const existing=plan.items.filter(item=>item.status==='exists').length;
          info.textContent='Выбрано — '+ids.length+' · Будет внесено — '+(plan.items.length-blocked-existing)+
            ' · Уже есть — '+existing+' · Требуют сверки — '+blocked;
          const labels={apply:'Внести в проект',exists:'Уже есть в проекте',blocked:'Требует сверки'};
          report.replaceChildren(el('ul',{class:'rubric-plan-list rubric-update-plan'},plan.items.map(item=>el('li',{},
            el('div',{},el('strong',{},rubricChangeLabels[item.kind]),rubricChangePaths(item),
              item.message?el('p',{class:'help'},item.message):null,
              item.operations.length?el('ul',{class:'rubric-operation-list'},item.operations.map(operation=>el('li',{},
                el('span',{},rubricChangeLabels[operation.kind]),rubricChangePaths(operation)))):null),
            el('div',{},el('span',{class:'pm-state '+(item.status==='blocked'?'failed':item.status==='exists'?'ready':'review')},labels[item.status]))))));
          if(blocked||plan.conflicts.length) {
            error.replaceChildren(el('strong',{},'Требуется сверка'),
              el('p',{},'Закройте окно и снимите выбор с конфликтующих изменений.'),
              plan.conflicts.length?el('ul',{},plan.conflicts.map(conflict=>el('li',{},conflict))):null);
            error.focus();
          } else {
            approve.disabled=!plan.items.length;
            approve.textContent='Утвердить изменения · '+ids.length;
            if(!approve.disabled)approve.focus();
          }
        } catch(err) {
          if(!dialog.open)return;
          error.textContent=errorText(err);retry.hidden=false;error.focus();
        } finally {calculating=false;}
      }
      async function commit() {
        if(committing||!plan||approve.disabled)return;
        committing=approve.disabled=close.disabled=true;
        approve.setAttribute('aria-busy','true');
        info.textContent='Утверждаем выбранные изменения…';error.textContent='';
        try {
          const result=await api(endpoint+'/approve',{method:'POST',body:{revision,ids,token:plan.token}});
          if(!page.isConnected)return;
          ids.forEach(id=>selected.delete(id));sync();
          dialog.close();
          const refreshed=await refresh(true);
          const message='Внесено в проект — '+result.applied+' · Всего принято — '+result.accepted+'.';
          showStatus(message+(refreshed?'':' Нажмите «Обновить», чтобы загрузить актуальные предложения.'),refreshed?'success':'error');
        } catch(err) {
          if(!dialog.open)return;
          error.textContent=errorText(err);retry.hidden=false;error.focus();
        } finally {committing=close.disabled=false;approve.removeAttribute('aria-busy');}
      }
      page.append(dialog);dialog.showModal();calculate();
    }
  }

  async function refresh(manual=false) {
    if(!page.isConnected||busy)return false;
    try {
      const fresh=await api(endpoint);
      if(!page.isConnected||busy)return false;
      if(manual||fresh.update.revision!==update.revision||fresh.update.state!==update.state) {
        const focusInContent=stage.contains(document.activeElement);
        data=fresh;update=data.update;render();
        if(focusInContent) refreshButton.focus();
      }
      return true;
    } catch(err) {
      if(page.isConnected) showStatus(errorText(err),'error');
      return false;
    }
  }
  render();
  async function poll() {
    if(!page.isConnected||!['draft','running'].includes(update.state))return;
    await refresh();
    if(page.isConnected&&['draft','running'].includes(update.state))setTimeout(poll,4000);
  }
  if(['draft','running'].includes(update.state))setTimeout(poll,4000);
  return page;
}
