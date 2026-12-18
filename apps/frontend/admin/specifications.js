'use strict';

// Keep the value editor mounted while research history refreshes.
function specificationBlock(part,actions) {
  const endpoint = '/api/specifications/parts/'+part.id;
  const manage = has('catalog.manage');
  const count = el('span'), researchState = el('span'), launch = el('span'), proposals = el('div');
  const saved = el('div'), editor = el('div',{class:'pm-spec-editor'});
  const status = el('div',{class:'pm-feedback',role:'status'});
  const button = (label,click,cls='') => el('button',{type:'button',class:cls,onClick:click},label);
  const normalize = v => v.trim().replace(/\s+/g,' ').toLowerCase();
  const label = p => p.name+(p.unit?' · '+p.unit:'');
  const display = (row,p) => row.state==='absent'?'Отсутствует':row.state==='na'?'Не применимо':[row.value,p.unit].filter(Boolean).join(' ');
  const panel = el('details',{class:'pm-spec-panel pm-specifications',open:catalogLocation().params.get('block')==='specifications'},
    el('summary',{},'Характеристики',count,researchState),
    el('div',{class:'actions'},launch,manage?button('+ Параметр',()=>edit()):null),status,editor,saved,proposals);
  let data, version=0;
  const current = id => data.values.find(v=>v.parameter_id===id);
  function render() {
    const values=data.values.filter(v=>v.state!=='unknown');
    count.textContent=values.length?' · Сохранено — '+values.length:'';
    const rows=values.map(row=>{
      const p=data.parameters.find(x=>x.id===row.parameter_id);
      const links=row.sources.map(ref=>data.sources.find(s=>s.id===ref.id)).filter(Boolean);
      const state=row.stale?'Сверить':row.reviewed_by?'Подтверждено':'Черновик';
      return [manage?button(p.name,()=>edit(p.id),'pm-spec-link'):p.name,
        el('div',{},el('strong',{},display(row,p)),row.note?el('div',{class:'help'},row.note):null),
        el('div',{},el('span',{class:'pm-state '+(row.reviewed_by && !row.stale?'ready':'draft')},state),
          el('details',{},el('summary',{},'Источники · ',links.length),
            links.map(s=>el('div',{},sourceLink(s))),el('div',{class:'help'},row.reviewer||row.author,' · ',date(row.updated_at))))];
    });
    const missing=data.parameters.filter(p=>p.recommended && !values.some(v=>v.parameter_id===p.id));
    saved.replaceChildren();
    if (rows.length) saved.append(el('div',{class:'pm-specs'},table(['Параметр','Значение','Проверка'],rows)));
    if (missing.length) saved.append(el('div',{class:'pm-spec-missing'},el('strong',{},data.type.name,' · Осталось заполнить'),
        missing.map(p=>manage?button(label(p),()=>edit(p.id),'pm-spec-link'):el('span',{},label(p)))));
  }
  async function refresh() {
    const n=++version;
    try {
      const next=await api(endpoint);
      if (n!==version) return;
      if (editor.childElementCount) {
        status.textContent='Изменились данные карточки. Сохраните или отмените ввод и сверьте источники.';
        return;
      }
      data=next;
      render();
    } catch (error) { status.textContent=errorText(error); }
  }
  actions.refreshSpecifications=refresh;
  async function edit(id,proposal) {
    if (!manage) return;
    if (editor.childElementCount) {
      status.textContent='Сначала сохраните или отмените открытую правку.';
      editor.scrollIntoView({block:'center'});
      return;
    }
    if (!data || proposal) await refresh();
    if (!data || editor.childElementCount) return;
    status.textContent='';
    const match=proposal && data.parameters.find(p=>normalize(p.name)===normalize(proposal.parameter));
    const initial=id || match?.id || (proposal?'new':'');
    const options=[['','Выберите параметр'],['new','+ Создать параметр']];
    for (const p of data.parameters) options.push([p.id,label(p)+(p.recommended?' · для типа':p.common?' · общий':'')]);
    const picker=catalogSelect('Параметр','spec_parameter',options,initial);
    const select=picker.querySelector('select'), fields=el('div');
    const form=el('form',{},picker,fields);
    const cancel=button('Отмена',()=>{editor.replaceChildren(); status.textContent=''; refresh();});
    function choose() {
      fields.replaceChildren();
      if (!select.value) { form.onsubmit=event=>event.preventDefault();fields.append(cancel); return; }
      const p=data.parameters.find(x=>x.id===select.value);
      const old=current(select.value);
      const existing=old?.state!=='unknown' && old;
      const kind=catalogSelect('Формат','spec_kind',[['text','Текст'],['number','Число'],['boolean','Да / Нет'],['choice','Список']],proposal?.unit?'number':'text');
      const unit=inputField('Единица измерения','spec_unit',proposal?.unit || '',{maxLength:24});
      const optionsField=inputField('Варианты, каждый с новой строки','spec_options','',{tag:'textarea',maxLength:5050});
      const common=el('input',{type:'checkbox'});
      if (!p) fields.append(el('div',{class:'fields'},inputField('Название параметра','spec_name',proposal?.parameter||'',{required:true,maxLength:120}),kind),
        unit,optionsField,el('label',{class:'check'},common,'Показывать среди общих параметров всех деталей'));
      const recommend=el('input',{type:'checkbox',checked:!!data.type && !p?.common && !p?.recommended});
      if (data.type && !p?.recommended) fields.append(el('label',{class:'check'},recommend,'Добавить в набор «'+data.type.name+'»'));
      const states=[['known','Указать значение'],['absent','Отсутствует'],['na','Не применимо']];
      if (existing) states.push(['unknown','Очистить значение']);
      const state=catalogSelect('Состояние','spec_state',states,proposal?'known':existing?.state||'known');
      const stateInput=state.querySelector('select'), valueHost=el('div');
      const format=()=>p?.kind||kind.querySelector('select').value;
      const incompatible = proposal && p && normalize(p.unit)!==normalize(proposal.unit);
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
      if (proposal) fields.append(el('p',{class:'pm-hint'},'Предложение ИИ · ',proposal.parameter,' — ',proposal.value,' ',proposal.unit,
        incompatible?' Единицы различаются. Сверьте и введите значение вручную.':'',
        existing?' Сейчас сохранено «'+display(existing,p)+'». При сохранении значение будет заменено.':''));
      fields.append(el('div',{class:'fields'},state,valueHost),note,refs,el('div',{class:'actions'},submit,finish,cancel));
      form.onsubmit=event=>{
        event.preventDefault();
        const approve=event.submitter===finish, state=stateInput.value, clear=state==='unknown';
        const sources=clear?[]:[...checks].filter(([,input])=>input.checked).map(([s])=>({id:s.id,revision:s.revision}));
        if (approve && !sources.length) {status.textContent='Для подтверждения отметьте проверенный источник.';return;}
        const v=formValues(form);
        const body={part_revision:part.revision,brand_revision:part.brand_revision,revision:old?.revision||'0',
          state,value:v.spec_value||'',note:clear?'':v.spec_note,sources,finish:approve};
        if (p) body.parameter_id=p.id;
        else body.create={name:v.spec_name,kind:format(),unit:unit.hidden?'':v.spec_unit,common:common.checked,
          options:optionsField.hidden?[]:v.spec_options.split(/\r?\n/).map(x=>x.trim()).filter(Boolean)};
        if (!clear && recommend.checked) body.recommend_for=data.type.id;
        if ((clear || existing?.reviewed_at) && !confirm(clear?'Очистить сохранённое значение?':'Заменить подтверждённое значение?')) return;
        catalogSubmit(form,async()=>{
          form.inert=true;
          try {
            data=await api(endpoint,{method:'PUT',body});
            version++;
            editor.replaceChildren();render();
            status.textContent=clear?'Значение очищено.':approve?'Значение подтверждено.':'Черновик сохранён.';
          } finally {form.inert=false;}
        });
      };
    }
    select.onchange=choose;
    choose();editor.replaceChildren(form);
    editor.scrollIntoView({block:'nearest'});select.focus({preventScroll:true});
  }
  refresh();
  return {panel,launch,researchState,proposals,apply:manage?item=>edit(null,item):null};
}
