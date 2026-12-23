'use strict';

function typeTemplatePath(id) {
  return catalogPath('types',id,new URLSearchParams({template:'1'}));
}

const templateStateLabels={
  missing:'Без шаблона',draft:'Черновик шаблона',approved:'Шаблон утверждён',
  draft_with_approved:'Действует, есть новый черновик',withdrawn:'Шаблон отозван',
  type_changed:'Тип изменён, нужна сверка',
};
function typeTemplateStatus(item) {
  const active=['approved','draft_with_approved'].includes(item.status);
  return el('div',{class:'type-template-state'},badge(templateStateLabels[item.status]||'Шаблон',active),
    active && item.approved_revision ? el('span',{class:'help'},'Версия '+item.approved_revision) : null);
}

const templateLanguages=['ru','uk'];
const templateLanguageNames={ru:'Русский',uk:'Українська'};
const templateFields=[
  {key:'name',labels:{ru:'Название',uk:'Назва'},max:200},
  {key:'short_description',labels:{ru:'Краткое описание',uk:'Короткий опис'},max:400},
  {key:'purpose',labels:{ru:'Назначение',uk:'Призначення'},max:600},
  {key:'features',labels:{ru:'Особенности (необязательно)',uk:'Особливості (необов’язково)'},max:600},
  {key:'checks',labels:{ru:'Перед заказом (необязательно)',uk:'Перед замовленням (необов’язково)'},max:400},
];

function templateValues(template) {
  return Object.fromEntries(templateLanguages.map(lang=>[lang,Object.fromEntries(templateFields.map(({key})=>[
    key,(template?.[lang]?.[key]||'').trim().replace(/\s+/gu,' '),
  ]))]));
}

function templatePreviewCopy(template) {
  const words={
    ru:['Назначение','Особенности','Перед заказом','Сверьте полный артикул и применимость к вашему автомобилю по VIN.'],
    uk:['Призначення','Особливості','Перед замовленням','Звірте повний артикул і застосовність до вашого автомобіля за VIN.'],
  };
  return Object.fromEntries(templateLanguages.map(lang=>{
    const {name,short_description,purpose,features,checks}=template[lang];
    const [purposeTitle,featuresTitle,checkTitle,vin]=words[lang];
    const description=[purpose?purposeTitle+'\n'+purpose:'',features?featuresTitle+'\n'+features:'',
      checkTitle+'\n'+[checks,vin].filter(Boolean).join(' ')].filter(Boolean).join('\n\n');
    return [lang,{name,short_description,description}];
  }));
}

function templateCopyPair(copy) {
  return el('div',{class:'copy-versions type-template-preview'},templateLanguages.map(lang=>el('div',{lang},
    el('h3',{},templateLanguageNames[lang]),descriptionText(copy[lang],lang))));
}

function typeTemplateCodexTask(type,host) {
  const prompt='Подготовь черновик двуязычного шаблона описания для типа запчасти '+JSON.stringify(type.name)+
    ' (ID '+type.id+'). Используй ID только в локальном MCP. Через partsmarket вызови get_type_template для этого типа. Если writable=false, запусти локальный мост с явно разрешённым типом согласно AGENTS.md и docs/operations/mcp.md: npm run mcp:bridge -- --type с точным названием типа, переданным как аргумент-данные. Снова прочитай get_type_template и проверь writable. Сформулируй RU и UA: название, краткое описание, назначение, при необходимости общие особенности типа и что сверить перед заказом. Используй только общие признаки подтверждённого типа; сведения конкретной детали, ссылки, разметку, предположения и внутренние идентификаторы в публичный текст не включай. Сохрани только черновик через save_type_template_draft. Перечитай состояние, закрой только запущенный тобой мост. Шаблон не утверждай. Платный поиск магазина не запускай.';
  const input=el('textarea',{readOnly:true,value:prompt,rows:9,'aria-label':'Задание для Codex'});
  const returnFocus=document.activeElement;
  const dialog=el('dialog',{class:'pm-image-dialog type-template-task','aria-label':'Задание для Codex',onClose:()=>{
    dialog.remove(); if(returnFocus?.isConnected)returnFocus.focus();
  }},el('h2',{},'Задание для Codex'),el('p',{},'Вставьте задание в чат проекта. Codex подготовит черновик выбранного типа. После сохранения вернитесь сюда и обновите данные.'),input,
    el('div',{class:'actions'},el('button',{class:'primary',type:'button',onClick:async event=>{
      const button=event.currentTarget;
      try {await navigator.clipboard.writeText(prompt); button.textContent='Скопировано';}
      catch {input.select(); button.textContent='Скопируйте выделенный текст';}
    }},'Скопировать'),el('button',{type:'button',autofocus:true,onClick:()=>dialog.close()},'Закрыть')));
  host.append(dialog);dialog.showModal();
}

async function typeTemplateEditor(entry) {
  const endpoint='/api/content/type-templates/'+encodeURIComponent(entry.id);
  let state=await api(endpoint), busy=false;
  const manage=has('catalog.manage');
  const host=el('div',{class:'type-template-editor'});
  const message=el('div',{class:'notice',role:'status',tabIndex:-1});
  const body=el('div');
  host.append(message,body);
  let fields,baseline,saveButton,approveButton,withdrawButton,refreshButton,taskButton,page;
  function values() {
    return templateValues(Object.fromEntries(templateLanguages.map(lang=>[lang,Object.fromEntries(templateFields.map(({key})=>[key,fields[lang][key].value]))])));
  }
  function changed() { return JSON.stringify(values())!==JSON.stringify(baseline); }
  function complete() {
    const draft=values();
    return templateLanguages.every(lang=>['name','short_description','purpose'].every(key=>draft[lang][key]));
  }
  function showStatus(text,error=false) {
    message.className='notice'+(error?' error':' success');
    message.textContent=text;
    if(text) message.focus();
  }
  function updateButtons() {
    if(!manage) {refreshButton.disabled=busy;return;}
    saveButton.disabled=busy||(!changed()&&state.status!=='type_changed');
    approveButton.disabled=busy||changed()||!complete()||!state.draft||['approved','type_changed'].includes(state.status);
    withdrawButton.disabled=busy||changed()||!state.approved||state.status==='withdrawn';
    saveButton.className=saveButton.disabled&&!approveButton.disabled?'':'primary';
    approveButton.className=saveButton.disabled&&!approveButton.disabled?'primary':'';
    refreshButton.disabled=busy;
    taskButton.disabled=busy;
    for(const lang of templateLanguages) for(const field of Object.values(fields[lang])) field.readOnly=busy;
  }
  async function refresh() {
    if(busy||changed()&&!confirm('Загрузить актуальные данные? Несохранённый ввод будет заменён.')) return;
    busy=true;updateButtons();
    try {state=await api(endpoint);busy=false;render();showStatus('Данные обновлены.');}
    catch(error) {showStatus(errorText(error),true);}
    finally {busy=false;updateButtons();}
  }
  async function save() {
    if(busy||saveButton.disabled) return;
    const wording=values();
    busy=true;updateButtons();
    try {
      state=await api(endpoint+'/draft',{method:'PUT',body:{type_revision:state.type.revision,revision:state.revision,...wording}});
      busy=false;render();showStatus('Черновик сохранён. Проверьте расчёт перед утверждением.');
    } catch(error){showStatus(errorText(error),true);}
    finally{busy=false;updateButtons();}
  }
  function scope(plan) {
    const s=plan.summary;
    const counters=[['Запчастей типа',s.parts],['Новых описаний',s.ready-s.refresh],['Обновлений описаний',s.refresh],
      ['На сверку',s.review],['Без изменений',s.none]];
    return el('div',{},el('dl',{class:'type-template-scope'},counters.map(([label,n])=>
      el('div',{},el('dt',{},label),el('dd',{},n)))),
      s.protected?el('p',{class:'help'},'Защищённые решения в карточках — '+s.protected+'.'):null,
      el('p',{},'После утверждения подходящие запчасти попадут в очередь обновления описаний. Новые запчасти этого подтверждённого типа будут использовать утверждённую версию.'),
      el('details',{},el('summary',{},'Проверить готовый текст RU / UA'),templateCopyPair(plan.copy)));
  }
  function decide(withdraw=false) {
    if(busy||changed()||(withdraw?withdrawButton.disabled:approveButton.disabled)) return;
    const opener=document.activeElement;
    const title=withdraw?'Отозвать шаблон':'Утвердить шаблон';
    const result=el('div',{class:'spec-report type-template-confirm'});
    const status=el('div',{class:'notice',role:'status',tabIndex:-1});
    const reasonField=inputField('Основание решения','template_reason',withdraw?'Отзыв шаблона типа':'Согласованы двуязычные формулировки типа',
      {id:'template-decision-reason',required:true,maxLength:500});
    const reason=reasonField.querySelector('input');
    reason.addEventListener('input',()=>reason.removeAttribute('aria-invalid'));
    let plan=null,saving=false;
    const commit=el('button',{type:'button',class:withdraw?'danger':'primary',disabled:!withdraw,onClick:apply},title);
    const close=el('button',{type:'button',autofocus:true,onClick:()=>dialog.close()},'Закрыть');
    const dialog=el('dialog',{class:'spec-decision type-template-decision','aria-labelledby':'type-template-decision-title',
      onCancel:event=>{if(saving)event.preventDefault();},onClose:()=>{
        dialog.remove();if(opener?.isConnected)opener.focus();
      }},el('h2',{id:'type-template-decision-title'},title+' · '+state.type.name),status,result,
      el('div',{class:'spec-confirm'},reasonField,el('div',{class:'actions'},commit,close)));
    const revision={type_revision:state.type.revision,revision:state.revision};
    function problem(error) {status.className='notice error';status.textContent=errorText(error);status.focus();}
    async function calculate() {
      commit.disabled=true;plan=null;status.className='notice';status.textContent='Проверяем карточки этого типа…';result.replaceChildren();
      try {
        const response=await api(endpoint+'/preview',{method:'POST',body:revision});
        if(!dialog.open)return;
        plan=response;status.textContent='Расчёт готов.';result.append(scope(plan));commit.disabled=false;
      } catch(error){
        if(!dialog.open)return;
        problem(error);
        if(error.status!==409) result.append(el('button',{type:'button',onClick:calculate},'Повторить расчёт'));
        else result.append(el('p',{class:'help'},'Закройте окно и обновите данные шаблона.'));
      }
    }
    async function apply() {
      if(saving||(!withdraw&&!plan))return;
      if(!reason.value.trim()) {
        reason.setAttribute('aria-invalid','true');problem(new Error('Укажите основание решения.'));reason.focus();return;
      }
      saving=true;close.disabled=commit.disabled=reason.disabled=true;
      status.className='notice';status.textContent=withdraw?'Отзываем версию шаблона…':'Сохраняем решение и ставим подходящие описания в очередь…';
      try {
        const next=await api(endpoint+(withdraw?'/withdraw':'/approve'),{method:'POST',body:{
          ...revision,...(!withdraw?{token:plan.token}:{}),reason:reason.value.trim(),
        }});
        state=next;
        dialog.close();
        render();
        showStatus(withdraw?'Шаблон отозван.':`Шаблон утверждён. Поставлено в очередь — ${next.queued??0}.`);
      } catch(error) {
        problem(error);close.disabled=reason.disabled=false;
        commit.disabled=error.status===409;
        if(error.status===409) result.append(el('p',{class:'help'},'Закройте окно и обновите данные шаблона.'));
      } finally {saving=false;}
    }
    if(withdraw) result.append(el('p',{},el('strong',{},'Автоматические описания этого типа будут сняты с витрины.')),
      el('p',{},'Ручные редакционные тексты и история шаблона сохраняются.'));
    host.append(dialog);dialog.showModal();
    if(!withdraw) calculate();
  }

  function history() {
    const methods={baseline:'Исходный шаблон',draft:'Черновик',codex_mcp:'Черновик Codex',approve:'Утверждение',withdraw:'Отзыв'};
    const items=state.history||[];
    if(!items.length)return el('p',{class:'muted'},'Изменений шаблона пока нет.');
    return el('div',{class:'type-template-history'},items.map(item=>{
      const wording=item.method==='approve' || item.method==='baseline' ? item.approved||item.draft : item.draft||item.approved;
      const heading=el('span',{class:'type-template-event'},el('strong',{},methods[item.method]||item.method),
        el('span',{class:'help'},'Версия '+item.revision+' · '+date(item.created_at)+(item.author?' · '+item.author:'')));
      if(!wording) return heading;
      return el('details',{},el('summary',{},heading),templateCopyPair(templatePreviewCopy(templateValues(wording))),
        manage?el('button',{type:'button',onClick:()=>{
          if(busy||changed()&&!confirm('Заменить несохранённые формулировки выбранной версией?')) return;
          const previous=templateValues(wording);
          for(const lang of templateLanguages) for(const {key} of templateFields) fields[lang][key].value=previous[lang][key];
          updatePreview();updateButtons();
          showStatus('Формулировки перенесены в редактор. Сохраните их как черновик.');fields.ru.name.focus();
        }},'Взять в редактор'):null);
    }));
  }
  let preview;
  function updatePreview(){preview.replaceChildren(templateCopyPair(templatePreviewCopy(values())));}
  function render() {
    if(page) page.querySelector('.toolbar h2').textContent='Шаблон RU / UA · '+state.type.name;
    baseline=templateValues(state.draft||state.approved);
    if(!state.draft&&!state.approved) baseline.ru.name=state.type.name;
    fields={ru:{},uk:{}};
    const form=el('form',{class:'type-template-form',onSubmit:event=>{event.preventDefault();save();}});
    const queue=state.queue;
    refreshButton=el('button',{type:'button',onClick:refresh},'Обновить данные');
    taskButton=el('button',{type:'button',onClick:()=>typeTemplateCodexTask(state.type,host)},'Задание для Codex');
    const status=el('div',{class:'type-template-meta'},typeTemplateStatus(state),
      state.approved_at?el('div',{class:'help'},'Последнее утверждение '+date(state.approved_at)):null,
      state.updated_at?el('div',{class:'help'},'Изменён '+date(state.updated_at)):null,
      el('div',{class:'actions'},refreshButton,manage?taskButton:null));
    const columns=el('div',{class:'fields type-template-pair'},templateLanguages.map(lang=>{
      const group=el('fieldset',{lang},el('legend',{},templateLanguageNames[lang]));
      for(const {key,labels,max} of templateFields) {
        const field=inputField(labels[lang],lang+'_'+key,baseline[lang][key],{
          id:'template-'+lang+'-'+key,readOnly:!manage,maxLength:max,...(key==='name'?{}:{tag:'textarea',rows:3}),
        });
        const control=field.querySelector('input,textarea');fields[lang][key]=control;
        control.addEventListener('input',()=>{updatePreview();updateButtons();});
        group.append(field);
      }
      return group;
    }));
    preview=el('div',{class:'type-template-preview-body'});
    saveButton=el('button',{type:'submit',class:'primary'},'Сохранить черновик');
    approveButton=el('button',{type:'button',onClick:()=>decide()},'Проверить и утвердить');
    withdrawButton=el('button',{type:'button',class:'danger',onClick:()=>decide(true)},'Отозвать шаблон');
    const actions=el('div',{class:'actions type-template-actions'},saveButton,approveButton,withdrawButton);
    form.append(columns,manage?actions:null);
    const activeDifferent=state.approved&&state.draft&&JSON.stringify(templateValues(state.approved))!==JSON.stringify(templateValues(state.draft));
    const active=activeDifferent?el('details',{class:'type-template-active'},el('summary',{},
      (['approved','draft_with_approved'].includes(state.status)?'Действующая версия':'Последняя утверждённая версия')+' · '+state.approved_revision),
      templateCopyPair(templatePreviewCopy(templateValues(state.approved)))):null;
    const queueBox=queue&&queue.total?el('section',{class:'type-template-queue'},el('h3',{},'Очередь описаний'),
      el('p',{},'Обработано '+queue.finished+' из '+queue.total+' · применено '+queue.applied+
        ' · ожидают '+queue.pending+(queue.failed?' · ошибки '+queue.failed:'')),
      el('progress',{max:queue.total,value:queue.finished,'aria-label':'Выполнение очереди описаний'})):null;
    const coverage=state.coverage?el('p',{class:'type-template-coverage'},'Карточек этого типа — '+state.coverage.parts+
      ' · Автоописания на витрине — '+state.coverage.active+' · По текущей версии — '+state.coverage.current):null;
    body.replaceChildren(...[status,coverage,queueBox,state.status==='type_changed'?el('p',{class:'notice'},'Тип изменён. Проверьте формулировки и сохраните черновик под актуальным названием типа.'):null,
      el('p',{class:'help'},'Для утверждения нужны название, краткое описание и назначение на обоих языках. Особенности и дополнительные проверки можно оставить пустыми. Общая рекомендация о сверке артикула и VIN добавится автоматически.'),
      manage?el('p',{class:'help'},'Указывайте только общие свойства типа, без данных отдельной запчасти, внешних ссылок и разметки.'):null,
      form,el('details',{class:'type-template-preview-section',open:true},el('summary',{},'Предпросмотр текста RU / UA'),preview),active,
      el('details',{class:'type-template-history-section'},el('summary',{},'История изменений · '+(state.history||[]).length),history())].filter(Boolean));
    updatePreview();updateButtons();
  }
  const back=catalogLink('К типам',catalogPath('types'),{onClick:event=>{
    if(busy||changed()&&!confirm('Выйти без сохранения черновика?'))event.preventDefault();
  }});
  render();
  page=section('Шаблон RU / UA · '+state.type.name,host,el('div',{class:'actions'},back,
    manage?catalogLink('Изменить тип',catalogPath('types',entry.id),{onClick:event=>{
      if(busy||changed()&&!confirm('Выйти без сохранения черновика?'))event.preventDefault();
    }}):null));
  return page;
}
