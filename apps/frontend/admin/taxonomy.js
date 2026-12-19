'use strict';

function taxonomyFilters(data, params) {
  return el('div', { class: 'fields tax-fields' },
    catalogSelect('Тип запчасти', 'type_id', [['', 'Все типы'], ...data.types.map(t => [t.id, t.name])], params.get('type_id')),
    catalogSelect('Категория и её подкатегории', 'category_id', [['', 'Все категории'], ...data.categories.map(c => [c.id, c.path])], params.get('category_id')),
    catalogSelect('Заполнение', 'classification', [['', 'Все запчасти'], ['none', 'Без типа и категорий'],
      ['no_type', 'Без типа'], ['no_categories', 'Без категорий']], params.get('classification')));
}

function taxonomyMatches(value, query) {
  const text = value.toLowerCase();
  return query.toLowerCase().trim().split(/\s+/).every(word => text.includes(word));
}

function taxonomySearch(label, onChange) {
  return el('input', { type: 'search', placeholder: label, 'aria-label': label, onInput: e => onChange(e.target.value) });
}

async function taxonomyDirectory({ kind, id, params }) {
  const data = await api('/api/taxonomy');
  const categories = kind === 'categories', manage = has('catalog.manage');
  const title = categories ? 'Категории' : 'Типы запчастей';
  const add = categories ? 'Создать категорию' : 'Создать тип';
  const listPath = catalogPath(kind);
  if (id) {
    if (!manage) throw new Error('Нет разрешения на редактирование каталога.');
    const entry = data[kind].find(item => item.id === id);
    if (!entry && id !== 'new') throw new Error('Запись не найдена.');
    return section(entry ? 'Изменить · ' + (entry.path || entry.name) : add,
      taxonomyEditor(kind, data, entry, params.get('parent_id'), null, catalogLink('Отмена', listPath)));
  }
  const results = el('div', { class: 'tax-list' });
  const paths = new Map(data.categories.map(c => [c.id, c.path]));
  function render(query) {
    const items = data[kind].filter(item => taxonomyMatches(item.path || item.name, query));
    results.replaceChildren(...items.map(item => {
      const url = catalogPath(kind, item.id);
      const filter = new URLSearchParams({ [categories ? 'category_id' : 'type_id']: item.id });
      const name = query.trim() && categories ? item.path : item.name;
      const label = el('div', { class: 'tax-label' },
        categories && !query.trim() && item.depth ? el('span', { class: 'tax-branch', 'aria-hidden': 'true' }, '↳ ') : null,
        manage ? catalogLink(name, url) : el('strong', {}, name),
        item.description ? el('div', { class: 'muted' }, item.description) : null,
        categories ? el('div', { class: 'help' }, 'Порядок: ', item.sort_order)
          : el('div', { class: 'help' }, item.category_ids.length ? item.category_ids.map(key => paths.get(key)).join(' · ') : 'Без рекомендаций'));
      if (categories && !query.trim()) label.style.paddingInlineStart = Math.min(item.depth, 8) * 0.9 + 'rem';
      return el('div', { class: 'tax-row' }, label, el('div', { class: 'actions' },
        catalogLink('Запчасти', catalogPath('parts', '', filter)),
        manage && categories ? catalogLink('+ Подкатегория', catalogPath(kind, 'new', new URLSearchParams({ parent_id: item.id }))) : null,
        manage ? catalogLink('Изменить', url) : null));
    }));
    if (!items.length) results.append(el('p', { class: 'muted' }, query ? 'Ничего не найдено.' : 'Справочник пока пуст.'));
  }
  render('');
  return section(title, el('div', {}, el('p', { class: 'muted' }, categories
    ? 'Перенос категории меняет путь всей ветки. Привязки запчастей сохраняются.'
    : 'Тип определяет характеристики детали. Рекомендованные категории сотрудник выбирает при заполнении карточки.'),
    taxonomySearch(categories ? 'Поиск по названию и пути' : 'Поиск по названию типа', render), results),
    manage ? catalogLink(add, catalogPath(kind, 'new'), { class: 'catalog-action-link primary' }) : null);
}

// The same form is used on directory pages and inside a part card.
function taxonomyEditor(kind, data, entry, parent, onCreated, cancel) {
  const categories = kind === 'categories';
  const form = el('form', { class: 'tax-editor', onSubmit: event => {
    event.preventDefault();
    catalogSubmit(form, async hash => {
      const values = formValues(form);
      const body = { name: values.name, description: values.description,
        ...(categories ? { parent_id: values.parent_id || null, sort_order: Number(values.sort_order) }
          : { category_ids: new FormData(form).getAll('recommended'), parameter_ids:new FormData(form).getAll('parameter_ids') }),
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
    const found = query ? data[kind].filter(item => item.id !== entry?.id && taxonomyMatches(item.name, query)).slice(0, 6) : [];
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
    form.append(el('div', { class: 'fields' },
      catalogSelect('Родительская категория', 'parent_id', [['', 'Корневой уровень'], ...parents.map(c => [c.id, c.path])], entry?.parent_id || parent || ''),
      inputField('Порядок среди соседних категорий', 'sort_order', entry?.sort_order ?? 0, { type: 'number', required: true, min: 0, max: 2147483647 })),
      el('p', { class: 'help' }, 'Меньшие числа идут первыми. При одинаковом порядке категории сортируются по названию.'));
  } else {
    const choices = data.categories.map(c => el('label', { class: 'check' },
      el('input', { type: 'checkbox', name: 'recommended', value: c.id, checked: entry?.category_ids.includes(c.id) || false }), c.path));
    form.append(el('fieldset', {}, el('legend', {}, 'Рекомендуемые категории'),
      choices.length ? taxonomySearch('Найти категорию', query => choices.forEach(choice => {
        choice.hidden = !taxonomyMatches(choice.textContent, query);
      })) : el('p', { class: 'muted' }, 'Категорий пока нет. Рекомендации можно добавить позже.'),
      el('div', { class: 'checklist' }, choices),
      el('p', { class: 'help' }, 'Изменения рекомендаций не меняют уже сохранённые карточки.')));
    const parameters = data.parameters.map(p=>el('label',{class:'check'},
      el('input',{type:'checkbox',name:'parameter_ids',value:p.id,checked:entry?.parameter_ids.includes(p.id) || false}),
      p.name,p.unit?' · '+p.unit:''));
    form.append(el('details',{class:'pm-type-specs'},el('summary',{},'Набор характеристик'),
      el('p',{class:'help'},'Отметьте поля для этого типа. При снятии отметки введённые значения в карточках сохраняются.'),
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
  const block = section('Классификация запчасти', host);
  let typeId = saved.type_id, primary = saved.primary_id;
  const selected = new Set(saved.category_ids);
  actions.identityPaths=()=>saved.category_ids.map(id=>{
    const path=data.categories.find(c=>c.id===id)?.path;
    return path && path+(id===saved.primary_id && saved.category_ids.length>1?' · Основная':'');
  }).filter(Boolean);
  function render() {
    const paths = new Map(data.categories.map(c => [c.id, c.path]));
    const type = data.types.find(t => t.id === typeId);
    if (!has('catalog.manage')) {
      host.replaceChildren(el('p', {}, type?.name || 'Тип не выбран'),
        ...[...selected].map(id => el('div', {}, paths.get(id), id === primary ? ' · Основная' : '')));
      if (!selected.size) host.append('Категории не выбраны.');
      return;
    }
    const choices = el('div'), recommendations = el('div'), quick = el('div');
    const message = el('div', { class: 'help', role: 'status' });
    const save = el('button', { type: 'button', class: 'catalog-write primary', onClick: () => catalogSubmit(save, async hash => {
      const body = { type_id: typeId, category_ids: [...selected], primary_id: primary, revision: saved.revision, part_revision: part.revision };
      host.inert = true;
      try {
        saved = await api(endpoint, { method: 'PUT', body });
        delete host.dataset.dirty;
        actions.refreshSpecifications?.();
        if (location.hash === hash) message.textContent = 'Классификация сохранена.';
      } finally { host.inert = false; }
    }) }, 'Сохранить классификацию');
    function changed() { host.dataset.dirty = 'true'; message.textContent = 'Изменения классификации ещё не сохранены.'; }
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
      save.hidden=false;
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
    actions.classification = (run,automatic=false) => {
      if (quick.querySelector('.pm-tax-review')?.dataset.run===run.id) {
        actions.show('taxonomy');quick.scrollIntoView({block:'center'});return;
      }
      if (quick.childElementCount && !confirm('Заменить открытую форму создания?')) return;
      const result=run.result;
      function currentPath(id) {
        const names=[];
        while(id) {
          const node=data.categories.find(c=>c.id===id);
          if (!node) return null;
          names.unshift(node.name);id=node.parent_id;
        }
        return names;
      }
      const form=el('form',{class:'tax-editor pm-tax-review'},el('h3',{},'Проверка классификации'),
        el('p',{class:'help'},'Исправьте названия и снимите лишние отметки. Новые уровни появятся в общем справочнике. К детали добавятся только конечные рубрики.'),
        result.uncertainty?el('p',{class:'notice'},result.uncertainty):null,
        el('details',{},el('summary',{},'Источники · ',result.sources.length),
          result.sources.map(s=>el('p',{},sourceLink(s),' · ',s.findings))));
      const equal=(a,b)=>a.trim().toLowerCase()===b.trim().toLowerCase();
      form.dataset.run=run.id;
      if (result.partial) form.append(el('p',{class:'help'},'ИИ получил часть справочника. Совпадения проверены по всему дереву.'));
      const changes=el('div');
      form.append(changes);
      const rows=[];
      const apply=el('button',{type:'submit',class:'primary catalog-write'},'Применить и сохранить');
      const close=()=>{quick.replaceChildren();save.hidden=false;};
      function option(isType,names,anchor=null) {
        const label=isType?'Тип':'Ветка';
        const check=el('input',{type:'checkbox',checked:!isType || !typeId});
        const hint=el('span',{class:'help'});
        const inputs=names.map((name,i)=>el('input',{value:name,required:true,maxLength:200,'aria-label':isType?'Тип':'Уровень '+(i+1)}));
        const values=()=>inputs.map(input=>input.value.trim());
        function update() {
          inputs.forEach(input=>{input.disabled=!check.checked;});
          if (isType) {
            const existing=data.types.find(t=>t.id===typeId);
            hint.textContent=(existing?'Сейчас — '+existing.name+'. ':'')+
              (data.types.some(t=>equal(t.name,inputs[0].value))?'Тип уже есть':'Новый тип');
          } else {
            let parent=null, matched=0;
            for (const name of values()) {
              const found=data.categories.find(c=>c.parent_id===parent && equal(c.name,name));
              if (!found) break;
              matched++;parent=found.id;
            }
            hint.textContent=matched<names.length?'Новых уровней в пути — '+(names.length-matched):
              selected.has(parent)?'Уже выбрано':'Ветка уже есть';
          }
          apply.disabled=!rows.some(r=>r.check.checked);
        }
        function rebase() {
          if (!anchor) return;
          const now=currentPath(anchor.id);
          if (!now || JSON.stringify(now)===JSON.stringify(anchor.names)) return;
          const suffix=values().slice(anchor.names.length);
          const fields=inputs[0].parentNode;
          const next=[...now,...suffix].map((value,i)=>el('input',{value,required:true,maxLength:200,
            'aria-label':'Уровень '+(i+1),disabled:!check.checked,onInput:update}));
          inputs.splice(0,inputs.length,...next);
          fields.replaceChildren(...next);
          names=[...now,...suffix];
          anchor={id:anchor.id,names:now};
          update();
        }
        rows.push({isType,check,values,rebase,anchor:()=>anchor});
        check.onchange=update;
        inputs.forEach(input=>{input.oninput=update;});
        form.append(el('div',{class:'pm-tax-option'},el('label',{class:'check'},check,label,hint),
          el('div',{class:'pm-tax-path'},inputs)));
        rebase();update();
      }
      if (result.part_type.trim()) option(true,[data.types.find(t=>t.id===result.type_anchor?.id)?.name||result.part_type]);
      result.category_paths.forEach((path,i)=>option(false,path,result.anchors?.[i]));
      function showChanges() {
        changes.replaceChildren();
        for (const change of result.changes||[]) {
          const {node,parent,name,reason}=change;
          const existing=data.categories.find(c=>c.id===node.id);
          if (!existing || existing.revision!==node.revision ||
            JSON.stringify(currentPath(node.id))!==JSON.stringify(node.names) ||
            JSON.stringify(currentPath(parent?.id))!==JSON.stringify(parent?.names||[])) continue;
          const next=[...(parent?.names||[]),name].join(' / ');
          const button=el('button',{type:'button',onClick:()=>{
            if (!confirm('Изменить общую ветку для всех запчастей?\n'+existing.path+' → '+next+'\nВсе привязки сохранятся.')) return;
            catalogSubmit(button,async()=>{
              host.inert=true;
              try {
                await api('/api/taxonomy/categories/'+node.id,{method:'PUT',body:{name,parent_id:parent?.id||null,
                  description:existing.description,sort_order:existing.sort_order,revision:node.revision,
                  expected_path:node.names,expected_parent:parent?.names||[]}});
                data=await api('/api/taxonomy');
                for (const c of data.categories) paths.set(c.id,c.path);
                rows.forEach(r=>r.rebase());
                showChanges();refresh();
                message.textContent='Общая ветка изменена. Проверьте выбор для этой детали.';
              } finally {host.inert=false;}
            });
          }},'Изменить общую ветку');
          changes.append(el('div',{class:'notice'},el('strong',{},existing.path,' → ',next),el('p',{},reason),button));
        }
      }
      showChanges();
      if (!rows.length) form.append(el('p',{},'ИИ не предложил тип или рубрики. Используйте ручной выбор.'));
      apply.disabled=!rows.some(r=>r.check.checked);
      form.append(el('div',{class:'actions'},apply,el('button',{type:'button',onClick:close},'Отмена')));
      form.onsubmit=e=>{
        e.preventDefault();
        const picked=rows.filter(r=>r.check.checked);
        if (!picked.length) return;
        const proposal={run_id:run.id,brand_revision:part.brand_revision,
          anchors:picked.map(r=>r.anchor()).filter(Boolean),
          type_name:picked.find(r=>r.isType)?.values()[0],paths:picked.filter(r=>!r.isType).map(r=>r.values())};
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
            host.querySelector('[role=status]').textContent='Классификация сохранена.';
          } finally {host.inert=false;}
        });
      };
      save.hidden=true;
      quick.replaceChildren(form);
      if (!automatic) {actions.show('taxonomy');form.scrollIntoView({block:'center'});}
    };
    host.replaceChildren(el('div', { class: 'tax-picker' }, typeField, el('button', { type: 'button', onClick: () => create('types') }, '+ Создать тип')),
      el('h3', {}, 'Категории'), choices, recommendations,
      el('div', { class: 'tax-picker' }, el('div', { class: 'field' }, search, categorySelect),
        el('button', { type: 'button', onClick: () => create('categories') }, '+ Создать категорию')),
      quick, el('div', { class: 'actions' }, save, message));
    refresh();
  }
  render();
  return block;
}
