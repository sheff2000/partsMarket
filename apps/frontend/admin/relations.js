'use strict';

const relationLabels={
  replaced_by:'Новый номер взамен текущего',replaces:'Прежний номер до текущего',
  alternative:'Аналог для текущей детали',pair:'Парная деталь',hardware:'Крепёж',
  required_with:'Обязательно при установке',optional_with:'Дополнительно при установке',
  same_assembly:'В том же узле',service_kit:'Сервисный комплект',repair_related:'Для сопутствующего ремонта',
};
const incomingLabels={
  replaced_by:relationLabels.replaces,replaces:relationLabels.replaced_by,alternative:'Эта деталь указана как аналог для',
  pair:'Парная деталь',hardware:'Эта деталь служит крепежом для',
  required_with:'Эта деталь обязательна при установке',optional_with:'Эта деталь предложена при установке',
  same_assembly:'В том же узле',service_kit:'Эта деталь указана как сервисный комплект для',
  repair_related:'Для сопутствующего ремонта',
};

function relationBlock(part,actions) {
  const path='/api/relations/parts/'+part.id,manage=has('catalog.manage');
  const count=el('span'),launch=el('span'),list=el('div'),editor=el('div',{class:'pm-spec-editor'});
  const status=el('div',{class:'pm-feedback',role:'status'});
  const button=(label,onClick,cls='')=>el('button',{type:'button',class:cls,onClick},label);
  const panel=el('details',{class:'pm-spec-panel pm-relations',open:catalogLocation().params.get('block')==='relations'},
    el('summary',{},'Замены, аналоги и связанные детали',count),
    el('div',{class:'actions'},launch,manage?button('+ Связь',()=>edit()):null),status,editor,list);
  const current=part.brand_name+' '+part.numbers.find(n=>n.is_primary).number;
  const link=(id,text)=>id && id!==part.id ? catalogLink(text,catalogPath('parts',id,new URLSearchParams({block:'relations'}))) : el('strong',{},text);
  const replacement=kind=>kind==='replaced_by'||kind==='replaces';
  const direction=(kind,other)=>kind==='replaced_by'?current+' → '+other:other+' → '+current;
  let data,version=0;
  function entry(r) {
    const incoming=r.part_id!==part.id, target=incoming?r.part_id:r.target_id||r.match_id;
    const label=incoming?r.owner_brand+' '+r.owner_number:r.brand+' '+r.number;
    const name=incoming?r.owner_name:r.target_id && r.target_id!==r.match_id?r.name:r.match_name||r.name;
    const state=r.decision==='rejected'?'Отклонено':r.stale?'Сверить заново':r.decision==='pending'?'Нужно проверить':'Подтверждено';
    const warning=r.decision==='pending' || r.stale;
    return el('article',{class:'pm-material'},
      el('div',{},el('div',{class:'help'},(incoming?incomingLabels:relationLabels)[r.kind]),
        link(target,label),name?' · '+name:'',
        r.conditions?el('div',{},r.conditions):null,
        r.quantity?el('div',{},'Количество · ',r.quantity):null,
        r.reason?el('div',{class:'help'},r.reason):null,
        sourceLink({url:r.url,source_name:r.search_name||r.source_name})),
      el('div',{},el('span',{class:'pm-state '+(warning?'review':'done')},state),
        !target && r.decision==='pending'?el('div',{class:'help'},'Нет точного совпадения в каталоге'):null,
        el('div',{class:'help'},r.run_id && r.revision==='1'?'Поиск ИИ':r.author,' · ',date(r.updated_at))),
      incoming?link(r.part_id,'К исходной записи'):manage?button(warning?'Проверить':'Изменить',()=>edit(r),'pm-spec-link'):null);
  }
  function render() {
    const visible=data.claims.filter(r=>r.decision!=='rejected'),rejected=data.claims.filter(r=>r.decision==='rejected');
    const pending=visible.filter(r=>r.stale||r.decision==='pending').length;
    count.textContent=visible.length?' · '+visible.length+(pending?' · Проверить '+pending:''):'';
    list.replaceChildren();
    if(data.latest?.uncertainty) list.append(el('details',{open:pending>0},el('summary',{},'Примечание последнего поиска'),
      el('p',{class:'notice'},data.latest.uncertainty)));
    if(!data.latest?.drafted && data.latest) list.append(el('p',{class:'help'},'Последний поиск не добавил новых связей.'));
    if(!visible.length) list.append(el('p',{class:'help'},'Укажите другую деталь по бренду и номеру. Найденные связи сохраняются для проверки.'));
    if(data.chain.length) list.append(el('div',{class:'pm-chain'},el('strong',{},'Замены производителя · от старого номера к новому'),
      data.chain.map(e=>el('div',{},link(e.older,e.old_brand+' '+e.old_number),' → ',link(e.newer,e.new_brand+' '+e.new_number),
        e.conditions?' · '+e.conditions:'',' · ',sourceLink(e))),
      el('small',{},'Условия сверяются для каждого перехода. Обратная замена не подразумевается.',
        data.limited?' Показано до 10 шагов в каждую сторону и до 100 строк.':'')));
    const groups=[['Замены производителя',r=>replacement(r.kind)],['Аналоги',r=>r.kind==='alternative'],
      ['Для установки и ремонта',r=>!replacement(r.kind)&&r.kind!=='alternative']];
    for(const [title,filter] of groups) {
      const rows=visible.filter(filter);
      if(!rows.length) continue;
      list.append(el('h3',{},title));
      const newer=new Set(),older=new Set();
      for(const row of rows.filter(r=>replacement(r.kind)&&!r.stale)) {
        const own=row.part_id===part.id;
        const other=own?row.target_id||row.match_id||JSON.stringify([row.brand,row.number]).toLowerCase():row.part_id;
        const direction=own===(row.kind==='replaced_by')?newer:older;
        direction.add(other);
      }
      if([...newer].some(id=>older.has(id)))
        list.append(el('p',{class:'notice'},'Указаны противоположные направления замены. Сверьте страницы перед подтверждением.'));
      list.append(...rows.map(entry));
    }
    if(rejected.length) list.append(el('details',{},el('summary',{},'Отклонено · ',rejected.length),rejected.map(entry)));
  }
  async function refresh() {
    const n=++version;
    try {
      const next=await api(path);
      if(n!==version) return;
      data=next;render();
      if(editor.childElementCount) status.textContent='Сведения обновились. Проверьте открытую запись перед сохранением.';
    } catch(error) {status.textContent=errorText(error);}
  }
  actions.refreshRelations=refresh;
  function edit(row={}) {
    if(editor.childElementCount) {status.textContent='Сначала сохраните или отмените открытую правку.';return;}
    status.textContent='';
    const field=(label,key,maxLength,props={})=>inputField(label,key,row[key]??'',{id:'rel-'+key,maxLength,...props});
    const hint=el('p',{class:'help'}),result=el('div',{class:'pm-rel-match',role:'status'});
    const approve=el('button',{type:'submit',class:'primary',value:'confirmed',disabled:true},'Подтвердить связь');
    const cancel=button('Отмена',()=>{clearTimeout(timer);editor.replaceChildren();status.textContent='';});
    const form=el('form',{},el('strong',{},'Текущая деталь · ',current),
      row.id?el('p',{},sourceLink(row),row.findings && !row.stale?' · '+row.findings:''):field('Страница с подтверждением','url',2048,{type:'url',required:true}),
      row.stale?el('p',{class:'notice'},'Изменился источник или один из артикулов. Сверьте оба номера заново.'):null,
      catalogSelect('Роль другой детали','kind',Object.entries(relationLabels),row.kind||'alternative'),hint,
      el('div',{class:'fields'},field('Бренд другой детали','brand',200,{required:true}),field('Другой артикул','number',200,{required:true})),
      result,el('div',{class:'fields'},field('Название другой детали','name',500),field('Количество, если известно','quantity',5,{type:'number',min:1,max:10000})),
      field('Ограничения и условия','conditions',1200,{tag:'textarea',rows:2}),
      field('Основание связи или причина отклонения','reason',1000,{tag:'textarea',rows:2}),
      el('div',{class:'actions'},approve,el('button',{type:'submit',value:'pending'},'Сохранить черновик'),
        row.id?el('button',{type:'submit',value:'rejected'},'Отклонить'):null,cancel));
    const f=form.elements;
    let timer,seq=0,match,checked;
    const address=()=>new URLSearchParams({brand:f.brand.value.trim(),number:f.number.value.trim()}).toString();
    function explain() {
      const kind=f.kind.value,other=[f.brand.value.trim(),f.number.value.trim()].filter(Boolean).join(' ')||'Другая деталь';
      hint.textContent=replacement(kind)?'Старый → новый · '+direction(kind,other):
        kind==='alternative'?'Проверьте ограничения замены. Совместимость с автомобилями не переносится.':
        'Связь с другой деталью сама по себе не означает, что она входит в комплект.';
    }
    function lookup(delay=250) {
      clearTimeout(timer);explain();approve.disabled=true;checked=null;match=null;
      const token=++seq,query=address();
      result.replaceChildren();
      if(!f.brand.value.trim()||!f.number.value.trim()) return;
      result.textContent='Поиск в каталоге…';
      timer=setTimeout(async()=>{
        try {
          const found=await api('/api/relations/match?'+query);
          if(seq!==token || query!==address()) return;
          checked=query;match=found.match;
          if(match?.id===part.id) {result.textContent='Это номер текущей детали.';return;}
          result.replaceChildren();
          if(match) {
            result.append('Найдено · ',link(match.id,match.brand+' '+match.number),' · ',match.name);
            approve.textContent='Подтвердить связь';
          } else {
            result.append('Точного совпадения нет. Для создания карточки укажите название и проверьте бренд.');
            if(found.candidates.length) result.append(el('div',{},'Похожие номера · ',found.candidates.map(c=>
              button(c.brand+' '+c.number+' · '+c.name,()=>{f.number.value=c.number;lookup(0);},'pm-spec-link'))));
            approve.textContent='Создать карточку и связать';
          }
          approve.disabled=false;
        } catch(error) {if(seq===token) result.replaceChildren(errorText(error),' ',button('Повторить',()=>lookup(0)));}
      },delay);
    }
    f.kind.onchange=explain;
    f.brand.oninput=f.number.oninput=()=>lookup();
    form.onkeydown=e=>{
      if(e.key==='Enter' && e.target.tagName==='INPUT') {e.preventDefault();form.requestSubmit(form.querySelector('[value=pending]'));}
    };
    form.onsubmit=e=>{
      e.preventDefault();
      const decision=e.submitter?.value||'pending',confirmed=decision==='confirmed';
      const {url,...relation}=formValues(form);
      if(decision!=='pending'&&!relation.reason.trim()) {status.textContent='Укажите основание для решения.';f.reason.focus();return;}
      if(confirmed && (checked!==address() || match?.id===part.id)) {lookup(0);return;}
      if(confirmed && !match && !relation.name.trim()) {status.textContent='Укажите название для новой карточки.';f.name.focus();return;}
      if(confirmed && !match && !confirm('Создать отдельную карточку '+relation.brand+' '+relation.number+' и связать с '+current+'? Если бренда нет, он будет добавлен.')) return;
      const body={part_revision:part.revision,brand_revision:part.brand_revision,id:row.id,revision:row.revision||'0',
        url:row.url||url,source_revision:row.current_revision,decision,relation,
        ...(confirmed?(match?{target_id:match.id}:{create_target:true}):{})};
      catalogSubmit(form,async()=>{
        form.inert=true;
        try {
          data=await api(path,{method:'PUT',body});
          version++;clearTimeout(timer);editor.replaceChildren();render();
          status.textContent=confirmed?'Связь подтверждена.':decision==='pending'?'Черновик сохранён.':'Запись отклонена.';
          if(!row.id) await Promise.all([actions.reloadContent('relations'),actions.refreshSpecifications(),actions.refreshMedia(),actions.refreshFitment()]);
        } finally {form.inert=false;}
      });
    };
    editor.replaceChildren(form);lookup(0);editor.scrollIntoView({block:'nearest'});
  }
  refresh();
  return {panel,launch};
}
