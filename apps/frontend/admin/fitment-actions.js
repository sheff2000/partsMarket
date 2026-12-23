'use strict';

const fitmentReasons={
  protected:'Сохранено ручное решение',stale:'Изменились данные детали или источника',
  conflict:'Источники расходятся',excluded:'Есть исключение',undated_exclusion:'Исключение без модельного года',
  uncertain:'Совместимость под вопросом',name:'Сверить название и возможный дубль',
  note:'Уточнить ограничение в заметке',missing:'Нет бренда или номера на странице',
  mismatch:'Не совпадает бренд или номер',weak:'Недостаточно подтверждений',unsafe_details:'Проверить условия',
  wording:'Уточнить текст',incomplete:'Часть результатов пропущена',findings:'Проверить оговорку источника',
};

function fitmentDecision(host,parts) {
  if(!has('catalog.read') || !has('catalog.manage') || !parts.length) return;
  const apiPath='/api/fitment/actions';
  const labels=new Map(parts.map(p=>[p.id,p.brand_name+' '+p.primary_number]));
  const selection={parts:[...labels.keys()]};
  const title=el('h2',{id:'fit-action-title'},'Привязка автомобилей');
  const message=el('div',{class:'notice',role:'status',tabIndex:-1});
  const body=el('div',{class:'spec-report'});
  const reason=inputField('Основание решения','fit_action_reason','Сверка по сохранённым источникам',{maxLength:500,required:true});
  const input=reason.querySelector('input');
  const back=el('button',{type:'button',hidden:true,onClick:preview},'Назад');
  const submit=el('button',{type:'button',class:'primary',onClick:save},'Привязать');
  const close=el('button',{type:'button',onClick:()=>dialog.close()},'Закрыть');
  const dialog=el('dialog',{class:'spec-decision fit-decision','aria-labelledby':title.id,
    onClose:()=>dialog.remove(),onCancel:e=>{if(close.disabled)e.preventDefault();}},
    title,message,body,el('div',{class:'spec-confirm'},reason,el('div',{class:'actions'},submit,back,close)));
  const partLink=item=>catalogLink(labels.get(item.part_id),
    catalogPath('parts',item.part_id,new URLSearchParams({block:'fitment'})),{target:'_blank',rel:'noopener noreferrer'});
  let plan,undo,commandId,refresh;
  function status(text,error=false) {
    message.className='notice'+(error?' error':'');
    message.textContent=text;
    if(error) message.focus();
  }
  function section(label,open,draw) {
    const box=el('details',{class:'spec-group',open},el('summary',{},label));
    const fill=()=>{if(box.open && box.childElementCount===1) box.append(draw());};
    box.addEventListener('toggle',fill);
    fill();
    body.append(box);
  }
  function report() {
    const {summary:s,items,exceptions}=plan;
    status('Деталей — '+s.parts+' · К привязке — '+s.ready+' · На сверку — '+s.exceptions);
    if(s.ready) {
      body.append(el('p',{},'Связей с существующими авто — '+s.existing+'. Новых авто — '+s.new_cars+
        ' (марок — '+s.new_makes+', моделей — '+s.new_models+'). ',
        el('strong',{},'Связи сразу появятся в подборе на витрине.'),' Статус «Требует уточнения».'));
    }
    if(!items.length && !exceptions.length) body.append(el('p',{},'Новых данных для привязки нет.'));
    const groups=new Map();
    for(const item of exceptions) {
      const reasons=item.reasons.map(r=>fitmentReasons[r] || 'Проверить вручную').join(' · ') || 'Нет подтверждения';
      const key=JSON.stringify([item.part_id,item.make,item.model,reasons]);
      if(!groups.has(key)) groups.set(key,{item,reasons,years:[]});
      groups.get(key).years.push(item.model_year);
    }
    if(groups.size) section('Нужна сверка · '+exceptions.length,true,()=>table(
      ['Деталь','Автомобиль','Модельные годы','Причина'],[...groups.values()].map(({item,years,reasons})=>
        [partLink(item),item.make+' '+item.model,years.sort((a,b)=>a-b).join(', '),reasons])));
    const review=items.filter(i=>i.copy_review);
    if(review.length) section('Привяжем с общим предупреждением · '+review.length,true,()=>table(
      ['Деталь','Автомобиль','Год','Текст'],review.map(i=>[partLink(i),i.make+' '+i.model,i.model_year,'Уточнить условия для покупателя'])));
    if(items.length) section('Все готовые связи и тексты · '+items.length,false,()=>table(
      ['Деталь','Автомобиль и год','В справочнике','Для покупателя'],items.map(i=>[
        partLink(i),i.make+' '+i.model+' · '+i.model_year,i.vehicle_id?'Есть':'Создадим',
        el('details',{},el('summary',{},'Тексты RU / UA'),
          i.ru.map(text=>el('p',{lang:'ru'},'RU · ',text)),i.uk.map(text=>el('p',{lang:'uk'},'UA · ',text)))])));
    if(parts.length>1) body.append(el('p',{class:'help'},'Для истории и отмены выберите одну деталь из партии.'));
    reason.hidden=submit.hidden=!s.ready;
    submit.textContent='Привязать · '+s.ready;
  }
  function historyRows(items) {
    const rolled=new Set(items.map(a=>a.rollback_of).filter(Boolean));
    const sources={api:'API',codex_mcp:'Codex',batch:'Партия',rollback:'Отмена'};
    return table(['Дата','Запуск','Итог по всей операции','Действие'],items.map(a=>[
      date(a.created_at),sources[a.method] || 'Привязка',
      a.rollback_of?'Возвращено на проверку — '+a.result.restored_claims+' · Пропущено — '+a.result.skipped:
        'Связей — '+a.result.linked+' · Уточнить текст — '+a.result.copy_review,
      a.rollback_of?'—':rolled.has(a.id)?'Отмена выполнена':
        el('button',{type:'button',onClick:()=>confirmUndo(a)},'Проверить отмену')]));
  }
  function confirmUndo(action) {
    undo=action;
    commandId=crypto.randomUUID();
    title.textContent='Отмена привязки';
    status('Операция от '+date(action.created_at)+' · Связей во всей операции — '+action.result.linked);
    body.replaceChildren(el('p',{},el('strong',{},'Отмена затронет всю операцию, включая другие детали партии.')),
      el('p',{},'Подбор на витрине изменится сразу. Более поздние правки сохранятся. Автомобили останутся в справочнике.'));
    input.value='';
    reason.hidden=submit.hidden=back.hidden=false;
    submit.className='danger';
    submit.textContent='Отменить всю операцию';
    input.focus();
  }
  async function preview() {
    if(undo) input.value='Сверка по сохранённым источникам';
    undo=null;
    refresh=false;
    plan=null;
    commandId=crypto.randomUUID();
    const requestId=commandId;
    title.textContent='Привязка автомобилей';
    body.replaceChildren();
    reason.hidden=submit.hidden=back.hidden=true;
    submit.className='primary';
    status('Проверяем применяемость по сохранённым источникам…');
    try {
      plan=await api(apiPath+'/preview',{method:'POST',body:selection});
      if(!dialog.open) return;
      report();
    } catch(error) {
      refresh=true;
      submit.hidden=false;
      submit.textContent='Повторить расчёт';
      status(errorText(error),true);
    }
    if(parts.length===1 && dialog.open) {
      try {
        const {items}=await api(apiPath+'?part_id='+parts[0].id);
        if(dialog.open && requestId===commandId) section('История и отмена · '+items.length,!plan?.items.length,()=>historyRows(items));
      } catch(error) {
        if(dialog.open && requestId===commandId) body.append(el('p',{role:'alert'},'История недоступна. '+errorText(error)));
      }
    }
  }
  async function save() {
    if(refresh) return preview();
    if(!input.value.trim()) {status('Укажите основание решения.',true);input.focus();return;}
    close.disabled=submit.disabled=back.disabled=input.disabled=body.inert=true;
    status(undo?'Проверяем правки и отменяем привязку…':'Сверяем данные и сохраняем связи…');
    const args=undo?{action_id:undo.id}:{selection,token:plan.token};
    try {
      const result=await api(apiPath+(undo?'/rollback':'/apply'),{method:'POST',
        body:{...args,command_id:commandId,reason:input.value.trim()}});
      if(!host.isConnected) return;
      dialog.close();
      await renderPage(undo?'Возвращено на проверку записей — '+result.restored_claims+'. Пропущено — '+result.skipped+'.':
        'Сохранено связей с авто — '+result.linked+'. Уточнить текст — '+result.copy_review+'. Подбор на витрине обновлён.');
    } catch(error) {
      close.disabled=submit.disabled=back.disabled=input.disabled=body.inert=false;
      if(error.status===409) {refresh=true;submit.textContent='Повторить расчёт';submit.className='';}
      status(errorText(error),true);
    }
  }
  host.append(dialog);
  dialog.showModal();
  preview();
}
