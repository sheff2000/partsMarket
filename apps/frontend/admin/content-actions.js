'use strict';

const descriptionReviewReasons={
  protected:'Есть сохранённое решение менеджера',
  stale:'Изменились сведения детали или источника',
  identity:'Изменились бренд или артикул',
  evidence:'Нет актуального подтверждения назначения',
  type:'Нужно подтвердить тип детали',
  classification_conflict:'Есть новое несовпадающее предложение типа',
  running:'Описание или перевод в обработке',
  template:'Для этого типа пока нет двуязычного описания',
  generated:'Автоматические описания уже подготовлены',
  generated_stale:'Основание автоматического описания изменилось',
  rolled_back:'Сохранено решение об отмене публикации',
  conflict:'Нужно сверить расхождения',
  incomplete:'Недостаточно сведений для описания',
  text_pair:'Нужна согласованная пара текстов RU / UA',
  text_evidence:'Не хватает точного подтверждения сведений текста',
  text_translation:'Нужно сверить согласованность перевода',
  text_conflict:'Есть расхождения по тексту или основанию',
  text_uncertain:'В описании остались неподтверждённые условия',
  facts_conflict:'Факты описания расходятся с данными карточки',
};

function descriptionText(copy,language) {
  if(!copy) return null;
  return el('div',{class:'copy-language',lang:language},
    el('strong',{},copy.name),
    el('p',{class:'copy-summary'},copy.short_description),
    copy.description && copy.description!==copy.short_description?
      el('p',{class:'copy-details'},copy.description):null);
}

function descriptionDecision(host,parts,onComplete=renderPage) {
  if(!has('catalog.read') || !has('catalog.manage') || !parts.length) return;
  const selection=[...new Set(parts.map(part=>part.id))];
  if(selection.length>100) {
    notice('Выберите до 100 запчастей для проверки описаний.','error');
    return;
  }
  const endpoint='/api/content/actions',defaultReason='Подтверждённые сведения о запчастях';
  const title=el('h2',{id:'description-action-title'},'Проверка описаний RU / UA');
  const message=el('div',{class:'notice',role:'status',tabIndex:-1});
  const body=el('div',{class:'spec-report'});
  const reason=inputField('Основание решения','description_action_reason',defaultReason,{maxLength:500,required:true});
  const input=reason.querySelector('input');
  input.oninput=()=>input.removeAttribute('aria-invalid');
  const submit=el('button',{type:'button',class:'primary',hidden:true,onClick:save},'Опубликовать');
  const back=el('button',{type:'button',hidden:true,onClick:preview},'Назад');
  const close=el('button',{type:'button',onClick:()=>dialog.close(),autofocus:true},'Закрыть');
  const returnFocus=document.activeElement;
  const dialog=el('dialog',{class:'spec-decision copy-decision','aria-labelledby':title.id,
    onClose:()=>{dialog.remove();if(returnFocus?.isConnected)returnFocus.focus();},
    onCancel:event=>{if(close.disabled) event.preventDefault();}},
    title,message,body,el('div',{class:'spec-confirm'},reason,el('div',{class:'actions'},submit,back,close)));
  let plan,undo,refresh,commandId,sequence=0;

  function status(value,error=false) {
    message.className='notice'+(error?' error':'');
    message.textContent=value;
    if(error) message.focus();
  }
  function group(label,open,draw) {
    const details=el('details',{class:'spec-group',open},el('summary',{},label));
    const fill=()=>{if(details.open && details.childElementCount===1) details.append(draw());};
    details.addEventListener('toggle',fill);
    fill();
    body.append(details);
  }
  function explanation(item) {
    return [...new Set((item.reasons||[]).map(code=>descriptionReviewReasons[code]||'Нужна ручная сверка'))].join(' · ');
  }
  function rows(items,ready=false) {
    return el('div',{class:'copy-report-list'},items.map(item=>{
      const link=catalogLink([item.brand,item.number].filter(Boolean).join(' '),
        catalogPath('parts',item.part_id,new URLSearchParams({block:'text'})),
        {target:'_blank',rel:'noopener noreferrer'});
      const copy=item.copy;
      return el('div',{class:'copy-report-row'},
        el('div',{},link,el('small',{class:'help'},item.type_name||'Тип не определён')),
        ready?el('strong',{class:'copy-result'},item.refresh?'Обновить автоописание':'Готово к публикации'):
          el('div',{},explanation(item)||'Сохранённые данные без изменений'),
        ready && copy?el('details',{class:'copy-report-text'},
          el('summary',{},'Описания на двух языках'),
          el('div',{class:'copy-versions'},
            el('div',{},el('small',{class:'help'},'Русский'),descriptionText(copy.ru,'ru')),
            el('div',{},el('small',{class:'help'},'Українська'),descriptionText(copy.uk,'uk')))):null);
    }));
  }
  function report() {
    const {summary,items}=plan;
    status('Деталей — '+summary.parts+' · Готово к публикации — '+summary.ready+
      (summary.refresh?' (обновлений — '+summary.refresh+')':'')+' · На сверку — '+summary.review);
    if(summary.ready) body.append(el('p',{},'Подготовленные описания появятся на витрине. Ручные тексты сохраняются. Платный поиск не запускается.'));
    const ready=items.filter(item=>item.outcome==='ready');
    const review=items.filter(item=>item.outcome==='review');
    const none=items.filter(item=>item.outcome==='none');
    if(review.length) group('Нужна сверка · '+review.length,true,()=>rows(review));
    if(ready.length) group('Готово к публикации · '+ready.length,!review.length,()=>rows(ready,true));
    if(none.length) group('Без изменений · '+none.length,false,()=>rows(none));
    if(selection.length>1) body.append(el('p',{class:'help'},'История и отмена доступны в каждой детали из операции.'));
    reason.hidden=submit.hidden=!summary.ready;
    submit.textContent='Опубликовать · '+summary.ready;
  }
  function resultText(result) {
    return 'Опубликовано пар RU / UA — '+(result.applied??0)+' · Пропущено — '+(result.skipped??0);
  }
  function restoredText(result) {
    return 'Отменено пар описаний — '+(result.restored??0)+' · Пропущено — '+(result.skipped??0);
  }
  function historyRows(items) {
    const rolled=new Set(items.map(action=>action.rollback_of).filter(Boolean));
    const methods={auto:'Автоматически',batch:'Партия',rollback:'Отмена'};
    return table(['Дата','Способ','Итог по всей операции','Действие'],items.map(action=>[
      date(action.created_at),methods[action.method]||'Проверка описаний',
      action.rollback_of?restoredText(action.result):resultText(action.result),
      action.rollback_of?'—':rolled.has(action.id)?'Отмена выполнена':
        el('button',{type:'button',onClick:()=>confirmUndo(action)},'Проверить отмену'),
    ]));
  }
  function confirmUndo(action) {
    sequence++;
    undo=action;
    refresh=false;
    commandId=crypto.randomUUID();
    title.textContent='Отмена публикации описаний';
    status('Операция от '+date(action.created_at)+' · '+resultText(action.result));
    body.replaceChildren(el('p',{},el('strong',{},'Отмена затронет всю операцию, включая другие детали партии.')),
      el('p',{},'Автоматические описания могут исчезнуть с витрины. Поздние ручные правки сохранятся.'));
    reason.hidden=submit.hidden=back.hidden=false;
    submit.className='danger';
    submit.textContent='Отменить всю операцию';
    input.value='Отмена публикации описаний';
    input.removeAttribute('aria-invalid');
    input.focus();
  }
  async function preview() {
    const request=++sequence;
    if(undo) input.value=defaultReason;
    undo=plan=null;
    refresh=false;
    commandId=crypto.randomUUID();
    title.textContent='Проверка описаний RU / UA';
    body.replaceChildren();
    reason.hidden=submit.hidden=back.hidden=true;
    submit.className='primary';
    status('Проверяем подтверждённые сведения и редакционные тексты…');
    const tasks=[api(endpoint+'/preview',{method:'POST',body:{parts:selection}})];
    if(selection.length===1) tasks.push(api(endpoint+'?part_id='+encodeURIComponent(selection[0])));
    const [proposals,history]=await Promise.allSettled(tasks);
    if(!dialog.open || request!==sequence) return;
    if(proposals.status==='fulfilled') {
      plan=proposals.value;
      report();
    } else {
      refresh=true;
      submit.hidden=false;
      submit.textContent='Повторить расчёт';
      status(errorText(proposals.reason),true);
    }
    if(history?.status==='fulfilled') {
      const items=history.value.items;
      group('История и отмена · '+items.length,!plan?.summary.ready,()=>historyRows(items));
    } else if(history?.status==='rejected') body.append(el('p',{role:'alert'},'История недоступна. ',errorText(history.reason),' ',
      el('button',{type:'button',onClick:preview},'Повторить расчёт')));
  }
  async function save() {
    if(refresh) return preview();
    if(!undo&&!plan?.summary.ready) return;
    if(!input.value.trim()) {
      input.setAttribute('aria-invalid','true');
      status('Укажите основание решения.',true);
      input.focus();
      return;
    }
    close.disabled=submit.disabled=back.disabled=input.disabled=body.inert=true;
    submit.setAttribute('aria-busy','true');
    status(undo?'Проверяем поздние правки и отменяем публикацию…':'Проверяем данные повторно и публикуем готовые тексты…');
    const args=undo?{action_id:undo.id}:{parts:selection,token:plan.token};
    let result;
    try {
      result=await api(endpoint+(undo?'/rollback':'/apply'),{method:'POST',
        body:{...args,command_id:commandId,reason:input.value.trim()}});
    } catch(error) {
      close.disabled=submit.disabled=back.disabled=input.disabled=body.inert=false;
      submit.removeAttribute('aria-busy');
      if(error.status===409) {
        refresh=true;
        submit.textContent='Повторить расчёт';
        submit.className='primary';
      }
      status(errorText(error),true);
      return;
    }
    if(!host.isConnected) return;
    dialog.close();
    try { await onComplete(undo?restoredText(result):resultText(result)); }
    catch(error) { notice(errorText(error),'error'); }
  }
  host.append(dialog);
  dialog.showModal();
  preview();
}
