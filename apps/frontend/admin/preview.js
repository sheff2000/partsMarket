'use strict';

function buyerCard(card,edition) {
  const {copy,language}=edition;
  const uk=language==='uk',t=(ru,ua)=>uk?ua:ru;
  const join=items=>items.filter(Boolean).join(' · ');
  const box=el('article',{class:'pv-product',lang:language});
  const section=(label,items)=>{ if(items.length) box.append(el('section',{},el('h3',{},label),items)); };
  const number=card.brand+' '+card.number;
  const path=card.paths[0]?.path;
  if(path) box.append(el('div',{class:'pv-path'},path.join('  ›  ')));
  box.append(el('h2',{},copy?.name||number));
  if(copy) box.append(el('div',{class:'pv-id'},el('strong',{},card.brand),el('span',{},'Артикул ',card.number)));
  if(card.type) box.append(el('div',{class:'pv-type'},card.type));
  if(card.price_uah) {
    const [whole,cents]=card.price_uah.split('.');
    const price=BigInt(whole).toLocaleString('uk-UA')+','+cents+' грн';
    box.append(el('div',{class:'pv-price'},el('span',{},t('Цена','Ціна')),el('strong',{},price)));
  } else box.append(el('div',{class:'pv-price muted'},t('Цена уточняется','Ціна уточнюється')));
  const oe=card.relations.filter(r=>r.kind==='original');
  function oeLine(r) {
    const params=new URLSearchParams({block:'preview',lang:language});
    return el('div',{class:'pv-line'},
      r.part_id?catalogLink(r.brand+' '+r.number,catalogPath('parts',r.part_id,params),
        {target:'_blank',rel:'noopener',title:t('Открыть карточку в новой вкладке','Відкрити картку в новій вкладці')}):
        el('strong',{},r.brand+' '+r.number),
      el('div',{},join([r.name,r.conditions,r.quantity && r.quantity+' шт.'])));
  }
  section(t('Оригинальные детали','Оригінальні деталі'),oe.filter(r=>!r.incoming).map(oeLine));
  const label=m=>join([m.reference && t('Для ориентира · внешний вид может отличаться','Для орієнтиру · вигляд може відрізнятися'),
    m.caption||(!m.view?t('Изображение ','Зображення ')+number:''),m.view,m.callout && t('Позиция ','Позиція ')+m.callout]);
  const files=card.media.filter(m=>m.local);
  if(files.length) box.append(buyerGallery(files,label,uk));
  if(copy) box.append(el('p',{class:'pv-summary'},copy.summary));
  if(copy?.description && copy.description!==copy.summary) box.append(el('p',{class:'pv-copy'},copy.description));

  const parameters=rows=>rows.map(s=>el('div',{class:'pv-param'},
    el('span',{},s.name),el('strong',{},s.state==='absent'?t('Отсутствует','Відсутнє'):[s.value,s.unit].filter(Boolean).join(' '))));
  section(t('Идентификация','Ідентифікація'),parameters(card.identification));
  section('Характеристики',parameters(card.specifications));
  if(card.fitment.length) section(t('Применяемость','Застосовність'),[fitmentTables(card.fitment,language)]);
  if(card.fitment.length) box.append(el('p',{class:'help'},t('Перед заказом сверьте рынок, исполнение и комплектацию автомобиля.',
    'Перед замовленням звірте ринок, виконання та комплектацію автомобіля.')));
  const rolesUk={alternative:'Можливий аналог',pair:'Парна деталь',hardware:'Кріплення',required_with:'Потрібно для монтажу',
    optional_with:'Додатково для монтажу',same_assembly:'У тому самому вузлі',service_kit:'Сервісний комплект',repair_related:'Для супутнього ремонту'};
  const reverseUk={...rolesUk,alternative:'Ця деталь вказана як аналог для',hardware:'Ця деталь слугує кріпленням для',
    required_with:'Ця деталь потрібна для монтажу',optional_with:'Ця деталь запропонована для монтажу',service_kit:'Ця деталь є сервісним комплектом для'};
  const replacement=r=>['replaced_by','replaces'].includes(r.kind);
  function related(r) {
    const other=r.brand+' '+r.number;
    const label=uk?(r.incoming?reverseUk:rolesUk)[r.kind]:(r.incoming?incomingLabels:relationLabels)[r.kind];
    const newer=(r.kind==='replaced_by')!==r.incoming;
    return el('div',{class:'pv-line'},replacement(r)?el('strong',{},newer?number+' → '+other:other+' → '+number):
      el('div',{},label,' · ',el('strong',{},other)),el('div',{},join([r.name,r.conditions,r.quantity && r.quantity+' шт.'])));
  }
  section(t('Замены производителя · от старого номера к новому','Заміни виробника · від старого номера до нового'),
    card.relations.filter(replacement).map(related));
  section('Аналоги',[...oe.filter(r=>r.incoming).map(oeLine),...card.relations.filter(r=>r.kind==='alternative').map(related)]);
  section(t('Связанные детали','Пов’язані деталі'),card.relations.filter(r=>!replacement(r)&&!['original','alternative'].includes(r.kind)).map(related));
  section(t('Фото и схемы','Фото й схеми'),card.media.filter(m=>!m.local).map(m=>el('div',{class:'pv-line'},
    sourceLink({url:m.image_url,source_name:label(m)}))));
  return box;
}

function partPreview(id,editor,actions) {
  const host=el('div',{class:'pm-preview',hidden:true});
  const button=(text,fn,cls='')=>el('button',{type:'button',class:cls,onClick:fn},text);
  const launch=button('Предпросмотр',()=>open(catalogLocation().params.get('lang')),'pv-launch');
  const path='/api/preview/parts/'+encodeURIComponent(id);
  let data,lang,dirty=false,saving=false;
  const leave=()=>!saving && (!dirty || confirm('Отменить несохранённые изменения SEO?'));
  function back(block) {
    if(!leave()) return;
    if(!editor) {
      const params=catalogLocation().params;
      params.set('lang',lang);params.delete('block');
      if(block) params.set('block',block);
      location.hash=catalogPath('parts',id,params);
      return;
    }
    if(block==='text' && !actions.editLanguage(lang)) return;
    dirty=false;host.hidden=true;editor.hidden=false;launch.hidden=false;
    if(block) actions.show(block,true);
    (block?actions.nav:launch).scrollIntoView({block:'start'});
  }
  async function open(preferred) {
    launch.disabled=true;
    try {
      data=await api(path);
      lang=data.languages.find(l=>l.language===preferred)?.language||data.languages.find(l=>l.copy)?.language||'ru';
      render();host.hidden=false;if(editor) editor.hidden=true;launch.hidden=true;
      host.scrollIntoView({block:'start'});
    } catch(error) {if(!editor) throw error;notice(errorText(error),'error');}
    finally {launch.disabled=false;}
  }
  function assessment(edition) {
    const {review}=data,card=edition.card||data.card;
    const side=el('aside',{class:'pv-checks'});
    const total=Object.values(edition.checks).filter(Boolean).length;
    const issues=Object.values(review).some(r=>r.pending||r.stale||r.proposal||r.restricted);
    side.append(el('h3',{},'Проверка карточки'),
      el('div',{class:'pv-score '+(edition.ready_for_review?'ok':'')},
        el('strong',{},total,' из 4'),
        el('div',{},total<4?'Заполните основные данные':!edition.ready_for_review?'Нужна сверка':
          issues?'Основа готова, есть замечания':'Можно передать на проверку')),
      el('div',{class:'pv-meter'},Object.values(edition.checks).map(ok=>el('span',{class:ok?'filled':''}))));
    function row(block,label,info,required=false,field=block) {
      const original=data.card[field],translated=card[field];
      const missing=lang==='uk' && (field==='type'?original && !translated:Array.isArray(original) && translated.length<original.length);
      if(missing) info=Array.isArray(translated) && translated.length?'Показано '+translated.length+' из '+original.length:'Скрыто до перевода';
      const r=review[block]||{};
      const warnings=[missing && 'Проверить перевод',r.conflicts && 'Расхождения · '+r.conflicts,r.parameters?.join(', '),r.stale && 'Сверить заново · '+r.stale,
        r.pending && 'На проверке · '+r.pending,r.proposal && 'Есть предложения ИИ',r.restricted && 'Нет разрешения · '+r.restricted].filter(Boolean);
      const status=required?'missing':warnings.length?'review':info?'ok':'empty';
      side.append(button([el('span',{},el('strong',{},label),el('small',{},info||(warnings.length?'Пока скрыто':'Нет данных')),
        warnings.length?el('small',{class:'pv-warning'},warnings.join(' · ')):null),el('span',{'aria-hidden':true},'›')],
        ()=>missing && has('catalog.manage')?host.querySelector('.pv-translate')?.click():back(block),'pv-check '+status));
    }
    const status={missing:'Добавьте название и описание',draft:'Утвердите текст',stale:'Сверьте текст и источники',reviewed:'Утверждено · источников '+edition.sources};
    row('text','Текст · '+(lang==='uk'?'UA':'RU'),edition.generated?'Готово · автоматически':status[edition.status],!edition.copy);
    row('classification','Тип детали',card.type||'Укажите тип',!card.type,'type');
    row('classification','Рубрики',card.paths.length?card.paths.map(r=>r.path.join(' › ')).join(' · '):'Выберите рубрику',!card.paths.length,'paths');
    row('specifications','Характеристики',card.specifications.length?'Проверено · '+card.specifications.length:'Подтвердите хотя бы одну',!card.specifications.length);
    side.append(el('h4',{},'Дополнительно'));
    for(const [key,label] of [['media','Фото и схемы'],['fitment','Автомобили'],['relations','Связи деталей']])
      row(key,label,card[key].length?'В карточке · '+card[key].length:'');
    side.append(el('p',{class:'help'},'Оценка по сохранённым данным. Предпросмотр ничего не публикует и не разрешает продажу.'));
    return side;
  }
  function metadata(edition,saved) {
    const s=edition.seo,g=s.generated;
    const box=el('section',{class:'pv-seo'},el('h3',{},'SEO · '+partLanguages[lang]));
    if(!g) {
      box.append(el('p',{},s.stale?'Сохранённые правки SEO требуют сверки после утверждения текста.':'Для автоматического заполнения утвердите текст на этом языке.'));
      return box;
    }
    const title=el('strong'),description=el('div');
    box.append(el('div',{class:'pv-snippet'},el('small',{},s.path),title,description));
    const sample=(a,b)=>{title.textContent=a||g.title;description.textContent=b||g.description;};
    sample(edition.generated||s.stale?'':s.title,edition.generated||s.stale?'':s.description);
    if(edition.generated) {
      if(has('catalog.manage')) box.append(el('p',{class:'help'},'SEO рассчитано по автоматическому описанию. Редактирование доступно после утверждения ручного текста.'),
        button('Открыть описание',()=>back('text')));
      return box;
    }
    if(s.stale) box.append(el('p',{class:'notice'},'Текст изменился. Показан автоматический вариант. Сверьте прежние правки или сбросьте их.'));
    if(saved) box.append(el('p',{role:'status'},'Настройки SEO сохранены.'));
    if(!has('catalog.manage')) return box;
    const info=el('div',{class:'help'}),feedback=el('div',{role:'alert',class:'pv-warning'});
    const form=el('form',{},el('p',{class:'help'},'Оставьте поле пустым для автоматического заполнения. Адрес показан для примера.'),
      inputField('Заголовок','title',s.title,{maxLength:200,id:'pv-title',placeholder:g.title}),
      inputField('Описание','description',s.description,{maxLength:500,tag:'textarea',id:'pv-description',placeholder:g.description}),
      info,feedback,el('div',{class:'actions'},el('button',{type:'submit',class:'primary'},'Сохранить SEO'),
        button('Вернуть автоматические значения',()=>{form.reset();a.value='';b.value='';update();})));
    const a=form.elements.namedItem('title'),b=form.elements.namedItem('description');
    function update() {
      dirty=true; sample(a.value.trim(),b.value.trim());
      info.textContent='Длина заголовка · '+title.textContent.length+'   /   описания · '+description.textContent.length;
    }
    form.oninput=update;
    form.onsubmit=async e=>{
      e.preventDefault();
      if(saving) return;
      saving=true;form.inert=true;
      try {
        data=await api(path+'/seo/'+lang,{method:'PUT',body:{...formValues(form),revision:s.revision,
          part_revision:data.part_revision,brand_revision:data.brand_revision,text_revision:edition.text_revision}});
        dirty=false;render(true);
      } catch(error) {feedback.textContent=errorText(error);}
      finally {form.inert=false;saving=false;}
    };
    box.append(el('details',{open:s.stale},el('summary',{},s.stale?'Сверить правки':'Изменить заголовок и описание'),form));
    return box;
  }
  function render(saved=false) {
    const edition=data.languages.find(l=>l.language===lang);
    const controls=el('div',{class:'toolbar'},button(has('catalog.manage')?'← К редактированию':'← К данным запчасти',()=>back()),el('div',{class:'pm-views'},
      data.languages.map(l=>button(partLanguages[l.language],()=>{
        if(lang!==l.language && leave()){dirty=false;lang=l.language;render();}
      },lang===l.language?'chosen':''))));
    const content=el('div',{},el('div',{class:'pv-heading'},'Предпросмотр для покупателя'),
      buyerCard(edition.card||data.card,edition),metadata(edition,saved));
    host.replaceChildren(controls,...(data.deferred_at?[el('p',{class:'notice'},'Карточка отложена на проверку и скрыта на публичной витрине. ',
      data.deferred_reason||'')]:[]),el('div',{class:'pv-layout'},content,assessment(edition)));
    if(edition.seo.stale && !edition.generated) controls.after(el('p',{class:'notice'},'Проверьте сохранённые настройки SEO под карточкой.'));
    const tr=data.translations;
    const done=tr.items.filter(t=>t.value).length;
    if(tr.items.length) {
      const info=el('span',{class:'pm-state '+(done===tr.items.length?'ready':'review')},done,' из ',tr.items.length);
      if(has('catalog.manage')) {
        const launchTranslations=button(['Переводы RU → UA ',info],async()=>{
          if(!leave()) return;
          launchTranslations.disabled=true;
          try {
            data=await api(path);
            if(!launchTranslations.isConnected) return;
            dirty=false;render();
            previewTranslations(id,data,next=>{data=next;render();},()=>host.querySelector('.pv-translate')?.focus({preventScroll:true}));
          } catch(e) {notice(errorText(e),'error');}
          finally {launchTranslations.disabled=false;}
        },'pv-translate');
        controls.append(launchTranslations);
      } else controls.append(el('span',{},'Переводы RU → UA ',info));
      if(lang==='uk' && done<tr.items.length) {
        const missing=[...new Set(tr.items.filter(t=>!t.value).map(t=>({classification:'рубрики и тип',identification:'идентификация',
          specifications:'характеристики',media:'подписи к фото',fitment:'автомобили',relations:'связанные детали'}[t.block])))];
        controls.after(el('p',{class:'notice'},'Ожидают перевода или проверки — ',missing.join(', '),'. ',
          missing.includes('автомобили')?'Список автомобилей скрыт до проверки всех условий и исключений.':'Показаны только переведённые строки.'));
      }
    } else if(has('catalog.manage')) {
      controls.append(el('span',{class:'help'},'Нет полей для перевода. Здесь появятся подтверждённые данные карточки.'));
    }
    if(!edition.copy) content.prepend(el('p',{class:'notice'},'Нет утверждённого текста на выбранном языке. Показаны только доступные проверенные данные.'));
  }
  return {host,launch,open};
}
