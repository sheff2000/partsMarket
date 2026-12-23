'use strict';

const schemeStatuses={
  candidate:'Готово к сверке',
  review:'Требует уточнения',
  confirmed:'Позиция подтверждена',
  protected:'Исключено из подбора',
};
const schemeReasons={
  stale:'Данные детали или источника изменились',
  hidden_source:'Источник скрыт',
  dismissed:'Исследование отклонено',
  rejected:'Материал отклонён',
  reference:'Сохранён как ориентир',
  incomplete:'Нужны группа, название схемы и позиция',
  page_missing:'На странице не зафиксированы бренд и артикул',
  page_weak:'Недостаточно подтверждений по странице',
  page_mismatch:'Бренд или артикул отличаются',
  manual:'Материал добавлен вручную',
  run_changed:'Изменились данные исследования',
  edited_metadata:'Сохранённые сведения отличаются от исследования',
  position_changed:'Сохранённая позиция не совпадает с ключом схемы',
};
const schemeStatusStyles={candidate:'running',review:'review',confirmed:'ready',protected:''};

function schemeReview(parts) {
  const ids=[...new Set(parts)];
  if(!has('catalog.read') || !ids.length) return;
  if(ids.length>100) {
    notice('Выберите до 100 запчастей для проверки схем.','error');
    return;
  }

  const returnFocus=document.activeElement;
  const title=el('h2',{id:'scheme-review-title'},'Проверка схем');
  const status=el('p',{class:'notice',role:'status',tabIndex:-1});
  const filter=el('select',{id:'scheme-review-filter',onChange:render},
    el('option',{value:''},'Все материалы'),
    Object.entries(schemeStatuses).map(([value,label])=>el('option',{value},label)));
  const tools=el('div',{class:'scheme-review-tools',hidden:true},el('label',{htmlFor:filter.id},'Состояние позиции'),filter);
  const report=el('div',{class:'spec-report'});
  const reload=el('button',{type:'button',onClick:load},'Обновить');
  const dialog=el('dialog',{class:'spec-decision scheme-review','aria-labelledby':title.id},
    title,status,el('p',{class:'help scheme-review-guide'},'Позиции и права на показ подтверждаются в карточке, во вкладке «Фото и схемы».'),
    tools,report,
    el('div',{class:'spec-confirm'},el('div',{class:'actions'},reload,
      el('button',{type:'button',autofocus:true,onClick:()=>dialog.close()},'Закрыть'))));
  let plan,request;
  dialog.onclose=()=>{
    request?.abort();
    dialog.remove();
    if(returnFocus?.isConnected) returnFocus.focus();
  };

  function partLink(part) {
    const label=[part.brand,part.number].filter(Boolean).join(' · ')||'Карточка детали';
    return catalogLink(label,catalogPath('parts',part.part_id,new URLSearchParams({block:'media'})),
      {target:'_blank',rel:'noopener noreferrer',title:'Открыть «Фото и схемы» в новой вкладке'});
  }
  function sourceLinkFor(item) {
    if(!item.source.url) return el('span',{},'Загруженный материал');
    try {
      const url=new URL(item.source.url);
      if(['http:','https:'].includes(url.protocol) && !url.username && !url.password)
        return sourceLink({url:url.href,source_name:item.source.name||url.hostname});
    } catch { /* Display malformed legacy URLs as text. */ }
    return el('span',{},item.source.url);
  }
  function itemRow(item,withScheme=false) {
    const rights={allowed:'Показ разрешён',denied:'Показ запрещён',unknown:'Права не подтверждены'}[item.rights];
    const reasons=item.reasons.map(code=>schemeReasons[code]).filter(Boolean);
    const context=item.source.findings||item.note;
    const source=el('div',{class:'scheme-review-source'},
      sourceLinkFor(item),item.source.brand && item.source.number?
        el('span',{},' · ',item.source.brand,' · ',item.source.number):null);
    const details=context?el('details',{class:'scheme-review-evidence'},
      el('summary',{},'Основание и заметка'),
      item.source.findings?el('p',{},item.source.findings):null,
      item.note && item.note!==item.source.findings?el('p',{},item.note):null):null;
    return el('li',{class:'scheme-review-item'},
      el('div',{},partLink(item),el('div',{},item.caption),
        withScheme?el('small',{},[item.scheme.group_name,item.scheme.title,item.scheme.code,item.scheme.configuration,
          item.scheme.callout?'Поз. '+item.scheme.callout:''].filter(Boolean).join(' · ')||'Сведения о схеме отсутствуют'):null,
        source,details),
      el('div',{},el('span',{class:'pm-state '+schemeStatusStyles[item.status]},schemeStatuses[item.status]),
        el('div',{class:'scheme-review-facts'},item.has_file?'Файл сохранён':'Без файла',' · ',rights),
        reasons.length?el('small',{},[...new Set(reasons)].join(' · ')):null));
  }
  function positionRow(position,rows) {
    const present=new Set(rows.filter(item=>item.status==='confirmed').map(item=>item.part_id));
    const existing=position.confirmed_parts.filter(part=>!present.has(part.part_id));
    return el('div',{class:'scheme-review-position'},
      el('div',{class:'scheme-review-callout'},el('small',{},'Позиция'),el('strong',{},position.callout),
        position.position_id?el('small',{},'Есть в схеме'):null),
      el('div',{},el('ul',{class:'scheme-review-items'},rows.map(item=>itemRow(item))),
        existing.length?el('div',{class:'scheme-review-neighbors'},el('small',{},'Подтверждённые детали'),
          el('ul',{},existing.map(part=>el('li',{},partLink(part))))):null));
  }
  function groupRow(group,rows,open) {
    const byId=new Map(rows.map(item=>[item.id,item]));
    const groupMeta=[group.code?'Код '+group.code:'Код не указан',
      group.configuration||'Конфигурация не указана'].join(' · ');
    const scope=group.scope==='upload'?'Загруженная схема':
      (group.scope==='site'?'Каталог · ':'Одна страница · ')+group.origin;
    const positions=group.positions.map(position=>({position,rows:position.item_ids.map(id=>byId.get(id)).filter(Boolean)}))
      .filter(entry=>entry.rows.length || entry.position.confirmed_parts.length);
    return el('details',{class:'scheme-review-group',open},
      el('summary',{},el('span',{class:'taxonomy-group-title'},el('strong',{},group.title),
        el('span',{class:'muted'},rows.length+' мат. · '+positions.length+' поз.')),
        el('span',{class:'taxonomy-group-path'},group.group_name,' · ',groupMeta),
        group.diagram_id?el('span',{class:'taxonomy-group-path'},'Схема уже есть в каталоге'):null),
      el('div',{class:'scheme-review-origin'},scope),
      positions.map(entry=>positionRow(entry.position,entry.rows)));
  }
  function render() {
    const {summary,items,groups}=plan;
    const visible=items.filter(item=>!filter.value || item.status===filter.value);
    const byId=new Map(visible.map(item=>[item.id,item]));
    const seen=new Set();
    const grouped=groups.map(group=>({group,rows:group.item_ids.map(id=>byId.get(id)).filter(Boolean)}))
      .filter(entry=>entry.rows.length);
    for(const entry of grouped) for(const item of entry.rows) seen.add(item.id);
    const separate=visible.filter(item=>!seen.has(item.id));
    report.replaceChildren(el('div',{},
      el('p',{class:'scheme-review-totals'},
        'Схемы в каталоге — ',summary.matched_diagrams,' совпадений · Позиции в каталоге — ',summary.matched_positions,
        ' совпадений · Материалы с полным ключом — ',summary.full_keys),
      grouped.length?el('h3',{},'Группы схем · ',grouped.length):null,
      grouped.map(entry=>groupRow(entry.group,entry.rows,grouped.length<=3 && entry.rows.length<=5)),
      separate.length?el('details',{class:'scheme-review-group',open:true},
        el('summary',{},'Отдельные материалы · ',separate.length),
        el('ul',{class:'scheme-review-items'},separate.map(item=>itemRow(item,true)))):null,
      !visible.length?el('p',{class:'empty'},items.length?'В выбранном состоянии материалов нет.':
        'Для выбранных запчастей схемы ещё не найдены. Сведения можно добавить во вкладке «Фото и схемы».'):null));
    tools.hidden=!items.length;
  }
  async function load() {
    request=new AbortController();
    reload.disabled=true;
    tools.hidden=true;
    status.className='notice';
    status.textContent='Проверяем сохранённые материалы…';
    report.replaceChildren();
    try {
      const result=await api('/api/media/schemes/preview',{method:'POST',body:{parts:ids},signal:request.signal});
      if(!dialog.open) return;
      plan=result;
      const s=result.summary;
      status.textContent='Деталей — '+s.parts+' · Материалов — '+s.items+' · Готово к сверке — '+s.candidates+
        ' · Уточнить — '+s.review+' · Подтверждено — '+s.confirmed+' · Исключено — '+s.protected+
        ' · С файлами — '+s.with_file+' · Без файлов — '+s.without_file;
      render();
    }catch(error) {
      if(!dialog.open) return;
      status.className='notice error';
      status.textContent=errorText(error);
      status.focus();
    }finally {
      reload.disabled=false;
    }
  }
  document.body.append(dialog);
  dialog.showModal();
  load();
}
