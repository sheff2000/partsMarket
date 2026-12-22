'use strict';

async function configurationPage() {
  const general=has('configuration.manage');
  const front=has('storefront.read')||has('storefront.manage');
  const selected=front && (!general || location.hash==='#configuration/storefront');
  const tab=(href,title,active)=>el('a',{href,...(active?{class:'active','aria-current':'page'}:{})},title);
  const tabs=el('nav',{class:'catalog-tabs','aria-label':'Настройки магазина'},
    general && tab('#configuration','Общие',!selected),
    front && tab('#configuration/storefront','Настройка фронта',selected));
  const panel=el('div');
  try { panel.append(await (selected?storefrontSettingsPanel():generalConfiguration())); }
  catch(e) { panel.append(el('p',{class:'notice error',role:'alert'},errorText(e))); }
  return el('div',{},tabs,panel);
}

async function generalConfiguration() {
  const path='/api/configuration/usd-rate';
  let current=await api(path);
  const format=rate=>rate.replace('.',',');
  const amount=el('strong',{class:'rate-current'});
  const meta=el('div',{class:'muted rate-meta'});
  const field=inputField('Курс за 1 USD, грн','rate','',{type:'text',inputMode:'decimal',required:true,
    autoComplete:'off','aria-describedby':'rate-help rate-error'});
  const input=field.querySelector('input');
  const save=el('button',{type:'submit',class:'primary'},'Сохранить курс');
  const feedback=el('div',{role:'status',class:'rate-feedback'});
  const error=el('div',{id:'rate-error',role:'alert',class:'rate-error'});
  const reload=el('button',{type:'button',hidden:true},'Загрузить актуальный курс');
  const form=el('form',{class:'rate-form',noValidate:true},
    el('div',{class:'rate-row'},field,save),error,reload,feedback,
    el('p',{id:'rate-help',class:'help'},'При открытии предпросмотра цены в USD пересчитываются по этому курсу. Из доступных РРЦ выбирается минимальная в гривнах.'));
  function display(data) {
    current=data;
    amount.textContent='1 USD = '+format(data.rate)+' грн';
    meta.textContent=(data.author?'Обновил '+data.author:'Начальное значение')+' · '+date(data.updated_at);
    input.value=format(data.rate);
    input.removeAttribute('aria-invalid');
    error.textContent='';
    reload.hidden=true;
  }
  function valid() {
    const raw=input.value.trim();
    const ok=/^\d{1,4}(?:[.,]\d{1,6})?$/.test(raw) && /[1-9]/.test(raw);
    input.setAttribute('aria-invalid',String(!ok));
    error.textContent=ok?'':'Введите курс больше нуля и меньше 10 000. Допустимо до 6 знаков после запятой или точки.';
    return ok;
  }
  input.oninput=()=>{
    feedback.textContent='';
    if(input.getAttribute('aria-invalid')==='true')valid();
  };
  input.onblur=()=>{if(reload.hidden)valid();};
  async function update(readOnly) {
    if(form.inert)return;
    if(!readOnly && !valid()){input.focus();return;}
    form.inert=true;
    feedback.textContent=readOnly?'Загрузка…':'Сохранение…';
    try {
      const result=await api(path,readOnly?{}:{method:'PUT',body:{revision:current.revision,rate:input.value.trim()}});
      display(result);
      feedback.textContent=readOnly?'Курс обновлён из базы.':'Курс сохранён.';
    } catch(e) {
      feedback.textContent='';
      error.textContent=errorText(e);
      if(e.status===409)reload.hidden=false;
    } finally {
      form.inert=false;
      (reload.hidden?input:reload).focus({preventScroll:true});
    }
  }
  form.onsubmit=e=>{e.preventDefault();update(false);};
  reload.onclick=()=>update(true);
  display(current);
  const limit=el('div');
  try {
    const config=await api(researchLimitPath);
    limit.append(el('form',{onSubmit:event=>{
      event.preventDefault();
      saveResearchLimit(event.currentTarget,config);
    }},researchLimitFields(config,true),el('button',{type:'submit',class:'primary catalog-write'},'Сохранить лимит')));
  } catch(e) {
    limit.append(el('p',{class:'notice error'},errorText(e)));
  }
  return el('div',{},section('Актуальный курс',el('div',{class:'rate-settings'},amount,meta,form)),
    section('Поиск с ИИ',limit));
}
