'use strict';

function previewTranslations(id,data,onSave,onClose) {
  const dialog=el('dialog',{class:'fit-editor pv-translations','aria-labelledby':'pv-translation-title'});
  const path='/api/preview/parts/'+id;
  const labels={classification:'Тип и рубрики',identification:'Идентификация',specifications:'Характеристики',
    media:'Фото и схемы',fitment:'Автомобили',relations:'Связанные детали'};
  let timer,busy=false,edited=false;
  const close=()=>{
    if(!busy && (!edited || confirm('Закрыть без сохранения правок перевода?'))) dialog.close();
  };
  const leave=()=>dialog.close();
  const basis=()=>({part_revision:data.part_revision,brand_revision:data.brand_revision});
  function render(message='') {
    const {items,count,token,running,error,parked,resume_allowed,model}=data.translations;
    const missing=items.filter(t=>!t.value),approved=items.filter(t=>t.value);
    const feedback=el('div',{class:'pv-warning',role:'alert'});
    const status=el('div',{role:'status',class:'help'},message||(running?'Идёт перевод. Окно можно закрыть.':
      parked?(resume_allowed?'Перевод приостановлен. Можно продолжить зарезервированный запрос.':'Перевод приостановлен до возвращения карточки.'):missing.length?error:''));
    const submit=el('button',{type:'submit',class:'primary'});
    const translate=el('button',{type:'button',onClick:order},parked?'Продолжить перевод':'Перевести с ИИ · '+count);
    const all=el('input',{type:'checkbox'});
    const controls=el('div',{class:'actions'},
      missing.some(t=>t.draft)?el('label',{class:'check'},all,'Выбрать переводы ИИ'):null,
      count&&!running?translate:null);
    const fields=[];
    function group(list) {
      return Object.entries(labels).map(([block,title])=>{
        const entries=list.filter(t=>t.block===block);
        if(!entries.length) return null;
        return el('section',{},el('h4',{},title),entries.map(t=>{
          const label=t.context+' · '+t.source;
          const check=el('input',{type:'checkbox','aria-label':'Утвердить · '+label});
          const input=el('textarea',{lang:'uk',rows:t.source.length>65?3:1,maxLength:2400,
            value:t.value||t.draft,'aria-label':'Украинский перевод · '+label,placeholder:'Введите перевод'});
          fields.push({t,input,check});
          input.oninput=()=>{check.checked=!!input.value.trim() && input.value.trim()!==t.value;sync();};
          check.onchange=update;
          return el('div',{class:'pv-phrase'},check,el('label',{htmlFor:'phrase-'+t.key},
            el('small',{},t.context,t.shared?' · Общий словарь':'',t.draft?' · ИИ':''),el('span',{lang:'ru'},t.source)),
            Object.assign(input,{id:'phrase-'+t.key}));
        }));
      });
    }
    function selected() {
      return fields.filter(f=>f.check.checked).map(({t,input})=>({key:t.key,revision:t.revision,value:input.value.trim()}));
    }
    function update() {
      edited=fields.some(({t,input})=>input.value.trim()!==(t.value||t.draft));
      const drafts=fields.filter(f=>f.t.draft && !f.check.disabled);
      const checked=drafts.filter(f=>f.check.checked).length;
      all.checked=checked>0 && checked===drafts.length;
      all.indeterminate=checked>0 && checked<drafts.length;
      const rows=selected();
      submit.textContent='Утвердить выбранные · '+rows.length;
      const large=rows.length>100 || new Blob([JSON.stringify(rows)]).size>31500;
      feedback.textContent=large?'Выберите меньше строк за один раз.':'';
      submit.disabled=!rows.length || large;
      translate.disabled=edited || !!rows.length || !!parked&&!resume_allowed;
    }
    all.onchange=()=>{
      for(const f of fields) if(f.t.draft && !f.check.disabled) f.check.checked=all.checked;
      update();
    };
    const main=el('div',{class:'fit-fields'},el('h3',{id:'pv-translation-title',tabIndex:-1},'Переводы RU → UA · ',data.card.brand,' ',data.card.number),
      el('p',{class:'help'},'Утверждено ',approved.length,' из ',items.length,'. Общий словарь применяется во всех карточках. Остальные переводы относятся к этой детали.'),
      el('p',{class:'help'},'Сверьте числа, коды и ограничения. Отметьте строки для утверждения. При вводе перевод отмечается автоматически.'),
      controls,status,group(missing),
      approved.length?el('details',{open:!missing.length},el('summary',{},'Утверждённые переводы · ',approved.length),group(approved)):null);
    const form=el('form',{},main,el('div',{class:'actions'},feedback,submit,el('button',{type:'button',onClick:close},'Закрыть')));
    function sync() {
      for(const {t,input,check} of fields) {
        check.disabled=!input.value.trim() || input.value.trim()===t.value;
        if(check.disabled) check.checked=false;
      }
      update();
    }
    form.onsubmit=async event=>{
      event.preventDefault();
      if(busy || submit.disabled) return;
      const unsaved=fields.find(f=>!f.check.checked && f.input.value.trim()!==(f.t.value||f.t.draft));
      if(unsaved && !confirm('В неотмеченных строках есть правки. Сохранить только отмеченные и отбросить остальные?')) return;
      const entries=selected();
      busy=true;form.inert=true;
      try {
        data=await api(path+'/translations',{method:'PUT',body:{...basis(),items:entries}});
        onSave(data);
        edited=false;
        if(data.translations.items.every(t=>t.value)) dialog.close();
        else render('Выбранные переводы утверждены.');
      } catch(e) {feedback.textContent=errorText(e);}
      finally {busy=false;form.inert=false;}
    };
    async function order() {
      if(busy || translate.disabled) return;
      busy=true;
      try {
        const choice=await researchOrder({title:'Перевести поля карточки',detail:data.card.brand+' '+data.card.number+
          ' · Строк без перевода в этом запросе · '+count,localization:true,resume:parked?{model}:null});
        if(!choice || !dialog.open) return;
        form.inert=true;
        await api('/api/research/parts/'+id,{method:'POST',body:{...basis(),...choice,block:'localization',phrase_token:token}});
        data.translations.running=true;
        data.translations.parked=false;
        render();
      } catch(e) {feedback.textContent=errorText(e);}
      finally {busy=false;form.inert=false;}
    }
    dialog.replaceChildren(form);
    sync();
    clearTimeout(timer);
    if(running) {
      main.querySelectorAll('input,textarea').forEach(input=>{input.disabled=true;});
      const poll=async()=>{
        if(!dialog.open) return;
        try {
          const next=await api(path);
          if(!dialog.open) return;
          if(next.translations.running) {timer=setTimeout(poll,3000);return;}
          data=next;onSave(data);render(data.translations.error||'Перевод готов. Проверьте предложенные строки.');
        } catch(e) {feedback.textContent=errorText(e)+' Закройте окно и повторите проверку.';}
      };
      timer=setTimeout(poll,2000);
    }
    if(dialog.open) main.querySelector('h3').focus();
  }
  dialog.oncancel=e=>{e.preventDefault();close();};
  dialog.onclose=()=>{clearTimeout(timer);window.removeEventListener('hashchange',leave);dialog.remove();onClose();};
  window.addEventListener('hashchange',leave);
  render();document.body.append(dialog);dialog.showModal();
}
