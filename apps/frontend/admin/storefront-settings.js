'use strict';

async function storefrontSettingsPanel() {
  const path='/api/configuration/storefront';
  let current=await api(path);
  const fallback=current.defaults.page_size;
  const {min,max}=current.limits.page_size;
  const value=el('strong',{class:'rate-current'});
  const meta=el('div',{class:'muted rate-meta'});
  const help=el('p',{class:'help'},'Настройка действует в каталоге, категориях и результатах поиска при следующей загрузке. Если подходящих деталей меньше, витрина покажет только их.');
  const body=el('div',{class:'rate-settings'},value,meta,help);
  const panel=section('Карточки на странице',body);
  function display() {
    value.textContent='До '+(current.page_size??fallback)+' шт.'+(current.page_size===null?' · по умолчанию':'');
    meta.textContent=current.author?'Обновил '+current.author+' · '+date(current.updated_at):'Начальное значение';
  }
  display();
  if(!has('storefront.manage')) {
    body.append(el('p',{class:'muted'},'Доступен только просмотр.'));
    return panel;
  }
  const field=inputField('Количество карточек','page_size',current.page_size??fallback,{
    type:'number',inputMode:'numeric',min,max,step:1,required:true,'aria-describedby':'front-help front-error',
  });
  const input=field.querySelector('input');
  const error=el('div',{id:'front-error',class:'rate-error',role:'alert'});
  const feedback=el('div',{class:'rate-feedback',role:'status'});
  const save=el('button',{type:'submit',class:'primary'},'Сохранить');
  const reset=el('button',{type:'button'},'По умолчанию ('+fallback+')');
  const reload=el('button',{type:'button',hidden:true},'Загрузить актуальные значения');
  const form=el('form',{class:'rate-form',noValidate:true},
    el('div',{class:'rate-row'},field,save,reset),
    el('p',{id:'front-help',class:'help'},'Целое число от '+min+' до '+max+'. Чтобы применить значение, нажмите «Сохранить».'),
    error,reload,feedback);
  body.append(form);
  function valid() {
    const ok=/^\d+$/.test(input.value) && input.valueAsNumber>=min && input.valueAsNumber<=max;
    input.setAttribute('aria-invalid',String(!ok));
    error.textContent=ok?'':'Введите целое число от '+min+' до '+max+'.';
    return ok;
  }
  input.oninput=()=>{
    feedback.textContent='';
    if(input.getAttribute('aria-invalid')==='true') valid();
  };
  reset.onclick=()=>{
    input.value=fallback;
    input.oninput();
    input.focus();
  };
  async function update(readOnly) {
    if(form.inert) return;
    if(!readOnly && !valid()) { input.focus(); return; }
    form.inert=true;
    feedback.textContent=readOnly?'Загрузка…':'Сохранение…';
    try {
      const size=input.valueAsNumber;
      current=await api(path,readOnly?{}:{method:'PUT',body:{
        revision:current.revision,page_size:size===fallback?null:size,
      }});
      display();
      input.value=current.page_size??fallback;
      input.removeAttribute('aria-invalid');
      error.textContent='';
      reload.hidden=true;
      feedback.textContent=readOnly?'Загружены актуальные значения.':'Настройки витрины сохранены.';
    } catch(e) {
      feedback.textContent='';
      error.textContent=errorText(e);
      reload.hidden=e.status!==409;
    } finally {
      form.inert=false;
      (reload.hidden?input:reload).focus();
    }
  }
  form.onsubmit=e=>{e.preventDefault();update(false);};
  reload.onclick=()=>update(true);
  return panel;
}
