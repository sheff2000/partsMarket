'use strict';

const specificationActions = '/api/specifications/actions/';
const specReasons = {
  unknown_parameter:'Новое название', conflict:'Источники расходятся', storefront_conflict:'Расхождение на витрине',
  conditional:'Есть условие', unit:'Другая единица', format:'Другой формат', no_draft:'Нет черновика',
  free_text:'Проверить текст', identification:'Идентификация', stale_value:'Значение устарело',
  stale_version:'Изменилась деталь или источник', evidence_changed:'Изменилось основание',
  source_mismatch:'Не совпадает бренд или номер', identity_changed:'Изменилась деталь',
  missing_source:'Нет источника', stale_source:'Устарел источник', incomplete_evidence:'Недостаточно подтверждений',
  different_run:'Из другого запуска', different_value:'Другое значение', different_sources:'Изменились источники',
  historical_mapping:'Предложение ранее сопоставлено с другой характеристикой',
  automation_failed:'Локальный расчёт не завершён',
  deferred:'Запчасть отложена на проверку',
  rejected_source:'Источник отклонён', dismissed:'Предложение отклонено', seen:'Просмотрено',
  manual:'Ручная правка', cleared:'Очищено вручную', reviewed:'Уже подтверждено', protected:'Решение сохранено',
  already_staged:'Уже в партии', not_eligible:'Нет подходящего предложения', excluded:'Исключено из партии',
  no_research:'Нет исследования', empty:'Нет предложений', running:'Идёт поиск', failed:'Ошибка поиска',
  invalid:'Некорректный результат', stale:'Устаревшее исследование',
};

async function specificationStages(params) {
  const manage=has('catalog.manage');
  const page=Math.max(1,Number(params.get('page'))||1), method=['auto','manual'].includes(params.get('method'))?params.get('method'):'';
  const query=new URLSearchParams({page:String(page)});if(method)query.set('method',method);
  const { stages, more } = await api(specificationActions+'stages?'+query);
  const historyPath=(n,value=method)=>{
    const next=new URLSearchParams();if(n>1)next.set('page',String(n));if(value)next.set('method',value);
    return catalogPath('specifications','history',next);
  };
  const methodField=catalogSelect('Способ согласования','spec_history_method',[['','Все операции'],['auto','Автоматически'],['manual','Вручную']],method);
  methodField.querySelector('select').addEventListener('change',event=>{location.hash=historyPath(1,event.target.value);});
  const host = el('section',{class:'panel spec-stages'}, el('div',{class:'toolbar'},
    el('h2',{},'История согласования'),catalogLink('К согласованию','#catalog/specifications/approval')),
    methodField,el('p',{class:'help'},'История содержит автоматические и ручные партии, опубликованные значения и отозванные решения.'));
  if (!stages.length) host.append(el('p',{class:'empty'},'Операций по выбранному способу пока нет.'));
  for (const s of stages) {
    const controls = el('div',{class:'actions'});
    const button = (label,selection) => el('button',{type:'button',onClick:()=>specificationDecision(host,selection)},label);
    const pending = s.pending ?? s.summary.changed;
    const released = s.released ?? 0;
    if (manage&&pending) controls.append(button('Проверить показ',{kind:'publish',stage_id:s.id}));
    if (manage&&(pending || released)) controls.append(button('Проверить откат',{kind:'rollback',target:{scope:'stage',stage_id:s.id}}));
    const other = s.summary.changed-pending-released;
    host.append(el('article',{class:'spec-stage'},
      el('div',{},el('div',{class:'spec-history-title'},badge(s.automatic?'Автоматически':s.explicit_review?'Групповая сверка':'Вручную',!!s.automatic),
        el('strong',{},date(s.created_at)+' · '+s.author)),el('div',{},s.reason),
        el('small',{},'Утверждено — '+s.summary.changed+' · С номером на странице — '+s.summary.exact+
          ' · По старому API — '+s.summary.legacy)),
      el('div',{},pending ? el('div',{},'До показа — '+pending) : null,
        released ? el('div',{},'Показ разрешён — '+released) : null,
        other ? el('div',{},'Изменено или отозвано — '+other) : null),controls));
  }
  const link = (text,n) => catalogLink(text,historyPath(n));
  host.append(el('div',{class:'actions'},page>1?link('Назад',page-1):null,more?link('Далее',page+1):null));
  return host;
}

function specificationProof(item) {
  const claims = item.claims || [];
  const sources = new Map((item.sources || []).filter(Boolean).map(s=>[s.url,s]));
  const value = a => [a.value,a.unit].filter(Boolean).join(' ');
  const saved = item.current?.value;
  const variants = [...new Set(claims.map(value))];
  const lead = saved != null ? value({value:saved,unit:item.unit}) : variants.join(' / ');
  if (!claims.length) return lead || '—';
  const proof = el('details',{},el('summary',{},lead || 'Основания'));
  for (const claim of claims) {
    const links = [];
    for (const url of new Set(claim.source_urls)) {
      let parsed;
      try { parsed=new URL(url); } catch { continue; }
      if (!['https:','http:'].includes(parsed.protocol)) continue;
      const source = sources.get(url);
      const label = !source?.revision?'Нет страницы в карточке':source.decision==='rejected'?'Отклонён':
        source.stale?'Устарел':source.identity==='exact'?'Бренд и номер совпали':
        source.identity==='missing'?'Номер только в задании':'Нет совпадения';
      links.push(el('div',{},el('a',{href:parsed.href,target:'_blank',rel:'noopener noreferrer',title:parsed.href},parsed.hostname),' · ',label));
    }
    proof.append(el('div',{class:'spec-claim'},el('strong',{},value(claim)),
      claim.original_parameter?' · '+claim.original_parameter:null,
      claim.condition?el('div',{},'Условие — '+claim.condition):null,
      claim.basis?el('div',{},claim.basis):null,links));
  }
  return proof;
}

async function specificationDecision(host, initial, onCommitted) {
  const stage=initial.kind==='stage', publish=initial.kind==='publish';
  const opener=document.activeElement;
  const title=stage?'Проверка характеристик':publish?'Показ на витрине':'Откат партии';
  const verb=stage?'Утвердить без показа':publish?'Разрешить показ на витрине':'Отозвать утверждение';
  const reason=inputField('Основание решения','approval_reason',stage?'Проверка сохранённых источников':
    publish?'Проверка партии перед показом':'Отзыв решения по партии',{maxLength:500,required:true});
  const input=reason.querySelector('input');
  const message=el('div',{role:'status',class:'notice',tabIndex:-1});
  const body=el('div',{class:'spec-report'});
  const cancel=el('button',{type:'button',onClick:()=>dialog.close()},'Закрыть');
  const apply=el('button',{class:stage?'primary':publish?'primary':'danger',type:'button',disabled:true},verb);
  const dialog=el('dialog',{class:'spec-decision','aria-label':title,onClose:()=>{
    dialog.remove();if(opener?.isConnected)opener.focus({preventScroll:true});},
    onCancel:e=>{if(cancel.disabled)e.preventDefault();}},
    el('h2',{},title),message,body,el('div',{class:'spec-confirm'},reason,el('div',{class:'actions'},apply,cancel)));
  host.append(dialog);
  dialog.showModal();
  let selection=initial,plan,commandId,dirty=false;
  function status(text,error=false) {
    message.textContent=text;
    message.className='notice'+(error?' error':'');
    if(error) message.focus();
  }
  const excluded=new Map();
  function changed() {
    dirty=true;
    apply.textContent='Пересчитать партию';
    apply.disabled=excluded.size>200;
    status(excluded.size>200?'За один раз можно исключить до 200 значений. Выберите меньше деталей.':
      'Состав изменён. Исключено значений — '+excluded.size+'. Пересчитайте партию перед утверждением.');
  }
  function row(item) {
    const label=item.brand+' '+item.number;
    const url=catalogPath('parts',item.part_id,new URLSearchParams({block:'specifications'}));
    const reasons=item.reasons?.length?item.reasons:[item.skip || item.status];
    const accepts=!item.skip && !item.status && !!item.current;
    const selectable=stage && (accepts || item.skip==='excluded');
    const explanation=accepts || selectable ?
      item.evidence_level==='legacy'?'Старый API · номер в задании':'Бренд и номер на странице':
      [...new Set(reasons.map(r=>specReasons[r] || 'Проверить вручную'))].join(' · ');
    const check=selectable ? el('input',{type:'checkbox',checked:accepts,'aria-label':'Включить '+item.name+' · '+label,
      onChange:e=>{
        const key=item.part_id+item.parameter_id;
        if(e.target.checked) excluded.delete(key);
        else excluded.set(key,{part_id:item.part_id,parameter_id:item.parameter_id});
        changed();
      }}) : null;
    return [el('div',{class:'spec-choice'},check,
      catalogLink(label,url,{target:'_blank',rel:'noopener noreferrer'})),item.name || '—',specificationProof(item),
      !stage && accepts ? (publish?'Будет показано':item.public_before?'Будет скрыто':'Останется черновиком') : explanation];
  }
  function render() {
    const {summary:s,items,extra=[]}=plan;
    const eligible=[],review=[],unknown=[],protectedRows=[];
    for(const item of [...items,...extra]) {
      if((!item.skip && item.current) || item.skip==='excluded') eligible.push(item);
      else if(item.outcome==='protected'||['protected','already_staged'].includes(item.skip)) protectedRows.push(item);
      else if(item.reasons?.includes('unknown_parameter')) unknown.push(item);
      else review.push(item);
    }
    status(stage?'Деталей — '+s.parts+' · К утверждению — '+s.changed+' · С номером на странице — '+s.exact+
      ' · По старому API — '+s.legacy+' · Без публикации':
      'К изменению — '+s.changed+' · Пропущено — '+s.skipped+' · '+(publish?'Будет показано — '+s.shown:'Будет скрыто — '+s.hidden));
    const group=(name,rows,open=false)=>{
      if (!rows.length) return null;
      const details=el('details',{class:'spec-group',open},el('summary',{},name+' · '+rows.length));
      const draw=()=>{
        if(details.open && !details.querySelector('table'))
          details.append(table(['Деталь','Характеристика','Значение и источники','Решение'],rows.map(row)));
      };
      details.addEventListener('toggle',draw);
      draw();
      return details;
    };
    body.replaceChildren();
    const groups=[group('Нужна сверка',review,!eligible.length),group('Новые названия',unknown),
      group('Без изменений',protectedRows),group(stage?'Подходящие значения':'Состав изменений',eligible,true)];
    for(const g of groups) if(g) body.append(g);
    if(!body.childElementCount) body.append(el('p',{},'Нет характеристик для обработки.'));
    body.scrollTop=0;
    reason.hidden=!s.changed;
    apply.textContent=verb;
    apply.disabled=!s.changed;
  }
  async function preview() {
    status('Сверяем значения, ревизии источников и ручные правки…');
    body.replaceChildren();
    reason.hidden=true;
    apply.disabled=true;
    dirty=false;
    selection=excluded.size?{...initial,exclude:[...excluded.values()]}:initial;
    try {
      plan=await api(specificationActions+'preview',{method:'POST',body:selection});
      if(!dialog.open) return;
      commandId=crypto.randomUUID();
      render();
    } catch(error) { status(errorText(error),true); }
  }
  apply.addEventListener('click',async()=>{
    if(dirty) return preview();
    if(!input.value.trim()) { status('Укажите основание решения.',true); input.focus(); return; }
    cancel.disabled=apply.disabled=input.disabled=true;
    body.inert=true;
    status('Повторно проверяем состав партии и сохраняем решение…');
    try {
      const answer=await api(specificationActions+'apply',{method:'POST',
        body:{selection,token:plan.token,command_id:commandId,reason:input.value.trim()}});
      if(!host.isConnected) return;
      dialog.close();
      const count=answer.summary.changed;
      const message=stage?'Утверждено без показа — '+count+'.':
        publish?'Показ разрешён для значений — '+count+'.':'Отозвано решений — '+count+'. Скрыто полей — '+answer.summary.hidden+'.';
      if(onCommitted)await onCommitted(message,answer);
      else await catalogNavigate('#catalog/specifications/history',message);
    } catch(error) {
      cancel.disabled=false;
      if(error.status===409) {
        dirty=true;
        apply.textContent='Пересчитать партию';
      }
      apply.disabled=false;
      input.disabled=false;
      body.inert=false;
      status(errorText(error),true);
    }
  });
  await preview();
}
