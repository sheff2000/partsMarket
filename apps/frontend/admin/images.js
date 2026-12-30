'use strict';

function mediaPicture(url,caption,small=true,regions=[]) {
  const link=el('a',{href:url,class:'pm-picture',target:'_blank',rel:'noopener noreferrer',title:'Увеличить · '+caption},
    el('img',{loading:'lazy',src:url+(small?'?size=thumb':''),alt:caption}));
  link.onclick=e=>{
    if(e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    const dlg=el('dialog',{class:'pm-lightbox','aria-label':caption},
      el('div',{class:'toolbar'},el('strong',{},caption),el('button',{type:'button',onClick:()=>dlg.close()},'Закрыть')),
      el('a',{href:url,target:'_blank',rel:'noopener noreferrer',title:'Открыть в полном размере'},el('img',{src:url,alt:caption})));
    const large=dlg.querySelector('img');
    if(regions.length) large.onload=()=>large.replaceWith(markDiagram(large,regions));
    dlg.onclose=()=>dlg.remove();
    document.body.append(dlg);dlg.showModal();
  };
  return link;
}

function mediaFiles(part,kinds,refresh,status,actions) {
  const path='/api/media/parts/'+part.id,manage=has('catalog.manage');
  const basis={part_revision:part.revision,brand_revision:part.brand_revision};
  const ref=row=>({...basis,item:row.id,revision:row.revision});
  const file=row=>path+'/files/'+row.id;
  const button=(label,fn,cls='')=>el('button',{type:'button',class:cls,onClick:fn},label);
  const picker=value=>el('select',{'aria-label':'Вид изображения'},Object.entries(kinds).map(([key,label])=>
    el('option',{value:key,selected:key===value},label)));
  const pending=new Map(),pages=new Map(),drafts=new Map(),expanded=new Set(),batchSelections=new Map();
  const candidateKey=(row,candidate)=>[row.source_id,row.current_revision,candidate.digest].join('-');
  function message(results) {
    const added=results.filter(r=>!r.duplicate).length;
    return 'На проверку добавлено · '+added+(added<results.length?' · Уже в карточке · '+(results.length-added):'');
  }
  function modal(title) {
    const dlg=el('dialog',{class:'pm-image-dialog','aria-label':title});
    const close=button('Закрыть',()=>dlg.close());
    dlg.append(el('div',{class:'toolbar'},el('h2',{},title),close));
    dlg.onclose=()=>dlg.remove();
    dlg.oncancel=e=>{if(dlg.inert)e.preventDefault();};
    document.body.append(dlg);
    return dlg;
  }
  function upload(row) {
    const dlg=modal(row?'Прикрепить фото с компьютера':'Загрузка изображений');
    const select=picker(row?.kind||'photo');
    const input=el('input',{type:'file',accept:'image/jpeg,image/png,image/webp,image/avif,image/gif',multiple:true,
      'aria-label':'Файлы изображений'});
    const info=el('div',{role:'status'}),submit=button('Загрузить в карточку',send,'primary');
    submit.disabled=true;
    input.onchange=()=>{
      submit.disabled=!input.files.length;
      info.textContent=input.files.length?'Выбрано · '+input.files.length:'';
    };
    const drop=el('div',{class:'pm-drop'},el('strong',{},'Выберите или перетащите сюда файлы'),input,
      el('small',{},'JPEG, PNG, WebP, GIF и AVIF без анимации. До 12 МБ и 40 Мп на файл.'));
    drop.ondragover=e=>e.preventDefault();
    drop.ondrop=e=>{e.preventDefault();input.files=e.dataTransfer.files;input.onchange();};
    async function send(){
      const saved=[],errors=[];
      dlg.inert=true;
      try {
        let index=0;
        for(const f of input.files){
          info.textContent='Загрузка '+(++index)+' из '+input.files.length;
          if(f.size>12*1024*1024){errors.push(f.name+' · больше 12 МБ');continue;}
          const query=new URLSearchParams({...basis,kind:select.value,
            caption:(f.name.replace(/\.[^.]+$/,'').trim()||kinds[select.value]).slice(0,400)});
          if(row) {
            query.set('item',row.id);
            query.set('revision',version);
          }
          try {
            const result=await api(path+'/upload?'+query,{method:'POST',body:f});
            if(row && result.id===row.id) version=result.revision;
            saved.push(result);
          }catch(error){errors.push(f.name+' · '+errorText(error));}
        }
        if(saved.length) {await refresh();status.textContent=message(saved);}
        if(!errors.length) dlg.close();
        else {info.replaceChildren(el('p',{},message(saved)),errors.map(msg=>el('div',{class:'pv-warning'},msg)));input.value='';submit.disabled=true;}
      } finally {dlg.inert=false;}
    }
    let version=row?.revision;
    dlg.append(row?el('p',{},'Файлы сохранятся в карточке со ссылкой на страницу ',sourceLink(row),'. После загрузки проверьте каждый снимок.'):el('p',{},'Каждый файл будет добавлен отдельно для проверки.'),
      el('label',{},'Вид изображений',select),drop,info,submit);
    dlg.showModal();
  }

  function outline(row,proposed=false) {
    const dlg=modal('Контур детали из схемы'),canvas=el('canvas',{'aria-label':'Область выделения на схеме'});
    const image=new Image(),info=el('div',{role:'status'},'Загрузка схемы…');
    const ctx=canvas.getContext('2d');
    let start,region;
    const save=button('Сохранить контур отдельно',async()=>{
      if(!region||save.disabled)return;
      dlg.inert=true;
      try{
        const result=await api(path+'/crop',{method:'POST',body:{...ref(row),region,recognition_run:proposed?row.location_id:undefined}});
        dlg.close();await refresh();status.textContent=message([result]);
      }catch(error){info.textContent=errorText(error);}
      finally{dlg.inert=false;}
    },'primary');
    save.disabled=true;
    const labels=[['left','Слева'],['top','Сверху'],['width','Ширина'],['height','Высота']];
    const fields=new Map(labels.map(([key,label])=>[key,el('input',{type:'number',min:key==='width'||key==='height'?8:0,step:1,disabled:true,
      name:key,'aria-label':label+' (px)','aria-invalid':'false'})]));
    const coordinates=el('fieldset',{class:'pm-outline-fields'},el('legend',{},'Координаты и размер, px'),
      el('div',{class:'pm-outline-grid'},labels.map(([key,label])=>el('label',{class:'field'},label,fields.get(key)))));
    function fromFields(){
      const values=Object.fromEntries([...fields].map(([key,input])=>[key,input.value===''?NaN:Number(input.value)]));
      const {left,top,width,height}=values;
      const valid=Object.values(values).every(value=>Number.isInteger(value)&&value>=0)&&
        left+width<=canvas.width&&top+height<=canvas.height;
      for(const input of fields.values()) input.setAttribute('aria-invalid',String(!valid));
      if(!valid){
        region=undefined;save.disabled=true;
        ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(image,0,0);
        info.textContent='Введите целые координаты и размер в пределах схемы.';
        return;
      }
      paint(values,false);
    }
    for(const input of fields.values())input.oninput=fromFields;
    const at=e=>{
      const box=canvas.getBoundingClientRect();
      const axis=(x,size)=>Math.round(Math.min(size,Math.max(0,x*size)));
      return [axis((e.clientX-box.left)/box.width,canvas.width),axis((e.clientY-box.top)/box.height,canvas.height)];
    };
    function draw(e){
      if(!start)return;
      const [x,y]=at(e),left=Math.min(start[0],x),top=Math.min(start[1],y),width=Math.abs(x-start[0]),height=Math.abs(y-start[1]);
      paint({left,top,width,height});
    }
    function paint({left,top,width,height},synchronize=true){
      if(synchronize) for(const [key,value] of Object.entries({left,top,width,height})) {
        const input=fields.get(key);input.value=String(value);input.setAttribute('aria-invalid','false');
      }
      const inside=[left,top,width,height].every(value=>Number.isInteger(value)&&value>=0)&&left+width<=canvas.width&&top+height<=canvas.height;
      region=inside?{left,top,width,height}:undefined;
      save.disabled=!inside||width<8||height<8;
      ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(image,0,0);
      ctx.fillStyle='#102b3366';ctx.beginPath();ctx.rect(0,0,canvas.width,canvas.height);
      ctx.rect(left,top,width,height);ctx.fill('evenodd');
      ctx.strokeStyle='#009865';ctx.lineWidth=Math.max(1,2*canvas.width/canvas.clientWidth);ctx.strokeRect(left,top,width,height);
      fields.get('width').setAttribute('aria-invalid',String(width<8||!inside));
      fields.get('height').setAttribute('aria-invalid',String(height<8||!inside));
      info.textContent=inside?width+' × '+height+' px'+(save.disabled?' · Выделите область от 8 × 8 px':''):'Область должна находиться в пределах схемы.';
    }
    image.onload=()=>{
      canvas.width=image.naturalWidth;canvas.height=image.naturalHeight;ctx.drawImage(image,0,0);
      for(const [key,input] of fields){input.disabled=false;input.max=String(key==='left'||key==='width'?canvas.width:canvas.height);}
      info.textContent='Обведите деталь прямоугольником или введите координаты. Размер от 8 × 8 px. Исходная схема сохранится.';
      if(proposed) {
        paint(row.location.region);
        info.replaceChildren(el('strong',{},'Позиция ',row.callout),' · ',row.location.reason,
          el('div',{},'При необходимости выделите область заново.'));
      }
      canvas.onpointerdown=e=>{canvas.setPointerCapture(e.pointerId);start=at(e);draw(e);};
      canvas.onpointermove=draw;canvas.onpointerup=e=>{draw(e);start=null;};
      canvas.onpointercancel=()=>{start=null;};
    };
    image.onerror=()=>{info.textContent='Не удалось открыть схему.';};
    image.src=file(row);
    dlg.append(info,canvas,coordinates,save);dlg.showModal();
  }

  async function review(row,decision,values,anchor=row.source_id||row.id) {
    await api(path+'/review',{method:'POST',body:{...ref(row),source_revision:row.current_revision,
      kind:row.kind,caption:row.caption,permitted:row.rights==='allowed',...values,decision}});
    await refresh(anchor);
    if(row.position_id) await actions.refreshFitment?.();
  }
  function removeButton(row) {
    const remove=button('Удалить',async()=>{
      const warning=row.position_id?'\nСвязь с позицией на схеме будет снята.':'';
      if(!confirm('Удалить «'+row.caption+'» из карточки запчасти?'+warning+'\nВернуть его на проверку можно в разделе «Скрытые источники и снятые фото».'))return;
      const panel=remove.closest('.pm-media'),tile=remove.closest('.gallery-tile');
      const index=[...panel.querySelectorAll('.gallery-tile')].indexOf(tile);
      const container=tile||remove.closest('.pm-photo');
      container.querySelector('.pm-delete-error')?.remove();
      remove.disabled=true;remove.textContent='Удаление…';
      try {
        await review(row,'rejected',{},tile?null:row.source_id||row.id);
        drafts.delete(row.id+'-'+row.revision);
        if(!panel.isConnected)return;
        const pictures=panel.querySelectorAll('.gallery-tile .pm-picture');
        const target=tile?pictures[Math.min(index,pictures.length-1)]:panel.querySelector('[data-group="'+row.source_id+'"] a');
        (target||panel.querySelector('.pm-archive summary'))?.focus();
      }catch(error){
        container.append(el('div',{class:'pm-delete-error pv-warning',role:'alert'},errorText(error)));
        remove.disabled=false;remove.textContent='Удалить';remove.focus();
      }
    },'pm-spec-link danger pm-delete');
    remove.setAttribute('aria-label','Удалить из карточки · '+row.caption);
    return remove;
  }
  function removed(row) {
    const box=el('div',{class:'pm-removed'},mediaPicture(file(row),row.caption),el('span',{},row.caption));
    if(manage)box.append(button('Вернуть на проверку',async()=>{
      box.inert=true;
      try{await review(row,'pending');}
      catch(error){box.append(el('span',{class:'pv-warning'},errorText(error)));}
      finally{box.inert=false;}
    }));
    return box;
  }
  function locate(row) {
    const loc=row.location,parked=row.location_parked,pending=row.location_status==='running'&&!parked;
    const controls=el('div',{class:'pm-locate'});
    const launch=button(parked?(row.location_resume_allowed?'Продолжить распознавание':'Приостановлено'):pending?'Идёт распознавание…':loc?'Повторить распознавание':'Найти деталь на схеме',()=>catalogSubmit(launch,async()=>{
      const choice=await researchOrder({title:'Найти деталь на схеме',vision:true,
        detail:part.brand_name+' · '+partArticle(part)+' · Позиция '+row.callout,
        approval:'Выбранному провайдеру будут отправлены изображение схемы, бренд, артикул и номер позиции. Результат нужно проверить.',
        resume:parked?{model:row.location_model}:null});
      if(choice) {
        await actions.start('locate',choice,{diagram_id:row.id,input_revision:row.revision});
        await refresh();
      }
    }),'pm-spec-link');
    launch.disabled=pending||!!parked&&!row.location_resume_allowed;
    if(parked&&!row.location_resume_allowed)controls.append(el('p',{class:'help'},'Запрос возобновится после возвращения карточки.'));
    if(row.location_error) controls.append(el('div',{class:'pv-warning'},row.location_error));
    if(loc?.region && !row.location_saved) {
      controls.append(button('Проверить выделение · '+row.callout,()=>outline(row,true),'primary'),
        button('Скрыть выделение',e=>catalogSubmit(e.currentTarget,async()=>{
          await api('/api/research/parts/'+part.id+'/'+row.location_id+'/dismiss',{method:'POST',body:{}});
          await Promise.all([refresh(),actions.refreshHistory()]);
        })),el('small',{},'Вернуть можно в разделе «История и варианты».'));
    } else if(loc && !loc.region) controls.append(el('div',{class:'help'},'Позиция не определена надёжно. '+loc.reason));
    controls.append(launch);
    return controls;
  }

  function tile(row,candidate,selection) {
    const saved=!candidate,kind=candidate?.kind||row.kind;
    const key=saved?row.id+'-'+row.revision:candidateKey(row,candidate);
    const draft=drafts.get(key);
    const caption=draft?.caption??(saved || (!row.file_digest && kind===row.kind)?row.caption:
      [part.brand_name,partArticle(part)].join(' '));
    const image=mediaPicture(saved?file(row):path+'/candidates/'+candidate.token,caption);
    const dims=candidate||row;
    const tag=!saved?'Со страницы':row.stale?'Сверьте заново':({exact:'Точный артикул',reference:'Ориентир',pending:'На проверке'})[row.decision];
    const meta=el('div',{class:'pm-photo-meta'},el('span',{},tag),dims.width+' × '+dims.height);
    const visual=el('div',{class:'pm-visual'},image,meta);
    const card=el('div',{class:'pm-photo'+(saved?' saved':' candidate')},visual);
    const controls=el('div',{class:'pm-photo-controls'});
    card.append(controls);
    if(!manage){
      controls.append(el('strong',{},kinds[kind]),el('div',{},caption),saved?el('small',{},row.eligible?'В предпросмотре':'Скрыто'):null);
      return card;
    }
    const kindInput=picker(draft?.kind||kind);
    const text=el('input',{type:'text',required:true,maxLength:400,value:caption});
    const rights=el('input',{type:'checkbox',checked:draft?.permitted??(saved && row.rights==='allowed')});
    const info=el('div',{class:'pm-photo-info',role:'status'});
    const callout=el('input',{maxLength:60,value:draft?.callout??row.callout,placeholder:'Например, 01A'});
    const tools=el('div',{class:'pm-photo-tools'});
    const exact=button('Добавить',()=>save('exact'),'primary');
    const reference=button('Как ориентир',()=>save('reference'));
    const buttons=el('div',{class:'actions'},exact,reference,saved?removeButton(row):null);
    const values=()=>({caption:text.value,kind:kindInput.value,permitted:rights.checked,callout:callout.value});
    const choice=decision=>({token:candidate.token,kind:kindInput.value,review:{decision,caption:text.value,permitted:rights.checked}});
    if(selection) {
      const check=el('input',{type:'checkbox'});
      visual.append(el('label',{class:'check pm-pick'},check,'Выбрать'));
      selection.push({check,choice,key});
    }
    function sync() {
      const checked=saved && !row.stale && row.decision!=='pending';
      const dirty=kindInput.value!==row.kind || text.value!==row.caption || rights.checked!==(row.rights==='allowed') || callout.value!==row.callout;
      for(const [btn,decision] of [[exact,'exact'],[reference,'reference']]){
        const current=checked && row.decision===decision;
        btn.textContent=current?(dirty?'Сохранить':decision==='exact'?'Добавлено':'Сохранено как ориентир'):
          decision==='reference'?'Как ориентир':checked?'Точный артикул':'Добавить';
        btn.disabled=current && !dirty;
        btn.classList.toggle('primary',current || (!checked && btn===exact));
      }
      info.textContent=dirty && saved?'Есть изменения. Сохраните решение.':saved && row.stale?'Изменились данные. Сверьте фото с артикулом.':
        saved && row.rights==='denied'?'Показ запрещён. Проверьте разрешение.':checked?(row.eligible?'В предпросмотре':'Только в админке'):'';
      tools.hidden=kindInput.value!==row.kind;
      const recognition=tools.querySelector('.pm-locate');
      if(recognition)recognition.hidden=callout.value!==row.callout;
    }
    controls.oninput=()=>{drafts.set(key,values());sync();};
    controls.onchange=controls.oninput;
    async function save(decision) {
      if(!text.value.trim()){text.focus();info.textContent='Укажите подпись.';return;}
      card.inert=true;info.textContent='Сохранение…';
      try {
        if(saved) await review(row,decision,values());
        else {
          const result=await api(path+'/attach',{method:'POST',body:{...ref(row),choices:[choice(decision)]}});
          if(result.items[0].duplicate){info.textContent='Этот кадр уже в карточке.';return;}
          batchSelections.get(row.source_id)?.keys.delete(key);
          expanded.add(row.source_id);
          await refresh(row.source_id);
        }
        drafts.delete(key);
      } catch(error){info.textContent=errorText(error);}
      finally{card.inert=false;}
    }
    controls.append(el('div',{class:'pm-photo-fields'},el('label',{},'Материал',kindInput),
      el('label',{class:'check'},rights,'Права получены')),
      el('label',{},'Подпись к изображению',text),buttons,info);
    if(saved && !row.stale && ['diagram','crop','outline'].includes(row.kind)){
      tools.append(button('Выделить контур',()=>outline(row),'pm-spec-link'));
      if(row.kind!=='outline' && row.decision!=='reference'){
        const details=el('details',{open:!!(row.location?.region && !row.location_saved)},
          el('summary',{},'Поиск на схеме'),el('label',{},'Позиция для распознавания',callout));
        if(row.callout) details.append(locate(row));
        else details.append(el('small',{},'Укажите позицию и сохраните изображение, чтобы запустить распознавание.'));
        tools.append(details);
      }
      controls.append(tools);
    }
    sync();
    return card;
  }

  async function fetchPage(row,host,rows) {
    const key=[row.id,row.revision,row.current_revision].join('-');
    host.classList.remove('selecting');
    host.textContent='Загружаем изображения со страницы…';
    let entry=pending.get(key);
    if(!entry || entry.until<Date.now()){
      entry={until:Date.now()+8*60*1000,request:api(path+'/discover',{method:'POST',body:ref(row)})};
      pending.set(key,entry);
    }
    const again=button('Повторить поиск на странице',()=>{pending.delete(key);fetchPage(row,host,rows);},'pm-spec-link');
    try{
      const {candidates}=await entry.request;
      if(!host.isConnected)return;
      const known=new Set(rows.map(r=>r.file_digest));
      const remaining=candidates.filter(c=>!known.has(c.digest) && !excluded.has(row.source_id+':'+c.digest));
      let batchState=batchSelections.get(row.source_id),lost=0;
      if(!batchState || batchState.revision!==row.current_revision) {
        lost=batchState?.keys.size||0;
        batchState={revision:row.current_revision,active:!!batchState?.active,keys:new Set()};
        batchSelections.set(row.source_id,batchState);
      }
      const available=new Set(remaining.map(c=>candidateKey(row,c)));
      for(const chosen of batchState.keys)if(!available.has(chosen)){batchState.keys.delete(chosen);lost++;}
      const missing=()=>lost?`Недоступно после обновления · ${lost}`:'';
      host.page.onEmpty(!candidates.length && !rows.some(r=>r.file_digest));
      if(!remaining.length && candidates.length && row.file_digest) {
        batchState.active=false;
        expanded.delete(row.source_id);
        host.replaceChildren('Других доступных кадров нет. ',lost?el('p',{role:'status'},missing()):null,
          button('Ещё со страницы',()=>{pending.delete(key);showPage(row.source_id);},'pm-spec-link'));
        return;
      }
      if(!remaining.length) {
        batchState.active=false;
        host.replaceChildren(el('details',{class:'pm-empty'},el('summary',{},candidates.length?'Других изображений нет':'Не удалось получить изображения'),
          el('div',{class:'help'},'Откройте сайт по ссылке выше. Если вы сохранили фото вручную, прикрепите его к карточке со ссылкой на эту страницу.'),
          el('div',{class:'actions'},again,manage?button('Прикрепить фото с компьютера',()=>upload(row)):null)),lost?el('p',{role:'status'},missing()):null);
        return;
      }
      const selection=manage && (remaining.length>1 || batchState.active)?[]:null;
      const grid=el('div',{class:'pm-photo-grid'},remaining.map(c=>tile(row,c,selection)));
      host.replaceChildren(grid);
      if(selection) {
        for(const v of selection)v.check.checked=batchState.keys.has(v.key);
        host.classList.toggle('selecting',batchState.active);
        const selected=()=>selection.filter(v=>v.check.checked);
        const hint=el('span',{role:'status'});
        const updateHint=()=>{hint.textContent=[selected().length?'Выбрано · '+selected().length:'Отметьте нужные кадры',missing()].filter(Boolean).join(' · ');};
        async function apply(decision) {
          const chosen=selected(),choices=chosen.map(v=>v.choice(decision));
          if(!choices.length || choices.some(c=>!c.review.caption.trim())){
            hint.textContent='Выберите кадры и проверьте подписи.';return;
          }
          host.inert=true;
          try {
            await api(path+'/attach',{method:'POST',body:{...ref(row),choices}});
            for(const v of chosen){drafts.delete(v.key);batchState.keys.delete(v.key);}
            expanded.add(row.source_id);
            await refresh(row.source_id);
          }catch(error){hint.textContent=errorText(error);}
          finally{host.inert=false;}
        }
        const batch=el('div',{class:'actions pm-batch-pictures'},button('Добавить выбранные',()=>apply('exact'),'primary'),
          button('Как ориентир',()=>apply('reference')),hint);
        const toggle=button(batchState.active?'Отменить выбор':'Выбрать несколько',()=>{
          const active=host.classList.toggle('selecting');
          batchState.active=active;
          toggle.textContent=active?'Отменить выбор':'Выбрать несколько';
          if(!active){for(const v of selection)v.check.checked=false;batchState.keys.clear();}
          lost=0;updateHint();
        },'pm-spec-link');
        for(const v of selection)v.check.onchange=()=>{
          if(v.check.checked)batchState.keys.add(v.key);else batchState.keys.delete(v.key);
          lost=0;updateHint();
        };
        updateHint();
        host.prepend(el('div',{class:'actions'},toggle,batch));
      }
      host.append(again);
    }catch(error){
      pending.delete(key);
      host.replaceChildren(el('div',{class:'help'},errorText(error)),again);
    }
  }
  // A hidden tab must not contact remote pages.
  const queue=[];
  let running=0;
  function pump(){
    while(running<2 && queue.length){
      const {row,host,rows}=queue.shift();
      if(!host.isConnected)continue;
      if(!host.getClientRects().length){observer.observe(host);continue;}
      running++;fetchPage(row,host,rows).finally(()=>{running--;pump();});
    }
  }
  const observer=new IntersectionObserver(entries=>{
    for(const e of entries) if(e.isIntersecting && e.target.getClientRects().length) {
      observer.unobserve(e.target);
      queue.push(e.target.page);
    }
    pump();
  });
  function showPage(id) {
    const page=pages.get(id);
    if(!page)return;
    const {host,row,rows}=page;
    expanded.add(id);observer.unobserve(host);
    host.closest('.pm-source').scrollIntoView({block:'nearest'});
    fetchPage(row,host,rows);
  }
  function group(rows,onEmpty) {
    const saved=rows.filter(r=>r.file_digest);
    const box=el('div',{class:'pm-photo-group'});
    if(saved.length)box.append(el('div',{class:'pm-photo-grid'},saved.map(r=>tile(r))));
    const row=rows.find(r=>!r.file_digest && !r.stale)||rows.find(r=>!r.stale);
    if(!row?.url || row.source_hidden)return box;
    const host=el('div',{class:'pm-page-images'});
    host.page={row,rows,host,onEmpty};
    pages.set(row.source_id,host.page);
    if(!row.file_digest || expanded.has(row.source_id)) {
      host.textContent='Изображения со страницы';
      observer.observe(host);
    } else host.append(button('Ещё со страницы',()=>showPage(row.source_id),'pm-spec-link'));
    box.append(host);
    return box;
  }
  const excluded=new Set();
  function reset(removedRows,activeSources) {
    observer.disconnect();pages.clear();queue.length=0;
    excluded.clear();
    for(const row of removedRows)excluded.add(row.source_id+':'+row.file_digest);
    let lost=0;
    if(activeSources)for(const [source,state] of batchSelections)if(!activeSources.has(source)){
      lost+=state.keys.size;batchSelections.delete(source);
    }
    return lost;
  }
  return {group,showPage,removed,removeButton,upload,modal,reset};
}
