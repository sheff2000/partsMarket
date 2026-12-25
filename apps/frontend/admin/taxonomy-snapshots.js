'use strict';

const snapshotsEndpoint='/api/taxonomy/snapshots';
const snapshotPath=(id='')=>catalogPath('research','snapshots',id?new URLSearchParams({snapshot:id}):null);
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

async function snapshotSourcesPage() {
  const {sources}=await api(snapshotsEndpoint);
  const manage=has('catalog.manage');
  const rows=sources.map(source=>{
    const active=source.snapshots.find(item=>item.active);
    const action=el('div',{class:'actions'});
    const versions=el('div',{class:'snapshot-versions'},source.snapshots.map(v=>catalogLink(
      date(v.created_at)+(v.active?' · Активный':v.activated_at?' · Архив':' · Черновик')+' · '+v.completed+' ветв.',
      snapshotPath(v.id))));
    if(manage) {
      const create=el('button',{type:'button',class:'catalog-write',onClick:()=>catalogSubmit(create,async()=>{
        const value=await api(snapshotsEndpoint+'/sources/'+source.id+'/versions',{method:'POST',body:{}});
        await catalogNavigate(snapshotPath(value.id));
      })},'Новый снимок');
      const toggle=el('button',{type:'button',class:'catalog-write',onClick:()=>catalogSubmit(toggle,async()=>{
        await api(snapshotsEndpoint+'/sources/'+source.id,{method:'PUT',body:{revision:source.revision,enabled:!source.enabled}});
        await renderPage('Настройка источника сохранена.');
      })},source.enabled?'Исключить из ИИ':'Использовать в ИИ');
      action.append(create,toggle);
    }
    return el('tr',{},el('td',{},el('strong',{},source.name),el('div',{class:'help'},
      el('a',{href:source.url,target:'_blank',rel:'noopener noreferrer'},source.url))),
      el('td',{},source.enabled?'Включён':'Выключен'),
      el('td',{},active?[
        catalogLink(date(active.captured_at||active.created_at),snapshotPath(active.id)),
        el('p',{class:'help'},active.node_count+' рубрик · '+active.max_depth+' ур. · '+(active.coverage_complete?'Охват отмечен полным':'Частичный охват'))
      ]:'Нет активного снимка'),
      el('td',{},versions,action));
  });
  const table=el('div',{class:'table-scroll'},el('table',{},el('thead',{},el('tr',{},
    ['Источник','Использование','Активный снимок','Версии и действия'].map(label=>el('th',{scope:'col'},label)))),
    el('tbody',{},rows.length?rows:el('tr',{},el('td',{colSpan:4},'Источники ещё не добавлены.')))));
  const body=el('div',{},el('p',{class:'help'},'Активные снимки включённых источников помогают ИИ подбирать и предлагать рубрики. Проект рубрик утверждается отдельно.'),table);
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
  const scopeField=catalogField('Область исследования · уровни с новой строки','snapshot_scope','',{tag:'textarea',rows:3,maxLength:2411});
  const scopeInput=scopeField.querySelector('textarea');
  const choose=path=>{
    scopeInput.value=path.join('\n');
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
  if(manage&&!snapshot.active&&nodes.length&&!running) actions.append(el('button',{type:'button',class:'primary catalog-write',onClick:event=>{
    const button=event.currentTarget;
    if(!confirm('Сделать эту версию активным снимком для ИИ? Проверьте охват и пробелы.')) return;
    catalogSubmit(button,async()=>{
      await api(endpoint+'/activate',{method:'POST',body:{revision:snapshot.revision}});
      await renderPage('Снимок активирован.');
    });
  }},'Активировать снимок'));
  const status=el('p',{class:'notice',role:'status'},snapshot.active?'Активный снимок':snapshot.activated_at?'Архивный снимок':'Черновой снимок',' · В работе: '+running);
  const body=el('div',{},el('p',{},el('a',{href:snapshot.source_url,target:'_blank',rel:'noopener noreferrer'},snapshot.source_url),
    ' · Создан '+date(snapshot.created_at)),status,actions);

  if(editable) {
    const config=await api('/api/research/settings');
    const modelField=el('div',{},...researchPicker(config,false,()=>{}));
    const prompt=el('textarea',{id:'snapshot-prompt','aria-label':'Задание для Codex',rows:8,readOnly:true,hidden:true});
    const copy=el('button',{type:'button',hidden:true,onClick:async()=>{
      try {await navigator.clipboard.writeText(prompt.value);notice('Промпт скопирован.','success');}
      catch {prompt.focus();prompt.select();}
    }},'Скопировать');
    const prepare=el('button',{type:'button',class:'catalog-write',onClick:()=>catalogSubmit(prepare,async()=>{
      const result=await api(endpoint+'/prompt',{method:'POST',body:{scope:scope()}});
      prompt.value=result.prompt;prompt.hidden=copy.hidden=false;prompt.focus();prompt.select();
    })},'Подготовить задание MCP');
    const launch=el('button',{type:'button',class:'catalog-write',onClick:()=>{
      if(!confirm('Запустить платное исследование выбранной области через API?')) return;
      catalogSubmit(launch,async()=>{
        const model=modelField.querySelector('[name=model]').value;
        await api(endpoint+'/research',{method:'POST',body:{revision:snapshot.revision,settings_revision:config.revision,scope:scope(),model}});
        await renderPage('Исследование запущено.');
      });
    }},'Исследовать через API');
    body.append(el('div',{class:'tax-editor'},el('h3',{},'Исследовать рубрикатор'),scopeField,
      el('p',{class:'help'},'Пустое поле — верхние уровни. Для продолжения выберите ветвь в дереве или введите полный оригинальный путь.'),
      el('div',{class:'actions'},prepare),prompt,copy,
      modelField,el('p',{class:'help'},'API: '+config.used+' из '+config.daily_limit+' запусков сегодня.'),
      el('div',{class:'actions'},launch)));
  }
  const history=el('div',{},sections.map(item=>el('div',{class:'snapshot-section'},
    el('div',{class:'toolbar'},el('strong',{},item.scope.join(' / ')||'Верхние уровни'),
      el('span',{class:'pm-state '+(item.state==='running'?'running':item.state==='failed'?'failed':item.complete?'ready':'review')},
        item.state==='running'?'В работе':item.state==='failed'?'Ошибка':item.complete?'Полное покрытие':'Частичное покрытие')),
    el('p',{class:'help'},date(item.started_at)+' · '+(item.model||'MCP')+' · '+item.count+' рубрик'),
    item.coverage?el('p',{},item.coverage):null,item.error?el('p',{class:'error'},item.error):null,
    editable?el('button',{type:'button',onClick:()=>choose(item.scope)},'Выбрать область'):null)));
  body.append(el('details',{open:running>0},el('summary',{},'История исследования · '+sections.length),history),
    el('h3',{},'Дерево рубрик'),snapshotTree(nodes,editable?choose:null));
  const page=section(snapshot.source_name,body,catalogLink('← Снимки рубрикаторов',snapshotPath()));
  page.classList.add('taxonomy-snapshot-panel');
  if(running) {
    const poll=async()=>{
      if(!page.isConnected) return;
      try {
        const fresh=await api(endpoint);
        if(!page.isConnected) return;
        if(fresh.snapshot.revision!==snapshot.revision) {
          status.textContent='Исследование обновилось. Нажмите «Обновить», чтобы загрузить результаты.';
          return;
        }
        setTimeout(poll,4000);
      } catch { if(page.isConnected) status.textContent='Не удалось проверить состояние. Нажмите «Обновить». '; }
    };
    setTimeout(poll,4000);
  }
  return page;
}

async function taxonomySnapshotsPage(params) {
  const id=params.get('snapshot');
  return id?await snapshotVersionPage(id):await snapshotSourcesPage();
}
