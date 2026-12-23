'use strict';

const relationReviewReasons={
  protected:'Есть сохранённое решение менеджера',stale:'Изменились данные детали или источника',
  conflict:'Противоречивые связи или направление',role:'Нужна проверка роли детали',
  quantity:'Проверить количество',identity:'Нет точного бренда и номера на странице',
  evidence:'Недостаточно подтверждений роли',conditions:'Сверить ограничения и условия',
  incomplete:'Неполный результат исследования',cycle:'Образуется замкнутая цепочка замен или оригинальных номеров',
};

function relationDecision(host,parts,onComplete=renderPage) {
  if(!has('catalog.read') || !has('catalog.manage') || !parts.length) return;
  const selection=[...new Set(parts.map(part=>part.id))];
  if(selection.length>100) {
    notice('Выберите до 100 запчастей для проверки связей.','error');
    return;
  }
  const endpoint='/api/relations/actions',defaultReason='Сверка по сохранённым источникам';
  const title=el('h2',{id:'relation-action-title'},'Проверка связей');
  const message=el('div',{class:'notice',role:'status',tabIndex:-1});
  const body=el('div',{class:'spec-report'});
  const reason=inputField('Основание решения','relation_action_reason',defaultReason,{maxLength:500,required:true});
  const input=reason.querySelector('input');
  const submit=el('button',{type:'button',class:'primary',hidden:true,onClick:save},'Подтвердить');
  const back=el('button',{type:'button',hidden:true,onClick:preview},'Назад');
  const close=el('button',{type:'button',onClick:()=>dialog.close()},'Закрыть');
  const returnFocus=document.activeElement;
  const dialog=el('dialog',{class:'spec-decision relation-decision','aria-labelledby':title.id,
    onClose:()=>{dialog.remove();if(returnFocus?.isConnected)returnFocus.focus();},
    onCancel:event=>{if(close.disabled)event.preventDefault();}},
    title,message,body,el('div',{class:'spec-confirm'},reason,el('div',{class:'actions'},submit,back,close)));
  let plan,undo,refresh,commandId,sequence=0;

  function status(text,error=false) {
    message.className='notice'+(error?' error':'');
    message.textContent=text;
    if(error) message.focus();
  }
  function card(id,label) {
    return id?catalogLink(label,catalogPath('parts',id,new URLSearchParams({block:'relations'})),
      {target:'_blank',rel:'noopener noreferrer'}):el('strong',{},label);
  }
  function section(label,open,draw) {
    const details=el('details',{class:'spec-group',open},el('summary',{},label));
    const fill=()=>{if(details.open && details.childElementCount===1) details.append(draw());};
    details.addEventListener('toggle',fill);
    fill();
    body.append(details);
  }
  function explanation(item) {
    return [...new Set(item.reasons.map(code=>relationReviewReasons[code]||'Проверить вручную'))].join(' · ');
  }
  function copy(item) {
    return item.copy?el('details',{},el('summary',{},'Текст для покупателя RU / UA'),
      el('p',{lang:'ru'},'RU · ',item.copy.ru),el('p',{lang:'uk'},'UA · ',item.copy.uk)):null;
  }
  function rows(items,ready=false) {
    return table(['Текущая деталь','Другой артикул','Роль','Результат'],items.map(item=>[
      card(item.part_id,item.owner_brand+' '+item.owner_number),
      el('div',{},card(item.target_id,item.brand+' '+item.number),
        el('small',{class:'help'},item.target_id?'Есть в каталоге':'Карточки нет')),
      relationLabels[item.kind]||'Другая связь',
      ready?el('div',{},el('strong',{},item.target_id?'Связать с карточкой':'Подтвердить номер'),copy(item)):
        explanation(item)||'Уже обработано',
    ]));
  }
  function report() {
    const {summary,items}=plan;
    status('Деталей — '+summary.parts+' · Готово — '+summary.ready+' · На сверку — '+summary.review);
    if(summary.ready) body.append(el('p',{},'Связей с карточками — '+summary.linked+'. Справочных номеров — '+summary.references+'. ',
      el('strong',{},'Подтверждённые сведения появятся на витрине.'),' Новые карточки не создаются.'));
    const ready=items.filter(item=>item.outcome==='ready');
    const review=items.filter(item=>item.outcome==='review');
    const none=items.filter(item=>item.outcome==='none');
    if(review.length) section('Нужна сверка · '+review.length,true,()=>rows(review));
    if(ready.length) section('Будет подтверждено · '+ready.length,!review.length,()=>rows(ready,true));
    if(none.length) section('Уже обработано · '+none.length,false,()=>rows(none));
    if(!ready.length&&!review.length) body.append(el('p',{},'Новых связей для обработки нет.'));
    if(selection.length>1) body.append(el('p',{class:'help'},'Для истории и отмены выберите одну деталь из операции.'));
    reason.hidden=submit.hidden=!summary.ready;
    submit.textContent='Подтвердить · '+summary.ready;
  }
  function resultText(result) {
    return 'Связей — '+(result.linked??0)+' · Номеров — '+(result.references??0)+' · Пропущено — '+(result.skipped??0);
  }
  function restoredText(result) {
    return 'Восстановлено записей — '+(result.restored??0)+' · Пропущено — '+(result.skipped??0);
  }
  function historyRows(items) {
    const rolled=new Set(items.map(action=>action.rollback_of).filter(Boolean));
    const methods={api:'API',codex_mcp:'Codex',batch:'Партия',attach:'Привязка номера',rollback:'Отмена'};
    return table(['Дата','Запуск','Итог по всей операции','Действие'],items.map(action=>[
      date(action.created_at),methods[action.method]||'Проверка связей',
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
    title.textContent='Отмена подтверждения связей';
    status('Операция от '+date(action.created_at)+' · '+resultText(action.result));
    body.replaceChildren(el('p',{},el('strong',{},'Отмена затронет всю операцию, включая другие детали партии.')),
      el('p',{},'Связи и справочные номера могут исчезнуть с витрины. Более поздние правки сохранятся.'));
    reason.hidden=submit.hidden=back.hidden=false;
    submit.className='danger';
    submit.textContent='Отменить всю операцию';
    input.value='Отмена решения по связям';
    input.focus();
  }
  async function preview() {
    const request=++sequence;
    if(undo) input.value=defaultReason;
    undo=plan=null;
    refresh=false;
    commandId=crypto.randomUUID();
    title.textContent='Проверка связей';
    body.replaceChildren();
    reason.hidden=submit.hidden=back.hidden=true;
    submit.className='primary';
    status('Проверяем сохранённые источники и номера каталога…');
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
      section('История и отмена · '+items.length,!plan?.summary.ready,()=>historyRows(items));
    } else if(history?.status==='rejected') {
      body.append(el('p',{role:'alert'},'История недоступна. '+errorText(history.reason),' ',
        el('button',{type:'button',onClick:preview},'Повторить расчёт')));
    }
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
    input.removeAttribute('aria-invalid');
    close.disabled=submit.disabled=back.disabled=input.disabled=body.inert=true;
    submit.setAttribute('aria-busy','true');
    status(undo?'Проверяем поздние правки и отменяем решение…':'Проверяем данные повторно и сохраняем подтверждения…');
    const args=undo?{action_id:undo.id}:{parts:selection,token:plan.token};
    try {
      const result=await api(endpoint+(undo?'/rollback':'/apply'),{method:'POST',
        body:{...args,command_id:commandId,reason:input.value.trim()}});
      if(!host.isConnected) return;
      dialog.close();
      await onComplete(undo?restoredText(result):resultText(result));
    } catch(error) {
      close.disabled=submit.disabled=back.disabled=input.disabled=body.inert=false;
      submit.removeAttribute('aria-busy');
      if(error.status===409) {refresh=true;submit.textContent='Повторить расчёт';submit.className='primary';}
      status(errorText(error),true);
    }
  }
  host.append(dialog);
  dialog.showModal();
  preview();
}
