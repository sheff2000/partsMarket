'use strict';

function taxonomyFilters(data, params) {
  return el('div', { class: 'fields tax-fields' },
    catalogSelect('Тип запчасти', 'type_id', [['', 'Все типы'], ...data.types.map(t => [t.id, t.name])], params.get('type_id')),
    catalogSelect('Категория и её подкатегории', 'category_id', [['', 'Все категории'], ...data.categories.map(c => [c.id, c.path])], params.get('category_id')),
    catalogSelect('Заполнение', 'classification', [['', 'Все запчасти'], ['none', 'Без типа и категорий'],
      ['no_type', 'Без типа'], ['no_categories', 'Без категорий'],
      ['no_images', 'Без фото и схем'], ['no_vehicles', 'Без привязанных авто']], params.get('classification')));
}

function taxonomyMatches(value, query) {
  const text = value.toLowerCase();
  return query.toLowerCase().trim().split(/\s+/).every(word => text.includes(word));
}

function taxonomyTypeMatch(types,name) {
  const key=value=>value.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g,'').toLowerCase();
  return types.find(type=>[type.name,...(type.aliases||[])].some(value=>key(value)===key(name)));
}

function taxonomySearch(label, onChange) {
  return el('input', { type: 'search', placeholder: label, 'aria-label': label, onInput: e => onChange(e.target.value) });
}

function taxonomyPathKey(path) {
  return JSON.stringify(path.map(name=>name.trim().toLowerCase()));
}

function taxonomyRecommendationEntries(proposed=[],recommended=[],references=[],inputReferences=[]) {
  const entries=new Map();
  function entry(path) {
    const key=taxonomyPathKey(path);
    if(!entries.has(key)) entries.set(key,{path,proposed:false,project:[],references:[]});
    return entries.get(key);
  }
  for(const path of proposed) entry(path).proposed=true;
  for(const item of recommended) entry(item.path).project.push(item);
  function addReference(reference,used) {
    const item=entry(reference.ru_path);
    const key=JSON.stringify([reference.snapshot_id||reference.source_name,reference.section_id,reference.path,
      reference.snapshot_date,reference.source_url,reference.complete,reference.coverage]);
    const existing=item.references.find(source=>source.key===key);
    if(existing) {
      existing.used ||= used;
      existing.current ||= !used;
      return;
    }
    item.references.push({...reference,key,used,current:!used});
  }
  references.forEach(reference=>addReference(reference,false));
  inputReferences.forEach(reference=>addReference(reference,true));
  return [...entries.values()];
}

function taxonomyRecommendationEvidence(entry,shownPath=entry.path) {
  if(!entry.project.length&&!entry.references.length) return null;
  const labels=[entry.project.length?'partsMarket · '+(entry.project.some(item=>item.state==='existing')?'В рубрикаторе':'Проект'):null,
    entry.references.length?'Внешние источники ('+entry.references.length+')':null].filter(Boolean);
  return el('details',{class:'tax-recommendation-evidence'},el('summary',{},labels.join(' · ')),
    entry.project.map(item=>el('p',{class:'help'},
      taxonomyPathKey(item.path)!==taxonomyPathKey(shownPath)?['Проект — ',item.path.join(' / '),' · ']:null,
      'UA — ',item.uk_path.join(' / '))),
    entry.references.map(reference=>{
      const original=reference.path.join(' / '),translated=reference.ru_path.join(' / ');
      const source=[reference.source_name,reference.snapshot_date,reference.complete===false?'Частичный охват':null].filter(Boolean).join(' · ');
      return el('div',{class:'tax-recommendation-source'},
        el('div',{},reference.current&&reference.snapshot_id?catalogLink(source,snapshotPath(reference.snapshot_id),{target:'_blank',rel:'noopener noreferrer'}):source,
          /^https?:\/\//i.test(reference.source_url||'')?[' · ',el('a',{href:reference.source_url,target:'_blank',rel:'noopener noreferrer'},'Страница источника')]:null),
        taxonomyPathKey(reference.ru_path)!==taxonomyPathKey(shownPath)?el('div',{},translated):null,
        original!==translated?el('div',{},'Оригинал — '+original):null,
        reference.used?el('div',{},reference.current?'При исследовании и текущей сверке':'При исследовании'):null,
        reference.coverage?el('div',{},reference.coverage):null);
    }));
}

async function taxonomyDirectory({ kind, id, params }) {
  const data = await api('/api/taxonomy');
  const categories = kind === 'categories', manage = has('catalog.manage');
  const title = categories ? 'Категории' : 'Типы запчастей';
  const add = categories ? 'Создать категорию' : 'Создать тип';
  const listPath = catalogPath(kind);
  if (!categories && !id && params.get('groups')==='1') return taxonomyGroupsPage(data);
  if (id) {
    const entry = data[kind].find(item => item.id === id);
    if (!entry && id !== 'new') throw new Error('Запись не найдена.');
    if (!categories && entry && params.get('template')==='1') return typeTemplateEditor(entry);
    if (!manage) throw new Error('Нет разрешения на редактирование каталога.');
    return section(entry ? 'Изменить · ' + (entry.path || entry.name) : add,
      taxonomyEditor(kind, data, entry, params.get('parent_id'), null, catalogLink('Отмена', listPath)),
      !categories && entry ? catalogLink('Шаблон RU / UA', typeTemplatePath(entry.id)) : null);
  }
  const results = el('div', { class: 'tax-list' });
  const paths = new Map(data.categories.map(c => [c.id, c.path]));
  let templates = null, templateError = '';
  if (!categories) {
    try {
      const response = await api('/api/content/type-templates');
      templates = new Map(response.items.map(item => [item.type_id, item]));
    } catch (error) { templateError = errorText(error); }
  }
  let query='', templateFilter='';
  const filterStatus = !categories && templates ? catalogSelect('Состояние шаблона', 'template_status',
    [['','Все шаблоны'],['missing','Без шаблона'],['draft','Черновик'],['approved','Утверждён'],
      ['draft_with_approved','Действует, есть новый черновик'],['withdrawn','Отозван'],['type_changed','Тип изменён']]) : null;
  function render() {
    const items = data[kind].filter(item => taxonomyMatches([item.path||item.name,...(item.aliases||[])].join(' '), query) &&
      (!templateFilter || (templates.get(item.id)?.status||'missing')===templateFilter));
    results.replaceChildren(...items.map(item => {
      const url = catalogPath(kind, item.id);
      const filter = new URLSearchParams({ [categories ? 'category_id' : 'type_id']: item.id });
      const name = query.trim() && categories ? item.path : item.name;
      const label = el('div', { class: 'tax-label' },
        categories && !query.trim() && item.depth ? el('span', { class: 'tax-branch', 'aria-hidden': 'true' }, '↳ ') : null,
        manage ? catalogLink(name, url) : el('strong', {}, name),
        categories && item.effectively_unpublished ? el('span', { class: 'tax-publication-status' },
          badge(item.unpublished ? 'Снята с публикации' : 'Скрыта родителем', false, true)) : null,
        item.description ? el('div', { class: 'muted' }, item.description) : null,
        !categories&&item.aliases?.length?el('div',{class:'help'},'Варианты названия — '+item.aliases.join(' · ')):null,
        !categories && templates ? typeTemplateStatus(templates.get(item.id) || {status:'missing'}) : null,
        categories ? el('div', { class: 'help' }, 'Порядок: ', item.sort_order)
          : el('div', { class: 'help' }, item.category_ids.length ? item.category_ids.map(key => paths.get(key)).join(' · ') : 'Без рекомендаций'));
      if (categories && !query.trim()) label.style.paddingInlineStart = Math.min(item.depth, 8) * 0.9 + 'rem';
      return el('div', { class: 'tax-row' }, label, el('div', { class: 'actions' },
        catalogLink('Запчасти', catalogPath('parts', '', filter)),
        !categories ? catalogLink('Шаблон RU / UA', typeTemplatePath(item.id)) : null,
        manage && categories ? catalogLink('+ Подкатегория', catalogPath(kind, 'new', new URLSearchParams({ parent_id: item.id }))) : null,
        manage ? catalogLink('Изменить', url) : null,
        manage && categories && data.categories.length>1 ? el('button',{type:'button',class:'tax-merge-link',
          'aria-label':'Объединить ветку '+item.path,onClick:()=>taxonomyMerge(item,data.categories)},'Объединить') : null));
    }));
    if (!items.length) results.append(el('p', { class: 'muted' }, query || templateFilter ? 'Ничего не найдено.' : 'Справочник пока пуст.'));
  }
  const search = taxonomySearch(categories ? 'Поиск по названию и пути' : 'Поиск по названию типа', value => {query=value; render();});
  if(filterStatus) search.id='type-template-search';
  if(filterStatus) filterStatus.querySelector('select').addEventListener('change',event=>{templateFilter=event.target.value;render();});
  render();
  return section(title, el('div', {}, el('p', { class: 'muted' }, categories
    ? 'Перенос категории меняет путь всей ветки. Привязки запчастей сохраняются.'
    : 'Тип определяет характеристики детали и рекомендованные категории.'),
    templateError ? el('div',{class:'notice error',role:'alert'},'Состояния шаблонов недоступны. ',templateError,' ',
      el('button',{type:'button',onClick:()=>renderPage()},'Обновить')) : null,
    filterStatus ? el('div',{class:'fields type-template-filter'},
      el('div',{class:'field'},el('label',{htmlFor:'type-template-search'},'Поиск по названию типа'),search),filterStatus) : search, results),
    el('div',{class:'actions'},!categories ? catalogLink('Согласовать типы и рубрики',catalogPath('types','',new URLSearchParams({groups:'1'})),{class:'catalog-action-link'}) : null,
      manage ? catalogLink(add, catalogPath(kind, 'new'), {class:'catalog-action-link primary'}) : null));
}

// The operator chooses which branch survives. Preview and commit use the
// same endpoint, and the confirmation belongs to exactly one returned plan.
function taxonomyMerge(source, categories) {
  const byId = new Map(categories.map(c => [c.id,c]));
  const excluded = new Set([source.id]);
  for (const c of categories) if (excluded.has(c.parent_id)) excluded.add(c.id);
  for (let id=source.parent_id; id; id=byId.get(id).parent_id) excluded.add(id);
  const children = new Set(categories.filter(c=>c.parent_id===source.id).map(c=>c.name.toLowerCase()));
  const common = new Set(categories.filter(c=>children.has(c.name.toLowerCase())).map(c=>c.parent_id));
  const score = c => (c.parent_id===source.parent_id ? 1 : 0) + (common.has(c.id) ? 2 : 0) +
    (c.name.toLowerCase()===source.name.toLowerCase() ? 2 : 0);
  const targets = categories.filter(c=>!excluded.has(c.id)).sort((a,b)=>score(b)-score(a));
  const endpoint = '/api/taxonomy/categories/'+source.id+'/merge';
  const sourceLabel = el('strong',{},source.path);
  const output = el('div',{class:'tax-plan',role:'status','aria-atomic':'true'});
  const error = el('div',{class:'notice error',role:'alert'});
  const dialog = el('dialog',{class:'tax-merge','aria-labelledby':'tax-merge-title'});
  const cancel = el('button',{type:'button',onClick:()=>dialog.close()},'Отмена');
  const confirm = el('button',{type:'button',class:'primary',disabled:true,onClick:commit},'Объединить ветки');
  const target = el('select',{id:'tax-merge-target',onChange:preview});
  const search = taxonomySearch('Найти ветку по пути',filter);
  let sequence=0, plan, busy=false;
  function filter(query) {
    const items=targets.filter(c=>taxonomyMatches(c.path,query));
    target.replaceChildren(el('option',{value:''},items.length?'Выберите ветку…':'Нет подходящих веток'),
      ...items.map(c=>el('option',{value:c.id},c.path)));
    target.disabled=!items.length;
    preview();
  }
  async function preview() {
    const request=++sequence, target_id=target.value;
    confirm.disabled=true;
    plan=null;
    error.textContent='';
    output.replaceChildren();
    if (!target_id) return;
    output.textContent='Проверяем связи…';
    try {
      const response=await api(endpoint,{method:'POST',body:{target_id}});
      if (sequence!==request || !dialog.open) return;
      plan=response.plan;
      sourceLabel.textContent=plan.source;
      const details=el('details',{},el('summary',{},'Все изменения путей'),
        [...plan.merged,...plan.moves].map(item=>el('p',{},item.path,el('br'), '→ ',item.next)));
      output.replaceChildren(el('h3',{},'После объединения'),
        el('p',{},'Останется ',el('strong',{},plan.target),'. Название, описание, порядок и собственное состояние публикации сохранятся у целевых категорий.'),
        el('p',{},'Запчастей в исходной ветке — ',plan.parts,' · Типов с рекомендациями — ',plan.types),
        el('p',{},'Совпадающих подкатегорий — ',plan.merged.length-1,' · Веток для переноса — ',plan.moves.length),
        plan.merged.length+plan.moves.length>1?details:null,
        el('p',{class:'help'},'Повторные привязки объединятся. Основная категория сохранится. Отменить объединение нельзя.'));
      confirm.disabled=false;
    } catch (err) {
      if (request===sequence) {output.replaceChildren();error.textContent=errorText(err);}
    }
  }
  async function commit() {
    if (!plan || busy) return;
    busy=true;
    const hash=location.hash;
    target.disabled=search.disabled=cancel.disabled=confirm.disabled=true;
    confirm.textContent='Объединяем…';
    try {
      const result=await api(endpoint,{method:'POST',body:{target_id:target.value,confirmation:plan.token}});
      dialog.close();
      if (location.hash===hash) await catalogNavigate(hash,'Ветки объединены. Сохранена «'+plan.target+'». Запчастей в исходной ветке — '+result.parts+'.');
    } catch (err) {
      busy=false;
      target.disabled=search.disabled=cancel.disabled=false;
      confirm.textContent='Объединить ветки';
      plan=null;
      output.replaceChildren();
      error.textContent=errorText(err)+' Выберите ветку заново.';
      target.value='';
      target.focus();
    }
  }
  filter('');
  dialog.append(el('h2',{id:'tax-merge-title'},'Объединить ветки'),
    el('span',{class:'help'},'Исходная ветка'),el('p',{},sourceLabel),
    ...(targets.length?[el('div',{class:'field'},el('label',{htmlFor:target.id},'Какую ветку оставить'),
      targets.length>10?search:null,target)]:[el('p',{},'Для объединения нужна отдельная ветка. Родительские и дочерние категории выбрать нельзя.')]),
    error,output,el('div',{class:'actions'},cancel,targets.length?confirm:null));
  dialog.addEventListener('cancel',event=>{if (busy) event.preventDefault();});
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  document.querySelector('.tax-list').append(dialog);
  dialog.showModal();
  if (targets.length && targets.length<=10) target.focus();
}

// The same form is used on directory pages and inside a part card.
function taxonomyEditor(kind, data, entry, parent, onCreated, cancel) {
  const categories = kind === 'categories';
  const form = el('form', { class: 'tax-editor', onSubmit: event => {
    event.preventDefault();
    catalogSubmit(form, async hash => {
      const values = formValues(form);
      const body = { name: values.name, description: values.description,
        ...(categories ? { parent_id: values.parent_id || null, sort_order: Number(values.sort_order), unpublished: !!values.unpublished }
          : { category_ids: new FormData(form).getAll('recommended'), parameter_ids:new FormData(form).getAll('parameter_ids'),
            category_rule_joint:!!values.category_rule_joint }),
        ...(entry ? { revision: entry.revision } : {}) };
      const result = await api('/api/taxonomy/' + kind + (entry ? '/' + entry.id : ''), { method: entry ? 'PUT' : 'POST', body });
      if (location.hash !== hash) return;
      if (onCreated) await onCreated(categories ? result.category : result.type);
      else await catalogNavigate(catalogPath(kind), categories ? 'Категория сохранена.' : 'Тип сохранён.');
    });
  } });
  const name = inputField('Название', 'name', entry?.name, { id: 'tax-name', required: true, maxLength: 200 });
  const similar = el('div', { class: 'tax-similar', 'aria-live': 'polite' });
  name.querySelector('input').addEventListener('input', event => {
    const query = event.target.value.trim();
    const found = query ? data[kind].filter(item => item.id !== entry?.id &&
      taxonomyMatches([item.name,...(item.aliases||[])].join(' '), query)).slice(0, 6) : [];
    similar.replaceChildren();
    if (found.length) similar.append(el('strong', {}, 'Похожие записи'), ...found.map(item => el('div', {}, item.path || item.name)));
  });
  form.append(name, similar);
  if (categories) {
    const excluded = new Set(entry ? [entry.id] : []);
    // The server returns the tree in depth-first order, parents before children.
    const parents = data.categories.filter(c => {
      if (excluded.has(c.parent_id)) excluded.add(c.id);
      return !excluded.has(c.id);
    });
    const parentField = catalogSelect('Родительская категория', 'parent_id', [['', 'Корневой уровень'], ...parents.map(c => [c.id, c.path])], entry?.parent_id || parent || '');
    const parentSelect = parentField.querySelector('select');
    const unpublished = el('input', { type: 'checkbox', name: 'unpublished', checked: !!entry?.unpublished,
      'aria-describedby': 'tax-publication-help tax-publication-inherited' });
    const inherited = el('p', { id: 'tax-publication-inherited', class: 'help', role: 'status' });
    function updatePublication() {
      const hiddenParent = parents.find(c => c.id === parentSelect.value)?.effectively_unpublished;
      inherited.hidden = !hiddenParent;
      inherited.textContent = !hiddenParent ? '' : unpublished.checked
        ? 'Категория также скрыта родителем. Она останется скрытой при публикации родительской ветки.'
        : 'Категория скрыта родителем. Отметьте флажок, чтобы оставить её скрытой и после публикации родительской ветки.';
    }
    parentSelect.addEventListener('change', updatePublication);
    unpublished.addEventListener('change', updatePublication);
    updatePublication();
    form.append(el('div', { class: 'fields' }, parentField,
      inputField('Порядок среди соседних категорий', 'sort_order', entry?.sort_order ?? 0, { type: 'number', required: true, min: 0, max: 2147483647 })),
      el('p', { class: 'help' }, 'Меньшие числа идут первыми. При одинаковом порядке категории сортируются по названию.'),
      el('fieldset', { class: 'tax-publication' }, el('legend', {}, 'Публикация на сайте'),
        el('label', { class: 'check' }, unpublished, 'Снять с публикации'),
        el('p', { id: 'tax-publication-help', class: 'help' }, 'Скрывает категорию и все её подкатегории на сайте. Данные каталога сохраняются.'), inherited));
  } else {
    const choices = data.categories.map(c => el('label', { class: 'check' },
      el('input', { type: 'checkbox', name: 'recommended', value: c.id, checked: entry?.category_ids.includes(c.id) || false }), c.path));
    form.append(el('fieldset', {}, el('legend', {}, 'Рекомендуемые категории'),
      choices.length ? taxonomySearch('Найти категорию', query => choices.forEach(choice => {
        choice.hidden = !taxonomyMatches(choice.textContent, query);
      })) : el('p', { class: 'muted' }, 'Категорий пока нет. Рекомендации можно добавить позже.'),
      el('div', { class: 'checklist' }, choices),
      el('label',{class:'check'},el('input',{type:'checkbox',name:'category_rule_joint',checked:!!entry?.category_rule_joint}),
        'Назначать все выбранные категории вместе при подтверждённом типе'),
      el('p', { class: 'help' }, 'Изменения рекомендаций не меняют уже сохранённые карточки.')));
    const parameters = data.parameters.map(p=>el('label',{class:'check'},
      el('input',{type:'checkbox',name:'parameter_ids',value:p.id,checked:entry?.parameter_ids.includes(p.id) || false}),
      p.name,p.unit?' · '+p.unit:''));
    form.append(el('details',{class:'pm-type-specs'},el('summary',{},'Набор характеристик'),
      el('p',{class:'help'},'Здесь все параметры общего справочника. Отмеченные входят в набор этого типа. При снятии отметки введённые значения в карточках сохраняются.'),
      taxonomySearch('Найти параметр', query=>parameters.forEach(item=>{item.hidden=!taxonomyMatches(item.textContent,query);})),
      el('div',{class:'checklist'},parameters)));
  }
  form.append(inputField('Описание', 'description', entry?.description, { tag: 'textarea', id: 'tax-description', maxLength: 2000 }),
    el('div', { class: 'actions' }, el('button', { class: 'catalog-write primary', type: 'submit' },
      onCreated ? 'Создать и выбрать' : 'Сохранить'), cancel));
  return form;
}

async function taxonomyPartBlock(part, actions) {
  const endpoint = '/api/taxonomy/parts/' + part.id;
  let [data, saved] = await Promise.all([api('/api/taxonomy'), api(endpoint)]);
  const host = el('div', { class: 'tax-assignment' });
  const block = section('Классификация запчасти', host, has('catalog.manage') ?
    el('button',{type:'button',onClick:()=>taxonomyDecision(block,[part],()=>!(host.dataset.dirty||host.dataset.reviewDirty) ||
      confirm('После операции карточка будет обновлена. Продолжить с несохранёнными изменениями классификации?'))},'Проверить типы и рубрики') : null);
  host.addEventListener('input',event=>{
    if(event.target.closest('.pm-tax-review')) host.dataset.reviewDirty='true';
  });
  host.addEventListener('click',event=>{
    if(event.target.closest('.pm-tax-review .tax-parent')) host.dataset.reviewDirty='true';
  });
  let typeId = saved.type_id, primary = saved.primary_id;
  const selected = new Set(saved.category_ids);
  actions.identityPaths=()=>saved.category_ids.map(id=>{
    const path=data.categories.find(c=>c.id===id)?.path;
    return path && path+(id===saved.primary_id && saved.category_ids.length>1?' · Основная':'');
  }).filter(Boolean);
  actions.reportTaxonomy=()=>{
    const count=saved.category_ids.length;
    actions.report('taxonomy',{value:!saved.type_id&&!count?'Пусто':(saved.type_id?'Тип':'Без типа')+' · рубрик '+count,filled:!!saved.type_id&&count>0,
      review:actions.taxDraft?'Проверить ИИ':saved.type_id&&!count?'Нет рубрики':count&&!saved.type_id?'Нет типа':null});
  };
  function render(runToReview=null) {
    delete host.dataset.reviewDirty;
    actions.reportTaxonomy();
    let syncReview=null;
    const paths = new Map(data.categories.map(c => [c.id, c.path]));
    const type = data.types.find(t => t.id === typeId);
    if (!has('catalog.manage')) {
      host.replaceChildren(el('p', {}, type?.name || 'Тип не выбран'),
        ...[...selected].map(id => el('div', {}, paths.get(id), id === primary ? ' · Основная' : '')));
      if (!selected.size) host.append('Категории не выбраны.');
      return;
    }
    const choices = el('div'), recommendations = el('div'), quick = el('div');
    const message = el('div', { class: 'help tax-review-message', role: 'status' });
    const save = el('button', { type: 'button', class: 'catalog-write primary', onClick: () => catalogSubmit(save, async hash => {
      const body = { type_id: typeId, category_ids: [...selected], primary_id: primary, revision: saved.revision, part_revision: part.revision };
      host.inert = true;
      try {
        saved = await api(endpoint, { method: 'PUT', body });
        delete host.dataset.dirty;
        actions.reportTaxonomy();
        actions.refreshSpecifications?.();
        if(actions.reloadContent) actions.reloadContent().catch(catalogError);
        if (location.hash === hash) message.textContent = 'Классификация сохранена.';
      } finally { host.inert = false; }
    }) }, 'Сохранить классификацию');
    function changed() { host.dataset.dirty = 'true'; syncReview?.(); message.textContent = 'Изменения классификации ещё не сохранены.'; }
    function add(id) { selected.add(id); refresh(); changed(); }
    function refresh() {
      choices.replaceChildren(...[...selected].map(id => el('div', { class: 'tax-row' }, el('span', {}, paths.get(id)),
        el('div', { class: 'actions' }, el('label', { class: 'check' }, el('input', {
          type: 'checkbox', checked: id === primary, onChange: e => { primary = e.target.checked ? id : null; refresh(); changed(); },
        }), 'Основная'), el('button', { type: 'button', onClick: () => {
          selected.delete(id); if (primary === id) primary = null; refresh(); changed();
        } }, 'Убрать')))));
      if (!selected.size) choices.append(el('p', { class: 'muted' }, 'Категории не выбраны.'));
      const suggested = data.types.find(t => t.id === typeId)?.category_ids.filter(id => !selected.has(id)) || [];
      recommendations.replaceChildren();
      if (suggested.length) recommendations.append(el('fieldset', {}, el('legend', {}, 'Рекомендуемые категории'),
        el('div', { class: 'actions' }, suggested.map(id => el('button', { type: 'button', onClick: () => add(id) }, '+ ', paths.get(id))))));
      filterOptions();
    }
    function create(kind) {
      if (quick.childElementCount && !confirm('Заменить открытую форму создания?')) return;
      save.hidden=false;syncReview=null;
      const cancel = el('button', { type: 'button', onClick: () => quick.replaceChildren() }, 'Отмена');
      const editor = taxonomyEditor(kind, data, null, null, async row => {
        data = await api('/api/taxonomy');
        if (kind === 'types') typeId = row.id; else selected.add(row.id);
        host.dataset.dirty = 'true';
        render();
        host.querySelector('[role=status]').textContent = 'Запись справочника создана. Сохраните классификацию для привязки к детали.';
      }, cancel);
      quick.replaceChildren(el('fieldset', {}, el('legend', {}, kind === 'types' ? 'Новый тип' : 'Новая категория'),
        el('p', { class: 'muted' }, 'Запись справочника создаётся сразу. Привязка сохраняется отдельно.'), editor));
      editor.querySelector('input').focus();
    }
    const typeField = catalogSelect('Тип запчасти', 'assignment_type', [['', 'Без типа'], ...data.types.map(t => [t.id, t.name])], typeId || '');
    const typeSelect = typeField.querySelector('select');
    if (data.types.length > 10) typeField.insertBefore(taxonomySearch('Поиск типа', query => {
      for (const option of typeSelect.options) option.hidden = !!option.value && !option.selected && !taxonomyMatches(option.text, query);
    }), typeSelect);
    typeSelect.onchange = event => { typeId = event.target.value || null; refresh(); changed(); };
    const categorySelect = el('select', { 'aria-label': 'Выбрать категорию', onChange: e => { if (e.target.value) add(e.target.value); } });
    const search = taxonomySearch('Поиск категории по пути', () => filterOptions());
    function filterOptions() {
      const available = data.categories.filter(c => !selected.has(c.id) && taxonomyMatches(c.path, search.value));
      categorySelect.replaceChildren(el('option', { value: '' }, available.length ? 'Добавить категорию…' : 'Нет подходящих категорий'),
        ...available.map(c => el('option', { value: c.id }, c.path)));
      categorySelect.disabled = !available.length;
    }
    actions.openReview=()=>quick.querySelector('.pm-tax-review')?.dataset.run;
    actions.classification = async (run,automatic=false) => {
      if (actions.openReview()===run.id) {
        actions.show('taxonomy');quick.scrollIntoView({block:'center'});return;
      }
      if (quick.childElementCount && !confirm('Заменить открытую форму?')) return;
      const pending=el('p',{class:'tax-editor muted',role:'status'},'Сверяем предложение с рубрикатором…');
      quick.replaceChildren(pending);
      if (!automatic) actions.show('taxonomy');
      try {
        const fresh=await api('/api/taxonomy?run_id='+run.id);
        if (!quick.contains(pending)) return;
        if ([...selected].some(id=>!fresh.categories.some(c=>c.id===id))) {
          throw Object.assign(new Error('Ветки объединены. Обновите карточку, чтобы увидеть актуальные привязки.'),{status:409});
        }
        data=fresh;
        render(run);
        if (!automatic) host.querySelector('.pm-tax-review')?.scrollIntoView({block:'center'});
      } catch (error) {
        quick.replaceChildren();
        catalogError(error);
      }
    };
    function showReview(run) {
      const result=run.result, review=data.review;
      const categoriesById=new Map(data.categories.map(category=>[category.id,category]));
      function currentPath(id) {
        const names=[];
        while(id) {
          const node=categoriesById.get(id);
          if (!node) return null;
          names.unshift(node.name);id=node.parent_id;
        }
        return names;
      }
      const form=el('form',{class:'tax-editor pm-tax-review'},el('h3',{},'Проверка классификации'));
      form.dataset.run=run.id;
      const changes=el('div'), rows=[], matches=[];
      const pathHosts=new Map();
      const alternatives=el('div',{class:'tax-alternative-list'});
      const alternativeSummary=el('summary');
      let alternativeCount=0;
      const apply=el('button',{type:'submit',class:'primary catalog-write'},'Применить и сохранить');
      const summary=el('p',{class:'help tax-total',role:'status'});
      const close=()=>{quick.replaceChildren();delete host.dataset.reviewDirty;save.hidden=false;syncReview=null;save.focus();};
      actions.closeReview=id=>{if(actions.openReview()===id) close();};
      const equal=(a,b)=>a.trim().toLowerCase()===b.trim().toLowerCase();
      const pathKey=taxonomyPathKey;
      const categoriesByPath=new Map(data.categories.map(category=>[pathKey(currentPath(category.id)),category]));
      function update() {
        for (const {id,check,hint,reason} of matches) {
          if (check.disabled!==selected.has(id)) check.checked=selected.has(id);
          check.disabled=selected.has(id);
          hint.textContent=check.disabled?'Уже выбрана':reason;
        }
        const checked=rows.filter(r=>r.check.checked);
        const picked=matches.filter(m=>m.check.checked&&(!m.alternative||!selected.has(m.id)));
        const currentIds=new Set([...selected,...picked.map(m=>m.id)]);
        const paths=checked.filter(r=>!r.isType).map(r=>pathKey(r.values()));
        const currentPaths=new Set([...currentIds].map(id=>currentPath(id)).filter(Boolean).map(pathKey));
        const duplicate=new Set(paths).size!==paths.length||paths.some(path=>currentPaths.has(path));
        const adding=paths.length;
        const pickedAlternatives=alternatives.querySelectorAll('input[type=checkbox]:checked:not(:disabled)').length;
        alternativeSummary.textContent='Другие рекомендованные рубрики · '+alternativeCount+(pickedAlternatives?' · Выбрано — '+pickedAlternatives:'');
        apply.disabled=adding>3||duplicate||!checked.length && !picked.length && !host.dataset.dirty;
        summary.textContent='Выбрано категорий из справочника — '+currentIds.size+(adding?' · Путей из формы — '+adding+' из 3':'')+
          (adding>3?'. Выберите не более трёх путей из формы.':duplicate?'. Уберите повторяющийся путь.':'');
      }
      syncReview=update;
      function option(isType,names,enabled,parents=[],exact=null,alias='',candidate=null) {
        const check=el('input',{type:'checkbox',checked:enabled});
        const hint=el('span',{class:'help'});
        const inputs=names.map((name,i)=>el('input',{value:name,required:true,maxLength:200,'aria-label':isType?'Тип':'Уровень '+(i+1)}));
        const values=()=>inputs.map(input=>{
          const value=input.value.trim();
          return isType?taxonomyTypeMatch(data.types,value)?.name||value:value;
        });
        const fields=el('div',{class:'pm-tax-path'},inputs);
        const caption=el('strong');
        const example=el('div',{class:'tax-candidate-path'});
        function change() {
          fields.hidden=!check.checked && !isType;
          inputs.forEach(input=>{input.disabled=!check.checked;});
          if (isType) {
            const existing=data.types.find(t=>t.id===typeId);
            const matched=taxonomyTypeMatch(data.types,inputs[0].value);
            caption.textContent='Тип';
            hint.textContent=(existing?'Сейчас — '+existing.name+'. ':'')+
              (matched?'Тип уже есть — '+matched.name:'Новый тип');
            example.textContent=alias?'Вариант названия из предложения ИИ — '+alias:'';
          } else {
            let parent=null, matched=0;
            for (const name of values()) {
              const found=data.categories.find(c=>c.parent_id===parent && equal(c.name,name));
              if (!found) break;
              matched++;parent=found.id;
            }
            caption.textContent=candidate?values().join(' / '):matched<names.length?'Создать новую ветку':'Использовать путь';
            hint.textContent=matched<names.length?'Новых уровней — '+(names.length-matched):'Ветка уже есть';
            example.textContent=candidate||check.checked?'':values().join(' / ');
            if(candidate) check.setAttribute('aria-label','Выбрать рубрику '+values().join(' / '));
          }
          update();
        }
        rows.push({isType,check,values});
        check.onchange=()=>{
          if (exact && check.checked) {
            const match=matches.find(m=>m.id===exact);
            if (match && !match.check.disabled) match.check.checked=false;
          }
          change();
        };
        inputs.forEach(input=>{input.oninput=change;});
        const row=el('div',{class:'pm-tax-option'},el('label',{class:'check'},check,caption,hint),example,fields);
        if(candidate?.note) row.append(candidate.note);
        for (const parent of parents) {
          const next=[...currentPath(parent.id),...names.slice(parent.length)];
          row.append(el('button',{type:'button',class:'tax-parent',onClick:()=>{
            for (const [i,name] of next.entries()) inputs[i].value=name;
            check.checked=true;change();inputs[parent.length].focus();
          }},'Использовать ветку «',parent.path,'»'));
        }
        (candidate?.container||form).append(exact ? el('details',{class:'tax-path-edit'},el('summary',{},review.paths.length===1?'Изменить предложенный путь':'Изменить путь · '+names.join(' / ')),row) : row);
        if(!isType&&!pathHosts.has(pathKey(names))) pathHosts.set(pathKey(names),row);
        change();
      }
      if (result.part_type.trim()) {
        const match=taxonomyTypeMatch(data.types,result.part_type);
        const alias=match&&!equal(match.name,result.part_type)?result.part_type:'';
        const name=match?.name||data.types.find(t=>t.id===result.type_anchor?.id)?.name||result.part_type;
        option(true,[name],!typeId&&!alias,[],null,alias);
      }
      if (review.matches.length) {
        const list=el('fieldset',{class:'tax-matches'},el('legend',{},'Категории в рубрикаторе'),
          el('p',{class:'help'},'Можно выбрать несколько путей. Похожие названия требуют проверки.'));
        for (const match of review.matches) {
          const check=el('input',{type:'checkbox',checked:match.exact,onChange:update});
          const hint=el('span',{class:'help'});
          matches.push({...match,check,hint});
          const matchRow=el('div',{},el('label',{class:'check'},check,el('span',{},match.path),hint));
          pathHosts.set(pathKey(currentPath(match.id)),matchRow);
          list.append(matchRow);
        }
        form.append(list);
      }
      for (const path of review.paths) {
        const ambiguous=path.similar || path.parents.length || review.matches.some(m=>!m.exact);
        option(false,path.names,!path.exact && !ambiguous,path.parents,path.exact);
      }
      function recommendedOption(entry) {
        const path=entry.path,key=pathKey(path);
        const existing=categoriesById.get(entry.project.find(item=>item.category_id)?.category_id)||categoriesByPath.get(key);
        const existingPath=existing&&currentPath(existing.id);
        const directHost=pathHosts.get(key);
        const host=directHost||(existingPath&&pathHosts.get(pathKey(existingPath)));
        const note=taxonomyRecommendationEvidence(entry,directHost?path:existingPath||path);
        if(host) {
          host.append(note);
          return;
        }
        alternativeCount++;
        if(existing) {
          const check=el('input',{type:'checkbox',checked:selected.has(existing.id),disabled:selected.has(existing.id),onChange:update});
          const hint=el('span',{class:'help'});
          matches.push({id:existing.id,path:existing.path,reason:'Ветка уже есть',check,hint,alternative:true});
          const matchRow=el('div',{},el('label',{class:'check'},check,el('span',{},existing.path),hint),note);
          alternatives.append(matchRow);
          pathHosts.set(pathKey(existingPath),matchRow);
          pathHosts.set(key,matchRow);
        } else if(path.length<=10) {
          option(false,path,false,[],null,'',{container:alternatives,note});
        } else alternatives.append(el('div',{class:'pm-tax-option'},el('strong',{},path.join(' / ')),note,
          el('p',{class:'help'},'Путь длиннее 10 уровней. Для выбора воспользуйтесь групповым согласованием.')));
      }
      const captured=Array.isArray(result.snapshot_context)?result.snapshot_context:[];
      for(const entry of taxonomyRecommendationEntries([],review.recommended_paths,review.external_references,captured)) recommendedOption(entry);
      if(alternativeCount) form.append(el('details',{class:'tax-evidence tax-recommendation-alternatives',open:!review.paths.length&&!review.matches.length},
        alternativeSummary,
        el('p',{class:'help'},'Выберите и при необходимости исправьте подходящие пути.'),alternatives));
      if (result.partial) form.append(el('p',{class:'help'},'ИИ получил часть справочника. Совпадения проверены по всему дереву.'));
      form.append(changes);
      if (result.uncertainty || result.sources.length) form.append(el('details',{class:'tax-evidence'},
        el('summary',{},result.sources.length?'Комментарий ИИ и источники · '+result.sources.length:'Комментарий ИИ'),
        result.uncertainty?el('p',{class:'notice'},result.uncertainty):null,
        result.sources.map(s=>el('p',{},sourceLink(s),' · ',s.findings))));
      function showChanges() {
        changes.replaceChildren();
        for (const change of result.changes||[]) {
          const {node,parent,name,reason}=change;
          const existing=data.categories.find(c=>c.id===node.id);
          if (!existing || (existing.classification_revision ?? existing.revision)!==node.revision ||
            JSON.stringify(currentPath(node.id))!==JSON.stringify(node.names) ||
            JSON.stringify(currentPath(parent?.id))!==JSON.stringify(parent?.names||[])) continue;
          const next=[...(parent?.names||[]),name].join(' / ');
          const button=el('button',{type:'button',onClick:()=>{
            if (!confirm('Изменить общую ветку для всех запчастей? Отметки предложения обновятся.\n'+existing.path+' → '+next+'\nВсе привязки сохранятся.')) return;
            catalogSubmit(button,async()=>{
              host.inert=true;
              try {
                await api('/api/taxonomy/categories/'+node.id,{method:'PUT',body:{name,parent_id:parent?.id||null,
                  description:existing.description,sort_order:existing.sort_order,revision:existing.revision,
                  expected_path:node.names,expected_parent:parent?.names||[]}});
                data=await api('/api/taxonomy?run_id='+run.id);
                render(run);
                host.querySelector('.tax-review-message').textContent='Общая ветка изменена. Проверьте выбор для этой детали.';
              } finally {host.inert=false;}
            });
          }},'Изменить общую ветку');
          changes.append(el('div',{class:'notice'},el('strong',{},existing.path,' → ',next),el('p',{},reason),button));
        }
      }
      showChanges();
      if (!rows.length && !matches.length) form.append(el('p',{},'ИИ не предложил тип или рубрики. Используйте ручной выбор.'));
      update();
      form.append(summary,el('div',{class:'actions'},apply,el('button',{type:'button',onClick:close},'Закрыть без сохранения')));
      form.onsubmit=e=>{
        e.preventDefault();
        const picked=rows.filter(r=>r.check.checked);
        const existing_ids=matches.filter(m=>m.check.checked&&(!m.alternative||!selected.has(m.id))).map(m=>m.id);
        if (apply.disabled) return;
        const proposal=picked.length || existing_ids.length ? {run_id:run.id,brand_revision:part.brand_revision,
          review_token:review.token,existing_ids,
          type_name:picked.find(r=>r.isType)?.values()[0],paths:picked.filter(r=>!r.isType).map(r=>r.values())} : undefined;
        const body={type_id:typeId,category_ids:[...selected],primary_id:primary,
          revision:saved.revision,part_revision:part.revision,proposal};
        catalogSubmit(form,async()=>{
          host.inert=true;
          try {
            saved=await api(endpoint,{method:'PUT',body});
            actions.taxDraft=null;
            typeId=saved.type_id;primary=saved.primary_id;selected.clear();
            saved.category_ids.forEach(id=>selected.add(id));
            delete host.dataset.dirty;
            data=await api('/api/taxonomy');
            render();
            actions.refreshSpecifications?.();
            if(actions.reloadContent) actions.reloadContent().catch(catalogError);
            host.querySelector('[role=status]').textContent='Классификация сохранена.';
          } finally {host.inert=false;}
        });
      };
      save.hidden=true;
      quick.replaceChildren(form);
    }
    host.replaceChildren(el('div', { class: 'tax-picker' }, typeField, el('button', { type: 'button', onClick: () => create('types') }, '+ Создать тип')),
      el('h3', {}, 'Категории'), choices, recommendations,
      el('div', { class: 'tax-picker' }, el('div', { class: 'field' }, search, categorySelect),
        el('button', { type: 'button', onClick: () => create('categories') }, '+ Создать категорию')),
      quick, el('div', { class: 'actions' }, save, message));
    refresh();
    if (runToReview) showReview(runToReview);
  }
  render();
  return block;
}
