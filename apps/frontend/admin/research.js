'use strict';

const providerNames = { openai:'OpenAI', anthropic:'Anthropic · Claude' };

function researchPicker(config, defaults, onChange) {
  const current = config.models.find(m => m.id === config.model);
  const suffix = defaults ? ' по умолчанию' : '';
  const provider = catalogSelect('Провайдер'+suffix,'provider',Object.entries(providerNames).map(([key,name]) =>
    [key,name+(!defaults && !config.providers[key].configured ? ' · нет ключа' : '')]),current?.provider);
  const model = catalogSelect('Модель'+suffix,'model',[]);
  const providerInput = provider.querySelector('select'), select = model.querySelector('select');
  const hint = el('p',{class:'pm-hint',role:'status'});
  providerInput.disabled = select.disabled = defaults && !config.admin;
  function update() {
    hint.textContent = config.models.find(m => m.id === select.value)?.hint || '';
    onChange(providerInput.value,select.value);
  }
  function refresh() {
    select.replaceChildren(...config.models.filter(m => m.provider === providerInput.value)
      .map(m => el('option',{ value:m.id,selected:m.id===config.model },m.name)));
    update();
  }
  providerInput.onchange = refresh;
  select.onchange = update;
  refresh();
  return [el('div',{class:'fields'},provider,model),hint];
}

// The model and settings revision are taken from the same confirmation, even if a panel polls in the background.
async function researchOrder({title,detail,batchSize,translation=false,approval='',replace=false}) {
  const hash = location.hash;
  const config = await api('/api/research/settings');
  if (location.hash !== hash) return null;
  const remaining = Math.max(0,config.daily_limit-config.used);
  const problem = el('p',{class:'notice error',role:'status'});
  const launch = el('button',{type:'submit',class:'primary'},translation ? title : 'Запустить поиск');
  const current = config.models.find(m => m.id === config.model);
  const picker = researchPicker(config,false,(key,model) => {
    problem.textContent = !config.enabled ? 'ИИ выключен в настройках.' :
      !config.providers[key].configured ? 'Для этого провайдера нужен ключ API. Выберите другого или добавьте ключ в настройках ИИ.' :
      !remaining ? 'Дневной лимит исчерпан.' : !model ? 'Выберите модель.' : '';
    launch.disabled = !!problem.textContent;
  });
  const dialog = el('dialog',{class:'pm-order','aria-labelledby':'pm-order-title'});
  const form = el('form',{},
    el('h2',{id:'pm-order-title'},title),el('p',{class:'muted'},detail),
    approval ? el('p',{},approval) : null,
    replace ? el('p',{class:'notice'},'Успешный перевод заменит текущую украинскую версию черновиком.') : null,
    picker,
    el('p',{class:'help'},'По умолчанию — ',current ? providerNames[current.provider]+' / '+current.name : config.model,
      '. Выбор действует только для этого запуска.'),
    el('div',{class:'pm-cost'},el('strong',{},batchSize ? 'Платных запусков — до '+batchSize : 'Один платный запрос'),
      el('span',{},'Осталось сегодня — ',remaining,' из ',config.daily_limit)),
    batchSize ? el('p',{class:'help'},'Заполненные позиции и повторы пропускаются. Если лимита не хватит, группа не запустится.') : null,
    translation ? el('p',{class:'help'},'Провайдер получит сохранённый русский текст. Перевод выполняется без веб-поиска.') : null,
    problem);
  dialog.append(form);
  return new Promise(resolve => {
    let choice = null;
    const cancel = () => dialog.close();
    const actions = el('div',{class:'actions'},
      el('button',{type:'button',onClick:cancel},'Отмена'),
      translation ? el('button',{type:'button',onClick:()=>{choice={saveOnly:true};dialog.close();}},
        approval ? 'Утвердить без перевода' : 'Сохранить без перевода') : null,launch);
    form.append(actions);
    form.onsubmit = event => {
      event.preventDefault();
      if (launch.disabled) return;
      choice = { model:form.elements.namedItem('model').value,settings_revision:config.revision };
      dialog.close();
    };
    dialog.onclose = () => {
      window.removeEventListener('hashchange',cancel);
      dialog.remove();
      resolve(location.hash === hash ? choice : null);
    };
    window.addEventListener('hashchange',cancel);
    document.body.append(dialog);
    dialog.showModal();
  });
}

async function researchSettings() {
  const config=await api('/api/research/settings');
  const credentials=el('div');
  let lastProvider;
  const picker=researchPicker(config,true,key=>{
    if (lastProvider===key) return;
    lastProvider=key;
    const info=config.providers[key];
    credentials.replaceChildren(badge(info.configured?'Ключ задан':'Нет ключа',info.configured));
    if (config.admin && info.editable) credentials.append(inputField(info.configured?'Заменить ключ API (необязательно)':'Ключ API','key','',{
      type:'password', autoComplete:'new-password', placeholder:key==='anthropic'?'sk-ant-…':'sk-…',maxLength:500 }));
    credentials.append(el('p',{class:'help'},key==='anthropic'?'Требуется ключ Claude API с доступом к веб-поиску.':'Требуется доступ к Responses API с веб-поиском.',
      ' Ключи провайдеров хранятся отдельно. Доступность модели зависит от аккаунта.'));
  });
  const form=el('form',{class:'research-settings',onSubmit:event=>{
    event.preventDefault();
    catalogSubmit(form,async hash=>{
      const values=formValues(form);
      await api('/api/research/settings',{method:'PUT',body:{enabled:!!values.enabled,model:values.model,
        daily_limit:Number(values.daily_limit),revision:config.revision,...(values.key ? {key:values.key} : {})}});
      if (location.hash===hash) await renderPage('Настройки сохранены. Платный запрос не выполнялся.');
    });
  }},picker,credentials,
    el('div',{class:'fields'},inputField('Лимит запусков на день','daily_limit',config.daily_limit,{type:'number',min:1,max:1000,required:true,disabled:!config.admin}),
      el('div',{},el('strong',{},'Сегодня · ',config.used,' из ',config.daily_limit),el('p',{class:'help'},'Часовой пояс Киева. Каждый перевод и каждый поиск учитываются отдельно.'))),
    el('label',{class:'check'},el('input',{type:'checkbox',name:'enabled',checked:config.enabled,disabled:!config.admin}),'Включить поиск и перевод'),
    el('p',{class:'help'},'Для поиска отправляются бренд и номер. Для перевода — сохранённые русские тексты. До 8 обращений к веб-поиску на запуск. Перед каждым запуском можно выбрать другого провайдера и модель. Изменение настроек по умолчанию не меняет задания в очереди.'),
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
    const info=el('details',{class:'research-run'},el('summary',{},labels[run.block],' · ',state,' · ',config.models.find(m=>m.id===run.model)?.name || run.model,' · ',date(run.started_at)),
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
  actions.start=async (block,selection,extra={})=>{
    const response=await api(path,{method:'POST',body:{block,...selection,part_revision:part.revision,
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
      const title=block==='text'?'Найти описание':'Подобрать категории';
      const b=button(title,()=>catalogSubmit(b,async()=>{
        const choice=await researchOrder({title,detail:part.brand_name+' · '+part.numbers.find(n=>n.is_primary).number});
        if (choice) await actions.start(block,choice);
      }));
      b.disabled=running.some(r=>r.block===block);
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
      !config.enabled?'ИИ выключен в настройках':'По умолчанию — '+config.model+' · '+config.used+' из '+config.daily_limit+' запусков')),
      manage?el('div',{class:'actions'},launch('text'),launch('classification')):null,catalogLink('Настройки','#catalog/research')),
      feedback,el('div',{class:'actions pm-results'},lastText?button('Результат поиска',()=>show(lastText)):null,
        lastTax?button('Предложение по категориям',()=>show(lastTax)):null),data.runs.length?history:el('span'));
    if (running.length) timer=setTimeout(()=>{if(host.isConnected)update();},3000);
  }
  try {await load();} catch {host.append('Поиск временно недоступен. ',button('Повторить',()=>update()));}
  return host;
}
