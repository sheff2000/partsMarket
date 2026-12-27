'use strict';

// Keep the value editor mounted while research history refreshes.
function specificationBlock(part,actions) {
  const endpoint = '/api/specifications/parts/'+part.id;
  const manage = has('catalog.manage');
  const count = el('span'), researchState = el('span'), launch = el('span'), proposals = el('div');
  const saved=el('div',{class:'fit-tables'}), editor=el('dialog',{class:'pm-spec-editor fit-editor','aria-labelledby':'spec-title'});
  const status=el('div',{class:'pm-feedback',role:'status'});
  const button=(label,click,cls='')=>el('button',{type:'button',class:cls,onClick:click},label);
  const normalize=v=>v.trim().replace(/\s+/g,' ').toLowerCase();
  const label=p=>p.name+(p.unit?' · '+p.unit:'');
  const display=(row,p)=>row.state==='absent'?'Отсутствует':row.state==='na'?'Не применимо':[row.value,p.unit].filter(Boolean).join(' ');
  const panel=el('section',{class:'panel pm-spec-panel pm-specifications'},
    el('h2',{},'Идентификация и характеристики',count,researchState),
    el('div',{class:'actions'},launch,manage?button('+ Параметр',()=>edit()):null),status,editor,saved,proposals);
  let data, version=0, search, deferred=false, showMissing=false;
  const current=id=>data.values.find(v=>v.parameter_id===id);
  const sourceFor=ref=>data.sources.find(s=>s.id===ref.id);
  function parameterFor(name) {
    const key=normalize(name).replaceAll('ё','е');
    const canonical=data.parameters.find(p=>normalize(p.name).replaceAll('ё','е')===key);
    if(canonical) return canonical;
    const matches=data.parameters.filter(p=>[...(p.global_aliases||[]),...(p.aliases||[])]
      .some(alias=>normalize(alias).replaceAll('ё','е')===key));
    return matches.length===1?matches[0]:undefined;
  }
  function evidence(links) {
    if(!links.length) return '—';
    const sites=new Set(links.map(s=>new URL(s.url).hostname.replace(/^www\./,'')));
    const item=s=>el('details',{},el('summary',{},s.source_name),sourceLink({...s,source_name:new URL(s.url).hostname}),
      s.stale || s.decision==='rejected'?el('small',{},s.stale?'Данные изменились':'Источник отклонён'):null,
      s.original_name?el('small',{},s.original_name):null,el('small',{},s.findings));
    return el('div',{},item(links[0]),links.length>1?
      el('details',{},el('summary',{},'Ещё · ',links.length-1,' · Сайтов ',sites.size),links.slice(1).map(item)):null);
  }
  function focusRow(id) {
    const row=[...saved.querySelectorAll('[data-parameter]')].find(r=>r.dataset.parameter===id);
    row?.querySelector('.fit-edit')?.focus({preventScroll:true});
    row?.scrollIntoView({block:'nearest'});
  }
  function render() {
    if(!data) return;
    if(editor.open) {deferred=true;return;}
    const columns=['Поле','Значение','Источник','Проверка','Действие'];
    if(!manage) columns.pop();
    const grid=el('table',{class:'fit-table spec-grid','aria-label':'Идентификация и характеристики'},
      el('thead',{},el('tr',{},columns.map(title=>el('th',{scope:'col'},title)))));
    const group=title=>grid.append(el('tbody',{},el('tr',{},el('th',{colSpan:columns.length,class:'spec-section'},title))));
    function line(name,value,source,state,editLabel,open,id,quick) {
      const tools=el('div',{class:'fit-choice'});
      if(manage && open) {
        const change=button(editLabel,open,'fit-edit');
        change.setAttribute('aria-label',editLabel+' · '+name);
        if(quick) tools.append(quick);
        tools.append(change);
      }
      const cells=[name,value||'—',source,state,tools];
      const row=el('tr',{class:'fit-row'},columns.map((title,i)=>el('td',{'data-label':title,
        class:i===4&&!open?'fit-empty':''},cells[i])));
      if(id) row.dataset.parameter=id;
      grid.append(el('tbody',{},row));
    }
    const badge=(text,cls='')=>el('span',{class:'pm-state '+cls},text);
    const primary=part.numbers.find(n=>n.is_primary);
    const variants=part.numbers.filter(n=>!n.is_primary).map(n=>n.number);
    group('Основная идентификация');
    function base(name,value,field) {
      line(name,value,'Каталог',value?'Сохранено':'Нет данных',value?'Изменить':'Указать',()=>actions.openField('base',field));
    }
    base('Бренд',part.brand_name,'brand_id');
    base('Артикул',primary.number,'number');
    line('Номер для поиска',primary.search_key,'Из артикула','Автоматически');
    if(variants.length) base('Варианты номера',variants.join(' · '),'variants');
    base('Рабочее название',part.name,'name');
    for(const lang of ['ru','uk']) {
      const t=actions.identityText(lang);
      line(lang==='ru'?'Название · RU':'Название · UA',t?.name,t?evidence(t.sources.map(sourceFor).filter(Boolean)):'Тексты',
        !t?.name?'Нет данных':t.generated?badge('Готово · авто','ready'):t.stale?badge('Сверить','stale'):
          t.reviewed_by?badge('Подтверждено','ready'):badge('Черновик','draft'),
        t?.generated?'Открыть':t?.name?'Изменить':'Указать',
        ()=>{if(actions.editLanguage(lang)) actions.openField('content',t?.generated?undefined:'name');});
    }
    const paths=actions.identityPaths();
    for(const [name,value] of [['Тип детали',data.type?.name],['Категории',paths.length?paths.map(path=>el('div',{},path)):null]]) {
      line(name,value,'Классификация',value?'Сохранено':'Нет данных',value?'Изменить':'Выбрать',()=>actions.openField('taxonomy'));
    }
    const values=data.values.filter(v=>v.state!=='unknown');
    count.textContent=values.length?' · Сохранено '+values.length:'';
    const groups=new Map();
    function collect(name,p) {
      const key=normalize(name);
      if(!groups.has(key)) groups.set(key,{name,p,options:new Map()});
      return groups.get(key);
    }
    for(const p of data.parameters) {
      const row=current(p.id);
      if(row && row.state!=='unknown') {
        const g=collect(p.name,p);
        g.row=row;
        g.options.set(row.state==='known'?normalize(display(row,p)):'',{value:display(row,p),row});
      } else if(p.recommended || p.identification) collect(p.name,p);
    }
    for(const a of search?.attributes||[]) {
      const p=parameterFor(a.parameter);
      const g=collect(p?.name||a.parameter,p);
      const value=display(a,a),key=normalize(value);
      if(!g.options.has(key)) g.options.set(key,{value,proposal:{...a,source_urls:[]}});
      const option=g.options.get(key);
      if(option.proposal) option.proposal.source_urls=[...new Set([...option.proposal.source_urls,...a.source_urls])];
      else option.extra=[...new Set([...(option.extra||[]),...a.source_urls])];
    }
    const verified=values.filter(row=>row.reviewed_by&&!row.stale).length;
    const pending=actions.specReview?[...groups.values()].filter(g=>g.options.size && (!g.row?.reviewed_by || g.row.stale || g.options.size>1)).length
      :values.length-verified;
    actions.report('specifications',{value:'Проверено · '+verified,filled:verified>0,
      review:pending?'Проверить · '+pending:actions.specReview?'Сверить выдачу':null});
    function draw({name,p,options,row:stored}) {
      const conflict=options.size>1;
      if(!options.size) line(name,'—',p.identification?'Поиск по артикулу':'Набор типа','Нет данных','Указать',()=>edit(p.id),p.id);
      for(const {value,row,proposal,extra} of options.values()) {
        const refs=row?row.sources.map(sourceFor).filter(Boolean):
          proposal.source_urls.map(url=>data.sources.find(s=>s.url===url)||search.sources.find(s=>s.url===url)).filter(Boolean);
        const additional=(extra||[]).filter(url=>!refs.some(s=>s.url===url))
          .map(url=>data.sources.find(s=>s.url===url)||search.sources.find(s=>s.url===url)).filter(Boolean);
        const sources=additional.length?el('div',{},evidence(refs),el('details',{},
          el('summary',{},'Найдено ещё · ',additional.length),el('small',{},'Не привязаны к значению'),evidence(additional))):evidence(refs);
        const verified=row?.reviewed_by && !row.stale;
        const state=conflict?badge('Расхождение','stale'):row?.stale?badge('Сверить','stale'):
          verified?badge('Подтверждено','ready'):row?badge('Черновик','draft'):badge(p?'Предложение':'Новый параметр','review');
        const detail=row?(row.reviewer||row.author)+' · '+date(row.updated_at):'Поиск ИИ';
        state.title=detail;
        const error=el('div',{role:'alert',class:'fit-error'});
        let quick;
        if(manage && row && !verified && !conflict && !row.stale && row.sources.length && row.sources.length===refs.length) {
          quick=button('Подтвердить',()=>save(quick,{part_revision:part.revision,brand_revision:part.brand_revision,
            revision:row.revision,parameter_id:p.id,parameter_revision:p.revision,state:row.state,value:row.value||'',note:row.note,sources:row.sources,finish:true},error),
            'fit-approve catalog-write');
          quick.setAttribute('aria-label','Подтвердить · '+name+' · '+value);
        }
        line(name,el('div',{},el('strong',{},value),row?.note?el('small',{},row.note):null,
          conflict?el('small',{},row?(verified?'Подтверждено ранее':'Сохранено'):'Предложение ИИ'):null,error),
          sources,state,proposal?(stored?'Выбрать':'Проверить'):'Изменить',()=>edit(p?.id,proposal),p?.id,quick);
      }
    }
    const ordered=[...groups.values()].sort((a,b)=>(a.p?.sort_order??Number.MAX_SAFE_INTEGER)-(b.p?.sort_order??Number.MAX_SAFE_INTEGER)||
      Number(!a.options.size)-Number(!b.options.size)||a.name.localeCompare(b.name,'ru'));
    const identity=ordered.filter(g=>g.p?.identification);
    const empty=identity.filter(g=>!g.options.size);
    for(const g of identity.filter(g=>g.options.size)) draw(g);
    if(empty.length) {
      const toggle=button((showMissing?'Скрыть':'Показать')+' незаполненные поля · '+empty.length,()=>{
        showMissing=!showMissing;render();saved.querySelector('.spec-missing').focus({preventScroll:true});
      },'fit-more spec-missing');
      toggle.setAttribute('aria-expanded',String(showMissing));
      grid.append(el('tbody',{},el('tr',{},el('td',{colSpan:columns.length},toggle))));
      if(showMissing) for(const g of empty) draw(g);
    }
    const technical=ordered.filter(g=>!g.p?.identification);
    group('Характеристики'+(technical.length?' · '+technical.length:''));
    for(const g of technical) draw(g);
    saved.replaceChildren(grid);
    if(!technical.length) saved.append(el('p',{class:'help'},'Характеристик пока нет. Запустите поиск или добавьте параметр вручную.'));
  }
  actions.refreshIdentity=render;
  function showSearch(result) {
    search=result;
    render();
  }
  function save(host,body,error) {
    catalogSubmit(host,async()=>{
      host.inert=true;
      try {
        data=await api(endpoint,{method:'PUT',body});
        version++;
        if(editor.open) { editor.close();editor.replaceChildren(); }
        render();
        status.textContent=body.state==='unknown'?'Значение очищено.':body.finish?'Значение подтверждено.':'Черновик сохранён.';
        focusRow(body.parameter_id||data.parameters.find(p=>p.name===body.create.name)?.id);
      } catch(e) {
        error.textContent=errorText(e);
        error.scrollIntoView({block:'nearest'});
      } finally {host.inert=false;}
    });
  }
  async function refresh() {
    const n=++version;
    try {
      const next=await api(endpoint);
      if (n!==version) return;
      if (editor.open) {
        deferred=true;
        editor.querySelector('.fit-error').textContent='Изменились данные карточки. Сохраните или отмените ввод и сверьте источники.';
        return;
      }
      data=next;
      render();
    } catch (error) { if(n===version){actions.report('specifications',{error:true});status.textContent=errorText(error);} }
  }
  actions.refreshSpecifications=refresh;
  async function edit(id,proposal) {
    if (!manage) return;
    if(editor.open) return;
    if(!data) await refresh();
    if(!data || editor.open || !panel.isConnected) return;
    status.textContent='';
    const initial=id || '';
    const options=[['',proposal?'Сопоставьте с параметром или создайте новый':'Выберите параметр']];
    for (const p of data.parameters) options.push([p.id,label(p)+(p.recommended?' · для типа':p.related?' · у похожих деталей':p.common?' · общий':'')]);
    options.push(['new','+ Создать параметр']);
    const picker=catalogSelect('Параметр','spec_parameter',options,initial);
    const select=picker.querySelector('select'), fields=el('div');
    const error=el('div',{class:'fit-error',role:'alert'});
    const buttons=el('div',{class:'actions'});
    const form=el('form',{},el('div',{class:'fit-fields'},
      el('h3',{id:'spec-title'},proposal?proposal.parameter+' · '+display(proposal,proposal):'Характеристика',
        el('small',{},' · ',part.brand_name,' ',part.numbers.find(n=>n.is_primary).number)),picker,fields,error),buttons);
    const cancel=button('Закрыть без сохранения',()=>editor.close());
    function choose() {
      fields.replaceChildren();buttons.replaceChildren(cancel);error.textContent='';
      if (!select.value) { form.onsubmit=event=>event.preventDefault();return; }
      const p=data.parameters.find(x=>x.id===select.value);
      const old=current(select.value);
      const existing=old?.state!=='unknown' && old;
      const kind=catalogSelect('Формат','spec_kind',[['text','Текст'],['number','Число'],['boolean','Да / Нет'],['choice','Список']],proposal?.unit?'number':'text');
      const unit=inputField('Единица измерения','spec_unit',proposal?.unit || '',{maxLength:24});
      const optionsField=inputField('Варианты, каждый с новой строки','spec_options','',{tag:'textarea',maxLength:5050});
      const common=el('input',{type:'checkbox'});
      if (!p) fields.append(el('div',{class:'fields'},inputField('Название параметра','spec_name',proposal?.parameter||'',{required:true,maxLength:120}),kind),
        unit,optionsField,el('label',{class:'check'},common,'Показывать среди общих параметров всех деталей'));
      const recommend=el('input',{type:'checkbox',checked:!!data.type && !p?.common && !p?.recommended && !p?.identification});
      if (data.type && !p?.recommended && !p?.identification) fields.append(el('label',{class:'check'},recommend,'Добавить в набор «'+data.type.name+'»'));
      const states=[['known','Указать значение'],['absent','Отсутствует'],['na','Не применимо']];
      if (existing) states.push(['unknown','Очистить значение']);
      const state=catalogSelect('Состояние','spec_state',states,proposal?'known':existing?.state||'known');
      const stateInput=state.querySelector('select'), valueHost=el('div');
      const format=()=>p?.kind||kind.querySelector('select').value;
      const incompatible = proposal && p && p.unit!==proposal.unit;
      const raw=proposal?(incompatible?'':proposal.value):old?.value||'';
      function drawValue() {
        const type=format();
        unit.hidden=type!=='number'; optionsField.hidden=type!=='choice';
        const choices=type==='boolean'?['Да','Нет']:type==='choice'?p?.options:null;
        const title='Значение'+(p?.unit?' · '+p.unit:'');
        const selected=choices?.find(v=>normalize(v)===normalize(raw));
        const field=choices?catalogSelect(title,'spec_value',[['','Выберите значение'],...choices.map(v=>[v,v])],selected||''):
          inputField(title,'spec_value',raw,{maxLength:500});
        valueHost.replaceChildren(field);
        if(type==='text' && p?.examples.length) {
          field.querySelector('input').setAttribute('list','spec-examples');
          valueHost.append(el('datalist',{id:'spec-examples'},p.examples.map(value=>el('option',{value}))),
            el('small',{class:'help'},'У похожих деталей · ',p.examples.join(' · ')));
        }
        stateInput.onchange();
      }
      const note=inputField('Примечание','spec_note',proposal?'':old?.note||'',{maxLength:1000});
      const refs=el('fieldset',{},el('legend',{},'Источники значения'));
      const checks=new Map();
      for (const s of data.sources) {
        if (s.stale || s.decision==='rejected') continue;
        const chosen=proposal?proposal.source_urls.includes(s.url):old?.sources.some(r=>r.id===s.id && r.revision===s.revision);
        const check=el('input',{type:'checkbox',checked:!!chosen,'aria-label':'Источник '+s.source_name});
        checks.set(s,check);
        const entry=el('div',{class:'pm-spec-source'},check,el('details',{},el('summary',{},s.source_name,' · ',new URL(s.url).hostname),
          sourceLink(s),el('div',{class:'content-copy'},s.findings)));
        if (chosen) refs.firstElementChild.after(entry); else refs.append(entry);
      }
      if (!checks.size) refs.append(el('p',{class:'help'},'Сохраните черновик или добавьте ссылку в «Описание и источники».'));
      const submit=el('button',{type:'submit',value:'draft',class:'catalog-write'},'Сохранить черновик');
      const finish=el('button',{type:'submit',value:'finish',class:'primary catalog-write'},'Подтвердить значение');
      stateInput.onchange=()=>{
        valueHost.hidden=stateInput.value!=='known';
        const input=valueHost.querySelector('input,select');
        input.disabled=valueHost.hidden;input.required=!input.disabled;
        const clear=stateInput.value==='unknown';
        note.hidden=refs.hidden=finish.hidden=clear;
        submit.textContent=clear?'Очистить значение':'Сохранить черновик';
      };
      kind.querySelector('select').onchange=drawValue;
      drawValue();
      if (proposal && (incompatible || existing || p && p.name!==proposal.parameter)) fields.append(el('p',{class:'pm-hint'},'Предложение ИИ · ',proposal.parameter,' — ',proposal.value,' ',proposal.unit,
        incompatible?' Единицы различаются. Сверьте и введите значение вручную.':'',
        existing?' Сейчас сохранено «'+display(existing,p)+'». При сохранении значение будет заменено.':''));
      fields.append(el('div',{class:'fields'},state,valueHost),note,refs);
      buttons.replaceChildren(submit,finish,cancel);
      form.onsubmit=event=>{
        event.preventDefault();
        const approve=event.submitter===finish, state=stateInput.value, clear=state==='unknown';
        const sources=clear?[]:[...checks].filter(([,input])=>input.checked).map(([s])=>({id:s.id,revision:s.revision}));
        if (approve && !sources.length) {error.textContent='Для подтверждения отметьте проверенный источник.';error.scrollIntoView({block:'nearest'});return;}
        const v=formValues(form);
        const body={part_revision:part.revision,brand_revision:part.brand_revision,revision:old?.revision||'0',
          state,value:v.spec_value||'',note:clear?'':v.spec_note,sources,finish:approve};
        if (p) {body.parameter_id=p.id;body.parameter_revision=p.revision;}
        else body.create={name:v.spec_name,kind:format(),unit:unit.hidden?'':v.spec_unit,common:common.checked,
          options:optionsField.hidden?[]:v.spec_options.split(/\r?\n/).map(x=>x.trim()).filter(Boolean)};
        if (!clear && recommend.checked) body.recommend_for=data.type.id;
        if ((clear || existing?.reviewed_at) && !confirm(clear?'Очистить сохранённое значение?':'Заменить подтверждённое значение?')) return;
        save(form,body,error);
      };
    }
    select.onchange=choose;
    choose();editor.replaceChildren(form);
    editor.showModal();
    (fields.querySelector('[name=spec_value]:enabled')||select).focus();
  }
  editor.addEventListener('cancel',event=>{if(editor.querySelector('form')?.inert) event.preventDefault();});
  editor.addEventListener('close',()=>{
    if(editor.open) return;
    editor.replaceChildren();
    if(deferred) {deferred=false;refresh();}
  });
  refresh();
  return {panel,launch,researchState,proposals,showSearch};
}
