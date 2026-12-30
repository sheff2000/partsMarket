'use strict';

const researchLabels={locate:'Поиск на схеме',classification:'Классификация',text:'Описание',translation:'Перевод текста',localization:'Перевод полей',specifications:'Характеристики',media:'Фото и схемы',fitment:'Автомобили',relations:'Связи деталей'};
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
async function researchOrder({title,detail,batchSize,translation=false,localization=false,vision=false,approval='',replace=false,resume=null}) {
  const hash = location.hash;
  const config = await api('/api/research/settings');
  if (location.hash !== hash) return null;
  const remaining = Math.max(0,config.daily_limit-config.used);
  const problem = el('p',{class:'notice error',role:'status'});
  const launch = el('button',{type:'submit',class:'primary'},resume?(vision?'Продолжить распознавание':translation||localization?'Продолжить перевод':'Продолжить поиск'):vision?'Распознать':translation || localization ? title : 'Запустить поиск');
  const current = config.models.find(m => m.id === (resume?.model||config.model));
  const cost = el('strong',{},resume?'Запуск уже зарезервирован':'Один платный запрос');
  const blocks = batchSize ? checks('blocks',[
    {id:'text',label:'Описание (отдельный поиск)'},{id:'classification',label:'Тип и рубрики'},
    {id:'specifications',label:'Характеристики'},{id:'media',label:'Фото и схемы'},{id:'fitment',label:'Автомобили'},
    {id:'relations',label:'Замены и связи'},
  ],['classification','specifications','media','fitment','relations']) : null;
  function updateOrder() {
    const count=blocks?.querySelectorAll('input:checked').length;
    if (blocks) cost.textContent=count ? 'Платных запусков — до '+batchSize*count : 'Выберите хотя бы один блок';
    launch.disabled=!!problem.textContent || count===0;
  }
  if (blocks) blocks.onchange=updateOrder;
  const picker = resume?el('div',{class:'field'},el('strong',{},current?providerNames[current.provider]+' / '+current.name:resume.model),
    el('input',{type:'hidden',name:'model',value:resume.model})):researchPicker(config,false,(key,model) => {
    problem.textContent = !config.enabled ? 'ИИ выключен в настройках.' :
      !config.providers[key].configured ? 'Для этого провайдера нужен ключ API. Выберите другого или добавьте ключ в настройках ИИ.' :
      !remaining ? 'Дневной лимит исчерпан.' : !model ? 'Выберите модель.' : '';
    updateOrder();
  });
  if(resume) {
    problem.textContent=!config.enabled?'ИИ выключен в настройках.':!current?'Модель приостановленного запроса недоступна.':
      !config.providers[current.provider].configured?'Для возобновления нужен ключ этого провайдера.':'';
    updateOrder();
  }
  const dialog = el('dialog',{class:'pm-order','aria-labelledby':'pm-order-title'});
  const form = el('form',{},
    el('h2',{id:'pm-order-title'},title),el('p',{class:'muted'},detail),
    blocks ? el('fieldset',{class:'pm-blocks'},el('legend',{},'Что собрать для каждой детали'),blocks) : null,
    approval ? el('p',{},approval) : null,
    replace ? el('p',{class:'notice'},'Успешный перевод заменит текущую украинскую версию черновиком.') : null,
    picker,
    resume?el('p',{class:'help'},'Запрос для этой отложенной карточки возобновится с той же моделью. Дополнительный запуск из дневного лимита не списывается.'):
      el('p',{class:'help'},'По умолчанию — ',current ? providerNames[current.provider]+' / '+current.name : config.model,
        '. Выбор действует только для этого запуска.'),
    el('div',{class:'pm-cost'},cost,
      el('span',{},'Осталось сегодня — ',remaining,' из ',config.daily_limit)),
    batchSize ? el('p',{class:'help'},'Заполненные позиции и повторы пропускаются. Если лимита не хватит, группа не запустится.') : null,
    batchSize ? el('p',{class:'help'},'Описание по подтверждённому типу формируется локально. Отдельный поиск текста можно выбрать при необходимости.') : null,
    localization?el('p',{class:'help'},'Провайдер получит только выбранные системой строки и названия полей. Без веб-поиска. Результат нужно утвердить.'):null,
    translation ? el('p',{class:'help'},'Провайдер получит сохранённый русский текст. Перевод выполняется без веб-поиска.') : null,
    problem);
  dialog.append(form);
  return new Promise(resolve => {
    let settled=false;
    function finish(choice=null) {
      if(settled)return;
      settled=true;
      window.removeEventListener('hashchange',cancel);
      if(dialog.open)dialog.close();
      dialog.remove();
      resolve(location.hash===hash?choice:null);
    }
    const cancel=()=>finish();
    const actions = el('div',{class:'actions'},
      el('button',{type:'button',onClick:cancel},'Отмена'),
      translation && !resume ? el('button',{type:'button',onClick:()=>finish({saveOnly:true})},
        approval ? 'Утвердить без перевода' : 'Сохранить без перевода') : null,launch);
    form.append(actions);
    form.onsubmit = event => {
      event.preventDefault();
      if (launch.disabled) return;
      const choice = { model:form.elements.namedItem('model').value,settings_revision:config.revision };
      if (blocks) choice.blocks=selected(form,'blocks');
      finish(choice);
    };
    dialog.oncancel=event=>{event.preventDefault();cancel();};
    dialog.onclose=cancel;
    window.addEventListener('hashchange',cancel);
    document.body.append(dialog);
    dialog.showModal();
  });
}

const researchLimitPath='/api/configuration/research-limit';
function researchLimitFields(config,editable) {
  const field=inputField('Лимит запусков на день','daily_limit',config.daily_limit,
    {type:'number',min:1,step:1,required:true,disabled:!editable});
  const input=field.querySelector('input');
  input.oninput=()=>input.setCustomValidity(input.value && !Number.isSafeInteger(input.valueAsNumber)
    ?'Введите целое число, которое браузер может сохранить без округления.':'');
  return el('div',{class:'fields'},field,el('div',{},el('strong',{},'Сегодня · ',config.used,' из ',config.daily_limit),
    el('p',{class:'help'},'Общий лимит платных запусков по киевскому времени. Изменение действует сразу. Уже запущенные задания продолжат работу.')));
}
function saveResearchLimit(form,config) {
  return catalogSubmit(form,async hash=>{
    await api(researchLimitPath,{method:'PUT',body:{daily_limit:form.elements.daily_limit.valueAsNumber,revision:config.revision}});
    if (location.hash===hash) await renderPage('Дневной лимит ИИ сохранён.');
  });
}
async function researchSettings() {
  const config=await api('/api/research/settings');
  const canLimit=config.admin||has('configuration.manage');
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
    if(!config.admin) {
      if(canLimit) saveResearchLimit(form,config);
      return;
    }
    catalogSubmit(form,async hash=>{
      const values=formValues(form);
      await api('/api/research/settings',{method:'PUT',body:{enabled:!!values.enabled,model:values.model,
        daily_limit:Number(values.daily_limit),revision:config.revision,...(values.key ? {key:values.key} : {})}});
      if (location.hash===hash) await renderPage('Настройки сохранены. Платный запрос не выполнялся.');
    });
  }},picker,credentials,
    researchLimitFields(config,canLimit),
    el('label',{class:'check'},el('input',{type:'checkbox',name:'enabled',checked:config.enabled,disabled:!config.admin}),'Включить поиск и перевод'),
    el('p',{class:'help'},'Для поиска отправляются бренд и номер. Для характеристик также передаются названия полей, единицы и варианты написания из каталога. Для перевода — сохранённые русские тексты. До 8 обращений к веб-поиску на запуск. Перед каждым запуском можно выбрать другого провайдера и модель. Изменение настроек по умолчанию не меняет задания в очереди.'),
    canLimit ? el('button',{type:'submit',class:'primary catalog-write'},config.admin?'Сохранить настройки':'Сохранить лимит') : null);
  return section('Настройки ИИ',form,catalogLink('Снимки рубрикаторов',snapshotPath(),{class:'catalog-action-link'}));
}

function specificationTable(result) {
  if (!result.attributes.length) return el('p',{class:'muted'},'В источниках не нашлось характеристик с подходящими ссылками.');
  const sources = new Map(result.sources.map(s=>[s.url,s]));
  const normalize = text => text.trim().replace(/\s+/g,' ').toLowerCase();
  const groups = new Map();
  for (const item of result.attributes) {
    const key = normalize(item.parameter);
    if (!groups.has(key)) groups.set(key,{label:item.parameter,values:new Map()});
    const values = groups.get(key).values;
    const value = [item.value,item.unit].filter(Boolean).join(' ');
    const id = normalize(value);
    if (!values.has(id)) values.set(id,{value,urls:new Set()});
    for (const url of item.source_urls) if (sources.has(url)) values.get(id).urls.add(url);
  }
  return el('div',{class:'pm-specs'},
    el('p',{class:'help'},'Предложения ИИ. Сверьте значения с указанными страницами.'),
    table(['Характеристика','Значение','Источники'],[...groups.values()].flatMap(group =>
      [...group.values.values()].map(({value,urls},i)=>[
        el('div',{},group.label,group.values.size>1 && !i ? el('div',{class:'pm-state stale'},'Сравнить варианты') : null),
        el('strong',{},value),el('div',{},[...urls].map(url=>{
          const s=sources.get(url);
          return el('details',{},el('summary',{},s.source_name),sourceLink(s),el('p',{},s.findings));
        })),
      ]))));
}

function partArticle(part) {
  return part.primary_number??part.numbers.find(n=>n.is_primary).number;
}

function startPartResearch(part,block,choice,extra={}) {
  return api('/api/research/parts/'+part.id,{method:'POST',body:{block,...choice,part_revision:part.revision,
    brand_revision:part.brand_revision,...extra}});
}

async function resumePartResearch(part,actions,run) {
  if(!run.resume_allowed)return;
  const block=run.block;
  const choice=await researchOrder({title:'Продолжить · '+researchLabels[block],detail:part.brand_name+' · '+partArticle(part),resume:run,
    translation:block==='translation',localization:block==='localization',vision:block==='locate'});
  if(!choice)return;
  const extra=block==='translation'?{input_revision:run.input_revision,target_revision:run.target_revision}:
    block==='localization'?{phrase_token:run.phrase_token}:block==='locate'?{diagram_id:run.diagram_id,input_revision:run.input_revision}:{};
  await actions.start(block,choice,extra);
}

const researchIsRunning=run=>run.status==='running'&&!run.expired&&!run.parked;

function partResearchLaunch(part,actions,block,running,retry=false,parked=[]) {
  const title={text:'Найти описание',classification:'Подобрать категории',specifications:'Найти характеристики',media:'Найти фото и схемы',fitment:'Найти автомобили',relations:'Найти связи'}[block];
  const paused=parked.find(r=>r.block===block);
  const button=el('button',{type:'button',onClick:()=>catalogSubmit(button,async()=>{
    const choice=await researchOrder({title,detail:part.brand_name+' · '+partArticle(part),resume:paused||null});
    if(choice) await actions.start(block,choice);
  })},paused?(paused.resume_allowed?'Продолжить поиск':'Приостановлено'):retry?'Повторить поиск':title);
  if(retry)button.setAttribute('aria-label','Повторить поиск · '+researchLabels[block]);
  if(paused)button.setAttribute('aria-label',button.textContent+' · '+researchLabels[block]);
  if(paused&&!paused.resume_allowed)button.title='Запрос возобновится после возвращения карточки.';
  button.disabled=running.some(r=>r.block===block)||!!paused&&!paused.resume_allowed;
  return button;
}

function updateMediaResearch(part,actions,media,running,failures,parked=[]) {
  const searching=running.some(r=>r.block==='media');
  const paused=parked.find(r=>r.block==='media');
  const state=searching?'running':paused?'parked:'+paused.id+':'+paused.resume_allowed:'idle';
  if(has('catalog.manage')) {
    const current=media.launch.querySelector('button');
    if(!current||current.dataset.running!==state) {
      const focused=document.activeElement===current;
      const button=partResearchLaunch(part,actions,'media',running,false,parked);
      button.dataset.running=state;
      media.launch.replaceChildren(button);
      if(focused&&!button.disabled)button.focus({preventScroll:true});
    }
  }
  media.progress.textContent=searching?'Идёт поиск изображений…':paused?(paused.resume_allowed?'Приостановлено · можно продолжить запрос':'Приостановлено · запрос возобновится после возвращения карточки'):failures.find(f=>f.block==='media')?.error||'';
}

// Lightweight status polling for the same media editor embedded in a list.
// Collapsed rows keep their form state and resume polling when reopened.
let mediaWorkScopeSupported=true;
async function readMediaWorkStatus(partId) {
  const path='/api/research/parts/'+partId;
  if(mediaWorkScopeSupported) {
    try{return await api(path+'?scope=media');}
    catch(error){if(error.status!==400)throw error;mediaWorkScopeSupported=false;}
  }
  // Keep the editor usable until an already running admin server is restarted.
  const {runs,failures}=await api(path);
  const media=r=>['media','locate'].includes(r.block);
  return {runs:runs.filter(r=>media(r)&&(researchIsRunning(r)||r.parked)),failures:failures.filter(media)};
}
function mediaWorkResearch(part,actions,media,active,onState) {
  const watched=new Set();
  let timer,request;
  actions.start=async(block,choice,extra={})=>{
    const result=await startPartResearch(part,block,choice,extra);
    if(request)await request;
    watched.add(result.id);
    await update();
  };
  async function update() {
    clearTimeout(timer);
    if(!active())return;
    if(request)return request;
    request=(async()=>{
      try {
        const {runs,failures}=await readMediaWorkStatus(part.id);
        if(!active())return;
        const running=runs.filter(researchIsRunning),parked=runs.filter(r=>r.parked);
        const live=new Set(running.map(r=>r.id));
        const finished=[...watched].some(id=>!live.has(id));
        watched.clear();for(const id of live)watched.add(id);
        updateMediaResearch(part,actions,media,running,failures,parked);
        onState(running,failures);
        if(finished)await actions.refreshMedia();
        if(running.length&&active())timer=setTimeout(update,3000);
      }catch(error){
        if(!active())return;
        media.progress.replaceChildren(errorText(error),' ',el('button',{type:'button',onClick:update},'Повторить'));
      }finally{request=null;}
    })();
    return request;
  }
  actions.refreshHistory=update;
  updateMediaResearch(part,actions,media,[],[]);
  return {update,pause:()=>clearTimeout(timer)};
}

async function researchPanel(part,actions,media,content,taxonomy) {
  const path='/api/research/parts/'+part.id;
  const specs=specificationBlock(part,actions), fitment=fitmentBlock(part,actions);
  const relations=relationBlock(part,actions);
  const host=el('div',{class:'pm-research-status'}),historyHost=el('section',{class:'panel pm-history'});
  const textTools=el('div',{class:'actions'}),taxTools=el('div',{class:'actions'});
  content.querySelector('.toolbar').append(textTools);
  taxonomy.querySelector('.toolbar').append(taxTools);
  const manage=has('catalog.manage');
  const labels=researchLabels;
  const modelName=id=>config.models.find(m=>m.id===id)?.name||id;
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
    const state=run.parked?'Приостановлено':run.expired?'Прерван':run.status==='running'?(run.dispatched_at?'Выполняется':'В очереди'):run.status==='failed'?'Ошибка':
      run.dismissed_at?'Скрыто':run.stale?'Данные изменились':run.seen_at?'Просмотрено':'Завершено';
    const info=el('details',{class:'research-run','data-run':run.id},el('summary',{},labels[run.block],' · ',state,' · ',modelName(run.model),' · ',date(run.started_at)),
      el('p',{class:'help'},run.author,' · ',run.brand,' ',run.number,' · ',run.model,
        run.usage?' · Поиск: '+run.usage.web_calls+' · Токены: '+(run.usage.input_tokens??'—')+' / '+(run.usage.output_tokens??'—'):''),
      run.error||run.expired?el('p',{class:'notice error'},run.error||'Время ожидания истекло.'):null);
    if(run.parked)info.append(manage&&run.resume_allowed?button('Продолжить запрос',e=>catalogSubmit(e.currentTarget,()=>resumePartResearch(part,actions,run))):
      el('p',{class:'help'},'Запрос возобновится после возвращения карточки.'));
    if (!result) return info;
    if (result.uncertainty) info.append(el('p',{class:'notice'},result.uncertainty));
    if(run.block==='localization') {
      for(const item of result.phrases) info.append(el('p',{},item.context,' · ',item.source,' → ',item.text));
    } else if(run.block==='locate') {
      info.append(el('p',{},'Позиция ',result.callout,result.region?' · Предложена область':' · Нет уверенного совпадения',' · ',result.reason));
    } else if (run.block==='specifications') {
      info.append(specificationTable(result));
    } else if (run.block==='relations') {
      for (const r of result.relations) info.append(el('p',{},sourceLink({url:r.source_url,source_name:r.brand+' '+r.number}),
        ' · ',[relationLabels[r.kind],r.name,r.conditions,r.reason].filter(Boolean).join(' · ')));
    } else if (run.block==='fitment') {
      info.append(fitmentTables(result.vehicles.map(car=>({...car,details:car})),'ru'));
    } else if (run.block==='media') {
      for (const item of result.materials) info.append(el('p',{},sourceLink({url:item.source_url,source_name:item.caption}),
        ' ',[item.title,item.code,item.configuration,item.callout && '№ '+item.callout,item.note].filter(Boolean).join(' · ')));
    } else if (run.block!=='classification') {
      info.append(el('strong',{},result.name),el('p',{},result.aliases.join(' · ')),el('p',{},result.short_description),
        el('p',{class:'content-copy'},result.description));
      if (usable && run.block==='text' && partLanguages[run.language]) info.append(button('Взять этот вариант в редактор',
        ()=>actions.text(run.language,{...result,urls:result.sources.map(s=>s.url)})));
    } else {
      if (result.part_type) info.append(el('strong',{},result.part_type));
      for (const names of result.category_paths) info.append(el('div',{},names.join(' / ')));
      if (usable) info.append(button('Проверить тип и рубрики',()=>actions.classification(run)));
    }
    if (run.block!=='specifications') for (const source of result.sources||[]) info.append(el('div',{class:'research-source'},sourceLink(source),el('div',{},source.findings)));
    if(manage && run.status==='completed' && !run.stale && !run.seen_at &&
      (run.dismissed_at || ['text','classification'].includes(run.block))) {
      const restore=!!run.dismissed_at;
      info.append(el('div',{class:'actions'},button(restore?'Вернуть предложение':'Скрыть предложение',e=>{
        const editing=!restore && run.block==='classification' && actions.openReview?.()===run.id;
        if(editing && !confirm('Скрыть предложение и закрыть форму проверки? Несохранённые правки в ней потеряются. Исходное предложение можно вернуть.')) return;
        catalogSubmit(e.currentTarget,async()=>{
          await api(path+'/'+run.id+(restore?'/restore':'/dismiss'),{method:'POST',body:{}});
          if(editing) actions.closeReview(run.id);
          if(run.block==='locate') await actions.refreshMedia();
          await load();
          const item=historyHost.querySelector('[data-run="'+run.id+'"]');
          if(item) {
            item.open=true;
            item.querySelector('summary').focus({preventScroll:true});
            item.append(el('p',{class:'pm-feedback',role:'status'},restore?'Предложение возвращено.':'Предложение скрыто. Сохранённые данные остались в карточке.'));
          }
        });
      })),el('p',{class:'help'},restore?'Возврат не меняет данные карточки.':'Уже сохранённые данные останутся в карточке. Вернуть предложение можно здесь.'));
    }
    return info;
  }
  actions.refreshHistory=load;
  actions.start=async (block,selection,extra={})=>{
    const response=await startPartResearch(part,block,selection,extra);
    watching.add(response.id);
    page=1;
    await load();
  };
  async function load() {
    clearTimeout(timer);
    const n=++version;
    // Older history pages must not replace the live status or actions on the other tabs.
    const [settings,data,older]=await Promise.all([api('/api/research/settings'),api(path+'?page=1'),
      page>1?api(path+'?page='+page):null]);
    if(n!==version) return;
    config=settings;
    const historyPage=older||data;
    const runs=data.extra_spec ? [...data.runs,data.extra_spec] : data.runs;
    const spec=Object.hasOwn(data,'latest_spec')?data.latest_spec:runs.find(r=>r.id===data.latest_spec_id);
    const running=runs.filter(researchIsRunning),parked=data.parked_runs??runs.filter(r=>r.parked);
    for(const run of running) watching.add(run.id);
    for(const run of runs) {
      if(run.block==='localization') {watching.delete(run.id);continue;}
      if(run.block==='locate') {
        if(run.status!=='running' && watching.delete(run.id)) await actions.refreshMedia();
        continue;
      }
      if (run.status!=='running' && watching.delete(run.id) && run.status==='completed') {
        await actions.reloadContent(run.block);
        await Promise.all([actions.refreshSpecifications(),actions.refreshMedia(),actions.refreshFitment(),actions.refreshRelations()]);
      }
    }
    const launch=(block,retry=false)=>partResearchLaunch(part,actions,block,running,retry,parked);
    function recovery(block) {
      if(!manage) return null;
      if(block==='localization') return catalogLink('К переводам карточки',catalogPath('parts',part.id,new URLSearchParams({block:'preview',lang:'uk'})));
      if(block==='translation'||block==='locate') {
        const translate=block==='translation';
        return button(translate?'К русскому тексту':'К схемам',()=>{
          if(translate && !actions.editLanguage('ru')) return;
          actions.show(translate?'content':'media',true);
        });
      }
      return launch(block,true);
    }
    const failures=data.failures.map(f=>el('div',{class:'pm-failure'},
      el('div',{},el('strong',{},'Ошибка · ',labels[f.block]),el('div',{},f.error),
        el('small',{},modelName(f.model),' · ',date(f.occurred_at))),recovery(f.block)));
    actions.research(running,data.failures);
    const showSpecs = spec?.status==='completed' && !spec.dismissed_at && !spec.stale;
    specs.researchState.textContent=showSpecs ? (spec.seen_at ? ' · Просмотрено' : ' · Предложений ИИ — '+spec.result.attributes.length) : '';
    if (manage) relations.launch.replaceChildren(launch('relations'));
    if (manage) fitment.launch.replaceChildren(launch('fitment'));
    updateMediaResearch(part,actions,media,running,data.failures,parked);
    if (manage) specs.launch.replaceChildren(launch('specifications'));
    specs.proposals.replaceChildren();
    actions.specReview=showSpecs && !spec.seen_at;
    specs.showSearch(actions.specReview?spec.result:null);
    if (showSpecs) {
      const output=el('div');
      if(spec.seen_at) {
        const toggle=button('Показать просмотренные предложения',()=>{
          const expanded=toggle.getAttribute('aria-expanded')!=='true';
          specs.showSearch(expanded?spec.result:null);
          toggle.setAttribute('aria-expanded',String(expanded));
          toggle.textContent=expanded?'Скрыть просмотренные предложения':'Показать просмотренные предложения';
        });
        toggle.setAttribute('aria-expanded','false');
        output.append(toggle);
      }
      if (!spec.result.attributes.length) output.append(el('p',{class:'help'},'Поиск не дал характеристик с источниками.'));
      if (spec.result.uncertainty) output.append(el('details',{class:'fit-summary'},
        el('summary',{},'Примечание к результатам поиска'),el('p',{},spec.result.uncertainty)));
      if (manage && !spec.seen_at) output.append(el('p',{class:'help'},'После просмотра предложения можно показать снова. Сохранённые черновики останутся в таблице.'),
        button('Отметить просмотренным', e=>catalogSubmit(e.currentTarget,async()=>{
        await api(path+'/'+spec.id+'/seen',{method:'POST',body:{}});
        await load();
      })));
      specs.proposals.append(output);
    }
    const lastTax=data.classification_draft || data.runs.find(r=>r.block==='classification'&&r.status==='completed'&&!r.stale&&!r.dismissed_at);
    const lastText=data.latest_text || data.runs.find(r=>r.block==='text'&&!r.stale);
    actions.taxDraft=data.classification_draft;
    actions.reportTaxonomy();
    actions.textResult=lastText?.status==='completed'&&!lastText.dismissed_at?lastText:null;
    actions.reportContent();
    const openRuns=new Set([...historyHost.querySelectorAll('.research-run[open]')].map(item=>item.dataset.run));
    const show=async run=>{
      actions.show('history',true);
      const target=run.page||1;
      if(page!==target){page=target;await load();}
      const item=historyHost.querySelector('[data-run="'+run.id+'"]');
      if(item) {item.open=true;item.querySelector('summary').focus();}
    };
    textTools.replaceChildren();
    taxTools.replaceChildren();
    if(manage) {textTools.append(launch('text'));taxTools.append(launch('classification'));}
    if(actions.textResult) textTools.append(button('Результат поиска',()=>show(lastText).catch(catalogError)));
    if(lastTax) taxTools.append(button('Предложение по категориям',()=>manage?actions.classification(lastTax):show(lastTax).catch(catalogError)));
    const feedback=el('div',{class:'pm-feedback',role:'status'});
    if(running.length) feedback.textContent='В работе · '+running.map(r=>labels[r.block]).join(', ')+'. Можно перейти к другой детали.';
    if(parked.length) {
      feedback.append(el('p',{class:'help'},'Приостановлено до возврата карточки · '+parked.map(r=>labels[r.block]).filter(Boolean).join(', ')+'. Доступное продолжение можно подтвердить в соответствующем блоке.'));
      if(manage)feedback.append(el('div',{class:'actions'},parked.filter(r=>r.resume_allowed&&['translation','localization','locate'].includes(r.block)).map(run=>
        button('Продолжить · '+labels[run.block],e=>catalogSubmit(e.currentTarget,()=>resumePartResearch(part,actions,run))))));
    }
    host.replaceChildren(el('div',{class:'pm-failures',role:'status',tabIndex:-1},failures),feedback);
    const count=data.total??data.runs.length;
    actions.report('history',{value:'Запусков · '+count+(data.total==null && data.more?'+':''),filled:!!count});
    historyHost.replaceChildren(el('div',{class:'toolbar'},el('h2',{},'История и варианты'),catalogLink('Настройки ИИ','#catalog/research')),
      el('p',{class:'help'},!config.enabled?'ИИ выключен в настройках':'По умолчанию — '+config.model+' · '+config.used+' из '+config.daily_limit+' запусков'),
      ...historyPage.runs.map(run=>{
        const item=renderRun(run);
        item.open=openRuns.has(run.id);
        return item;
      }),
      count?el('div',{class:'actions'},page>1?button('Новее',()=>update(page-1)):null,
        historyPage.more?button('Старее',()=>update(page+1)):null):el('p',{class:'muted'},'По этой детали запусков пока нет.'));
    if (running.length) timer=setTimeout(()=>{if(host.isConnected)update();},3000);
  }
  try {await load();} catch {
    actions.report('history',{error:true});
    host.append('Поиск временно недоступен. ',button('Повторить',()=>update()));
  }
  return {host,panels:{specifications:specs.panel,fitment:fitment.panel,relations:relations.panel,history:historyHost}};
}
