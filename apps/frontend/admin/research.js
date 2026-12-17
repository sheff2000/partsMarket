'use strict';

async function researchSettings() {
  const config=await api('/api/research/settings');
  const current=config.models.find(m=>m.id===config.model);
  const provider=catalogSelect('Провайдер','provider',[['openai','OpenAI'],['anthropic','Anthropic · Claude']],current?.provider || 'openai');
  const model=catalogSelect('Модель','model',[]);
  const providerInput=provider.querySelector('select'), select=model.querySelector('select');
  providerInput.disabled=select.disabled=!config.admin;
  const hint=el('p',{class:'pm-hint',role:'status'}), credentials=el('div');
  select.onchange=()=>{hint.textContent=config.models.find(m=>m.id===select.value)?.hint || '';};
  function refresh() {
    const key=providerInput.value;
    const info=config.providers[key];
    select.replaceChildren(...config.models.filter(m=>m.provider===key).map(m=>el('option',{value:m.id,selected:m.id===config.model},m.name)));
    select.onchange();
    credentials.replaceChildren(badge(info.configured?'Ключ задан':'Нет ключа',info.configured));
    if (config.admin && info.editable) credentials.append(inputField(info.configured?'Заменить ключ API (необязательно)':'Ключ API','key','',{
      type:'password', autoComplete:'new-password', placeholder:key==='anthropic'?'sk-ant-…':'sk-…',maxLength:500 }));
    credentials.append(el('p',{class:'help'},key==='anthropic'?'Требуется ключ Claude API с доступом к веб-поиску.':'Требуется доступ к Responses API с веб-поиском.',
      ' Ключи провайдеров хранятся отдельно. Доступность модели зависит от аккаунта.'));
  }
  providerInput.onchange=refresh; refresh();
  const form=el('form',{class:'research-settings',onSubmit:event=>{
    event.preventDefault();
    catalogSubmit(form,async hash=>{
      const values=formValues(form);
      await api('/api/research/settings',{method:'PUT',body:{enabled:!!values.enabled,model:values.model,
        daily_limit:Number(values.daily_limit),revision:config.revision,...(values.key ? {key:values.key} : {})}});
      if (location.hash===hash) await renderPage('Настройки сохранены. Платный запрос не выполнялся.');
    });
  }},el('div',{class:'fields'},provider,model),hint,credentials,
    el('div',{class:'fields'},inputField('Лимит запусков на день','daily_limit',config.daily_limit,{type:'number',min:1,max:1000,required:true,disabled:!config.admin}),
      el('div',{},el('strong',{},'Сегодня · ',config.used,' из ',config.daily_limit),el('p',{class:'help'},'Часовой пояс Киева. Каждый перевод и каждый поиск учитываются отдельно.'))),
    el('label',{class:'check'},el('input',{type:'checkbox',name:'enabled',checked:config.enabled,disabled:!config.admin}),'Включить поиск и перевод'),
    el('p',{class:'help'},'Для поиска отправляются бренд и номер. Для перевода — сохранённые русские тексты. До 8 обращений к веб-поиску на запуск. При смене модели незапущенные задания прежней модели остановятся.'),
    config.admin ? el('button',{type:'submit',class:'primary catalog-write'},'Сохранить настройки') : null);
  return section('Настройки ИИ',form);
}

async function researchPanel(part,actions) {
  const path='/api/research/parts/'+part.id;
  const host=el('div',{class:'research-panel'});
  const manage=has('catalog.manage');
  const labels={classification:'Классификация',text:'Описание',translation:'Перевод'};
  const button=(text,onClick)=>el('button',{type:'button',onClick},text);
  let config, page=1, timer, version=0;
  const watching=new Set();
  function update(next=page) {
    page=next;
    load().catch(error=>{if(host.isConnected) notice(errorText(error),'error');});
  }
  function renderRun(run) {
    const result=run.result;
    const usable=manage && !run.stale && !run.dismissed_at && run.status==='completed';
    const state=run.expired?'Прерван':run.status==='running'?(run.dispatched_at?'Выполняется':'В очереди'):run.status==='failed'?'Ошибка':
      run.dismissed_at?'Отклонено':run.stale?'Данные изменились':'Завершено';
    const info=el('details',{class:'research-run'},el('summary',{},labels[run.block],' · ',state,' · ',date(run.started_at)),
      el('p',{class:'help'},run.author,' · ',run.brand,' ',run.number,' · ',run.model,
        run.usage?' · Поиск: '+run.usage.web_calls+' · Токены: '+(run.usage.input_tokens??'—')+' / '+(run.usage.output_tokens??'—'):''),
      run.error?el('p',{class:'notice error'},run.error):null);
    if (!result) return info;
    if (result.uncertainty) info.append(el('p',{class:'notice'},result.uncertainty));
    if (run.block!=='classification') {
      info.append(el('strong',{},result.name),el('p',{},result.aliases.join(' · ')),el('p',{},result.short_description),
        el('p',{class:'content-copy'},result.description));
      if (usable && run.block==='text' && partLanguages[run.language]) info.append(button('Взять этот вариант в редактор',
        ()=>actions.text(run.language,{...result,urls:result.sources.map(s=>s.url)})));
    } else {
      function proposal(kind,names) {
        return el('div',{class:'tax-row'},el('strong',{},names.join(' / ')),usable?button(kind==='types'?'Выбрать тип':'Выбрать путь',
          ()=>{actions.show('taxonomy');actions.classification(kind,names);}):null);
      }
      if (result.part_type) info.append(proposal('types',[result.part_type]));
      for (const names of result.category_paths) info.append(proposal('categories',names));
    }
    for (const source of result.sources||[]) info.append(el('div',{class:'research-source'},sourceLink(source),el('div',{},source.findings)));
    if (usable && run.block!=='translation') info.append(button('Отклонить предложение',e=>{
      if(!confirm('Отклонить предложение? Уже сохранённые материалы останутся.')) return;
      catalogSubmit(e.currentTarget,async()=>{await api(path+'/'+run.id+'/dismiss',{method:'POST',body:{}});await load();});
    }));
    return info;
  }
  actions.start=async (block,extra={})=>{
    const response=await api(path,{method:'POST',body:{block,settings_revision:config.revision,part_revision:part.revision,
      brand_revision:part.brand_revision,...extra}});
    watching.add(response.id);
    page=1;
    await load();
  };
  async function load() {
    clearTimeout(timer);
    const n=++version;
    const [settings,data]=await Promise.all([api('/api/research/settings'),api(path+'?page='+page)]);
    if(n!==version) return;
    config=settings;
    const running=data.runs.filter(r=>r.status==='running'&&!r.expired);
    for(const run of running) watching.add(run.id);
    for(const run of data.runs) {
      if (run.status!=='running' && watching.delete(run.id) && run.status==='completed') await actions.reloadContent(run.block);
    }
    function launch(block) {
      const b=button(block==='text'?'Найти описание':'Подобрать категории',()=>{
        if(!confirm('Платный поиск · '+config.model+'\n'+part.brand_name+' '+part.numbers.find(n=>n.is_primary).number+' · '+labels[block]+'?')) return;
        catalogSubmit(b,()=>actions.start(block));
      });
      b.disabled=!config.enabled||!config.configured||config.used>=config.daily_limit||running.some(r=>r.block===block);
      return b;
    }
    const latest=data.runs[0];
    const history=el('details',{class:'pm-history',open:page>1 || !!host.querySelector('.pm-history[open]')},
      el('summary',{},'История и варианты'),...data.runs.map(renderRun),
      el('div',{class:'actions'},page>1?button('Новее',()=>update(page-1)):null,data.more?button('Старее',()=>update(page+1)):null));
    const show=run=>{
      history.open=true;
      const item=history.querySelectorAll('.research-run')[data.runs.indexOf(run)];
      item.open=true;item.scrollIntoView({block:'nearest'});
    };
    const lastTax=data.runs.find(r=>r.block==='classification'&&r.status==='completed'&&!r.stale&&!r.dismissed_at);
    const lastText=data.runs.find(r=>r.block==='text'&&r.status==='completed'&&!r.stale&&!r.dismissed_at);
    const feedback=el('div',{class:'pm-feedback',role:'status'});
    if(running.length) feedback.textContent='В работе · '+running.map(r=>labels[r.block]).join(', ')+'. Можно перейти к другой детали.';
    else if(latest?.error) feedback.append(el('span',{class:'pm-error'},latest.error));
    else if(latest?.result?.uncertainty) feedback.textContent=latest.result.uncertainty;
    host.replaceChildren(el('div',{class:'pm-ai-tools'},el('div',{},el('strong',{},'Поиск с ИИ'),el('div',{class:'help'},
      !config.enabled||!config.configured?'Настройте ключ и включите ИИ':config.model+' · '+config.used+' из '+config.daily_limit+' запусков')),
      manage?el('div',{class:'actions'},launch('text'),launch('classification')):null,catalogLink('Настройки','#catalog/research')),
      feedback,el('div',{class:'actions pm-results'},lastText?button('Результат поиска',()=>show(lastText)):null,
        lastTax?button('Предложение по категориям',()=>show(lastTax)):null),data.runs.length?history:el('span'));
    if (running.length) timer=setTimeout(()=>{if(host.isConnected)update();},3000);
  }
  try {await load();} catch {host.append('Поиск временно недоступен. ',button('Повторить',()=>update()));}
  return host;
}
