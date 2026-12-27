'use strict';

// Keep the last undo shortcut only for the current signed-in editor.
let lastRematch;

async function specificationReworkPage(params) {
  const path = '/api/specifications/rework';
  const manage = has('catalog.manage');
  const { types } = await api(path + '/types');
  if (!types.length) return section('Доработка характеристик', el('p', {}, 'Сначала создайте ',
    catalogLink('тип запчасти', '#catalog/types'), ' и назначьте его деталям.'));
  const type = params.has('type') ? types.find(t => t.id === params.get('type')) : types[0];
  if (!type) return section('Тип не найден', catalogLink('Сбросить фильтры', '#catalog/specifications/rework'));
  const after = params.get('after');
  const fieldId = params.get('field');
  const data = await api(path, { method: 'POST', body: { type_id: type.id, after: after || undefined,
    parameter_ids:fieldId ? [fieldId] : undefined, limit: 50 } });
  const fields = new Map(data.fields.map(f => [f.id, f]));
  const available = data.available_fields;
  const field = available.find(f => f.id === fieldId);
  if (fieldId && !field) return section('Набор изменился', catalogLink('Сбросить фильтры', '#catalog/specifications/rework'));
  const fieldName = f => f.name + (f.unit ? ', ' + f.unit : '');
  const href = (typeId, fieldId, cursor) => {
    const query = new URLSearchParams({ type: typeId });
    if (fieldId) query.set('field', fieldId);
    if (cursor) query.set('after', cursor);
    return catalogPath('specifications', 'rework', query);
  };
  const typePicker = catalogSelect('Тип запчасти', 'rework_type',
    types.map(t => [t.id, t.name + ' · пробелы '+t.incomplete+' · предложения '+(t.suggestions??'—')]), type.id);
  const fieldPicker = catalogSelect('Характеристика', 'rework_field',
    [['', 'Все из набора'], ...available.map(f => [f.id, fieldName(f)])], field?.id || '');
  typePicker.addEventListener('change', e => { location.hash = href(e.target.value); });
  fieldPicker.addEventListener('change', e => { location.hash = href(type.id, e.target.value); });
  const host = el('section', { class: 'panel rework' },
    el('div', { class: 'toolbar' }, el('h2', {}, 'Доработка характеристик'),
      manage ? catalogLink('Изменить набор типа', catalogPath('types', type.id)) : null),
    el('div', { class: 'fields' }, typePicker, fieldPicker),
    el('p',{class:'rework-type-counts'},'Деталей с пробелами — ',el('strong',{},type.incomplete),
      ' · Предложений для набора — ',el('strong',{},data.suggestions.length)),
    el('p', { class: 'help' }, 'Пробелы — детали с отсутствующими полями из набора. Предложения — дополнительные характеристики для набора. Защищённые решения исключены из заданий.'));
  const open = selection => rematchDialog(host, selection, type.id);
  if (manage && lastRematch?.owner === identity && lastRematch.type === type.id) {
    const previous = lastRematch;
    host.append(el('div', { class: 'toolbar rework-undo' },
      el('span', {}, 'Последняя операция · создано черновиков — ' + previous.count),
      el('button', { type: 'button', onClick: () => open({kind:'rollback',target:{scope:'rematch',rematch_id:previous.id}}) },
        'Проверить откат')));
  }
  const names = { saved: 'Есть подтверждение', research: 'Нужен поиск', review: 'Нужна сверка' };
  const rows = data.items;
  const boxes = [];
  const all = el('input', { type:'checkbox', 'aria-label':'Выбрать все детали на странице' });
  const summary = el('span', { role:'status' });
  const preview = el('button', { type:'button', class:'primary', disabled:true, onClick:() => {
    open({kind:'rematch',type_id:type.id,parts:boxes.filter(x => x.check.checked && x.saved).map(x => x.id),
      parameter_ids:field ? [field.id] : undefined});
  } }, 'Проверить черновики');
  const task = el('button', { type:'button', disabled:true, onClick:() => {
    const selected = boxes.filter(x => x.check.checked && x.search).map(x => x.id);
    const queries=[];
    for(let i=0;i<selected.length;i+=20) queries.push({type_id:type.id,parts:selected.slice(i,i+20),...(field ? {parameter_ids:[field.id]} : {})});
    const prompt = 'Через partsmarket вызови get_specification_rework для каждого запроса из списка ' + JSON.stringify(queries) +
      '. Обработай все страницы. Не передавай внутренние ID поисковикам. Только для полей research сверь get_part, найди подтверждения по точному бренду и артикулу. Покажи значения, условия, ссылки и пробелы по каждой детали. Ничего не записывай. Не запускай платный поиск магазина.';
    const text = el('textarea', { readOnly:true, value:prompt, rows:6, 'aria-label':'Задание для Codex' });
    const close = el('button', { type:'button', onClick:() => dialog.close() }, 'Закрыть');
    const copy = el('button', { type:'button', class:'primary', onClick:async() => {
      try { await navigator.clipboard.writeText(prompt); copy.textContent='Скопировано'; }
      catch { text.select(); copy.textContent='Скопируйте выделенный текст'; }
    } }, 'Скопировать');
    const dialog = el('dialog', { class:'pm-image-dialog', 'aria-label':'Задание для Codex', onClose:() => dialog.remove() },
      el('h2', {}, 'Задание для Codex'), el('p', {}, 'Вставьте в чат проекта. Поиск охватит только детали с пробелами. Записи в каталог не будет.'),
      text, el('div',{class:'actions'},copy,close));
    host.append(dialog); dialog.showModal();
  } }, 'Задание для Codex');
  function update() {
    const chosen = boxes.filter(x => x.check.checked);
    const saved = chosen.reduce((n,x) => n+x.saved,0);
    const search = chosen.filter(x => x.search).length;
    all.checked = chosen.length === boxes.length && !!boxes.length;
    all.indeterminate = !!chosen.length && !all.checked;
    preview.disabled = !saved;
    task.disabled = !search;
    summary.textContent = chosen.length ? 'Деталей — '+chosen.length+' · Черновиков — '+saved+
      ' · Деталей для поиска — '+search : 'Выберите детали для работы с группой';
  }
  all.addEventListener('change', () => { for(const box of boxes) box.check.checked=all.checked; update(); });
  const body = rows.map(p => {
    const link = catalogLink(p.brand+' '+p.number, catalogPath('parts',p.id,new URLSearchParams({block:'specifications'})));
    const saved = manage ? p.gaps.filter(g => g.state==='saved').length : 0;
    const search = p.gaps.some(g => g.state==='research');
    const check = el('input', { type:'checkbox', id:'rw-'+p.id, 'aria-label':'Выбрать '+p.brand+' '+p.number, onChange:update });
    if (saved || search) boxes.push({id:p.id,saved,search,check});
    return [saved || search ? check : null, link, Object.entries(names).map(([state,name]) => {
      const list = p.gaps.filter(g => g.state===state).map(g => fieldName(fields.get(g.parameter_id)));
      return list.length ? el('div', {class:'rework-gap '+state}, el('strong',{},name),el('span',{},list.join(' · '))) : null;
    })];
  });
  if (body.length) {
    all.disabled = !boxes.length;
    update();
    host.append(el('div',{class:'toolbar rework-tools'},summary,el('div',{class:'actions'},task,manage?preview:null)),
      table([all,'Бренд и артикул','Недостающие характеристики'],body));
  } else host.append(el('p',{class:'empty'}, !data.fields.length ? 'В наборе типа пока нет технических характеристик.' :
    'На этой странице нет заданий по выбранным параметрам.'));
  const nav = el('div',{class:'toolbar rework-pager'},el('span',{},'Обработано деталей этого типа — '+type.processed),
    el('div',{class:'actions'},after?catalogLink('В начало',href(type.id,field?.id)):null,
      data.next?catalogLink('Далее →',href(type.id,field?.id,data.next)):null));
  host.append(nav);
  if (data.suggestions.length) {
    const checks = data.suggestions.map(f => el('input', { type:'checkbox', value:f.id }));
    const choices = data.suggestions.map((f,index) => {
      const usage = f.occurrences ? 'Деталей с данными — '+f.occurrences : 'Сопоставлено название';
      return manage ? el('label',{class:'check'},checks[index],el('span',{},fieldName(f),el('small',{class:'muted'},usage)))
        : el('li',{},fieldName(f),' · ',usage);
    });
    const status = el('p',{class:'notice error',role:'alert',tabIndex:-1,hidden:true});
    const add = el('button',{type:'button',class:'primary',disabled:true},'Добавить в набор типа');
    let saving=false;
    function updateSuggestions() {
      const count=checks.filter(check=>check.checked).length;
      add.disabled=saving||!count;
      add.textContent=saving?'Сохраняем…':'Добавить в набор типа'+(count?' · '+count:'');
    }
    checks.forEach(check=>check.addEventListener('change',updateSuggestions));
    add.addEventListener('click',async()=>{
      if(saving) return;
      const selected=checks.filter(check=>check.checked).map(check=>check.value);
      if(!selected.length) return;
      saving=true;status.hidden=true;updateSuggestions();
      checks.forEach(check=>check.disabled=true);
      try {
        const response=await api(path+'/type-parameters',{method:'POST',body:{type_id:type.id,parameter_ids:selected}});
        if(host.isConnected) {
          const next=href(type.id);
          await catalogNavigate(next);
          const updated=location.hash===next?document.querySelector('.rework'):null;
          if(updated) {
            const feedback=el('p',{class:'notice success',role:'status',tabIndex:-1},response.added
              ?'Добавлено в набор типа — '+response.added+'.':'Выбранные характеристики уже в наборе типа.');
            updated.firstElementChild.after(feedback);
            feedback.focus({preventScroll:true});
            feedback.scrollIntoView({block:'nearest'});
          }
        }
      } catch(error) {
        status.textContent=error.status===404&&errorText(error)==='Не найдено.'
          ?'Для добавления из предложений перезапустите админку и обновите страницу.':errorText(error);
        status.hidden=false;status.focus();
      } finally {
        saving=false;checks.forEach(check=>check.disabled=false);updateSuggestions();
      }
    });
    host.append(el('details',{class:'rework-suggestions',open:true},
      el('summary',{},'Предложения для набора · '+data.suggestions.length),
      el('p',{class:'help'},manage?'Выберите характеристики, которые должны входить в набор этого типа. После добавления список заданий пересчитается.':
        'Эти характеристики встречаются у деталей типа или сопоставлены менеджером.'),
      manage?el('div',{class:'checklist'},choices):el('ul',{},choices),
      manage?el('div',{class:'actions'},add):null,manage?status:null));
  }
  return host;
}

async function rematchDialog(host, selection, type) {
  const rollback = selection.kind === 'rollback';
  const endpoint = '/api/specifications/actions/';
  const title = rollback ? 'Откат черновиков' : 'Проверка черновиков';
  const message = el('div', { role:'status', class:'notice', tabIndex:-1 }, 'Проверяем источники и текущие значения…');
  const content = el('div');
  const cancel = el('button', {type:'button',onClick:()=>dialog.close()}, 'Отмена');
  const confirm = el('button', {type:'button',class:rollback?'danger':'primary',disabled:true},
    rollback?'Откатить черновики':'Создать черновики');
  const dialog = el('dialog', {class:'pm-image-dialog rework-dialog','aria-label':title,
    onClose:()=>dialog.remove(),onCancel:e=>{if(cancel.disabled)e.preventDefault();}},
    el('h2',{},title),message,content,el('div',{class:'actions'},confirm,cancel));
  host.append(dialog);
  dialog.showModal();
  function report(error) {
    message.className='notice error';
    message.textContent=errorText(error);
    message.focus();
  }
  try {
    const plan = await api(endpoint+'preview',{method:'POST',body:selection});
    if (!dialog.open) return;
    const changed = plan.items.filter(i=>!i.skip);
    message.textContent = 'К изменению — '+changed.length+' · Пропущено — '+plan.summary.skipped+' · Без публикации';
    content.append(el('p',{},rollback?'Будут очищены только неизменённые черновики. Ручные правки сохранятся.':
      'Значения взяты из собственных источников каждой детали. Проверьте их перед сохранением.'));
    if (!changed.length) { cancel.textContent='Закрыть'; return; }
    content.append(table(['Деталь','Параметр','Значение'],changed.map(item=>[
      item.brand+' '+item.number, item.name, el('div',{},
        [rollback?item.current.value:item.value_after,item.unit].filter(Boolean).join(' '),
        !rollback && item.sources.map(s=>/^https?:\/\//i.test(s.url)?
          el('div',{},el('a',{href:s.url,target:'_blank',rel:'noopener noreferrer'},new URL(s.url).hostname)):null))
    ])));
    const reason = inputField('Основание','rework_reason',rollback?'Отмена создания черновиков':'Сверка по источникам детали',
      {required:true,maxLength:500});
    content.append(reason);
    const input=reason.querySelector('input');
    const command_id=crypto.randomUUID();
    confirm.disabled=false;
    confirm.addEventListener('click',async()=>{
      if (!input.value.trim()) { report(new Error('Укажите основание решения.')); input.focus(); return; }
      confirm.disabled=cancel.disabled=input.disabled=true;
      message.className='notice';
      message.textContent='Повторно проверяем данные и сохраняем изменения…';
      try {
        const applied=await api(endpoint+'apply',{method:'POST',
          body:{selection,command_id,reason:input.value.trim(),token:plan.token}});
        if(!host.isConnected) return;
        lastRematch=rollback?undefined:{id:command_id,type,count:applied.summary.changed,owner:identity};
        dialog.close();
        const {params}=catalogLocation();
        params.set('type',type);
        history.replaceState(null,'',catalogPath('specifications','rework',params));
        await renderPage((rollback?'Очищено черновиков — ':'Создано черновиков — ')+applied.summary.changed+'. Витрина не изменилась.');
      } catch(error) {
        cancel.disabled=false;
        confirm.disabled=error.status===409;
        input.disabled=!error.status || confirm.disabled;
        report(error);
      }
    });
  } catch(error) { report(error); cancel.textContent='Закрыть'; }
}
