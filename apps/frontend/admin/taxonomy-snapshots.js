'use strict';

const snapshotsEndpoint='/api/taxonomy/snapshots';
const snapshotPath=(id='')=>catalogPath('research','snapshots',id?new URLSearchParams({snapshot:id}):null);
const recommendedRubricPath=()=>catalogPath('research','snapshots',new URLSearchParams({rubric:'1'}));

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

async function snapshotSourcesPage() {
  const {sources}=await api(snapshotsEndpoint);
  const manage=has('catalog.manage');
  const rows=sources.map(source=>{
    const active=source.snapshots.find(item=>item.active);
    const draft=source.snapshots.find(item=>!item.activated_at);
    const previous=active||source.snapshots.find(item=>item.activated_at);
    const action=el('div',{class:'actions'});
    const versions=el('div',{class:'snapshot-versions'},source.snapshots.map(v=>el('div',{},
      catalogLink(date(v.created_at)+(v.active?' · Активный':v.activated_at?' · Архив':' · Черновик')+(v.continued_from?' · Продолжение':''),snapshotPath(v.id)),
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
      action.append(toggle);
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
  if(params.get('rubric')==='1') return recommendedRubricPage();
  const id=params.get('snapshot');
  return id?await snapshotVersionPage(id):await snapshotSourcesPage();
}

async function recommendedRubricPage() {
  const endpoint=snapshotsEndpoint+'/rubric',manage=has('catalog.manage');
  let data=await api(endpoint),nodes=data.nodes;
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
  const body=el('div',{class:'rubric-workspace'},snapshotSectionNav(true),
    data.basis?el('p',{class:'help'},'Подготовлен по исследованию от '+new Date(data.basis.date).toLocaleDateString('ru-RU',{timeZone:'UTC'})+
      ' · Источников — '+data.basis.source_count+' · Наблюдавшихся путей — '+data.basis.observed_paths):null,
    message,summary,el('p',{class:'help'},'Утверждение заполняет справочник категорий. Назначение рубрик карточкам выполняется отдельно.'),searchField,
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
      controls.set(node.code,{checkbox,branch:branchAction,pending,edit:action});
      return el('li',{},el('div',{class:'rubric-row'},disclose,label,
        el('div',{class:'rubric-node-actions'},
          el('span',{class:'pm-state '+(node.category_id?'ready':'review')},node.category_id?'Утверждена':'На согласовании'),
          branchAction,action)),container);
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
