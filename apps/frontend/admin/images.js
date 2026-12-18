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
  const pending=new Map(),pages=new Set();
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
    const dlg=modal('Загрузка изображений');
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
    dlg.append(row?el('p',{},'Источник · ',sourceLink(row)):el('p',{},'Каждый файл будет добавлен отдельно для проверки.'),
      el('label',{},'Вид изображений',select),drop,info,submit);
    dlg.showModal();
  }

  function outline(row,proposed=false) {
    const dlg=modal('Контур детали из схемы'),canvas=el('canvas',{'aria-label':'Область выделения на схеме'});
    const image=new Image(),info=el('div',{role:'status'},'Загрузка схемы…');
    const ctx=canvas.getContext('2d');
    let start,region;
    const save=button('Сохранить контур отдельно',async()=>{
      dlg.inert=true;
      try{
        const result=await api(path+'/crop',{method:'POST',body:{...ref(row),region,recognition_run:proposed?row.location_id:undefined}});
        dlg.close();await refresh();status.textContent=message([result]);
      }catch(error){info.textContent=errorText(error);}
      finally{dlg.inert=false;}
    },'primary');
    save.disabled=true;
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
    function paint({left,top,width,height}){
      region={left,top,width,height};save.disabled=width<8||height<8;
      ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(image,0,0);
      ctx.fillStyle='#102b3366';ctx.beginPath();ctx.rect(0,0,canvas.width,canvas.height);
      ctx.rect(left,top,width,height);ctx.fill('evenodd');
      ctx.strokeStyle='#009865';ctx.lineWidth=Math.max(1,2*canvas.width/canvas.clientWidth);ctx.strokeRect(left,top,width,height);
      info.textContent=width+' × '+height+' px'+(save.disabled?' · Выделите область от 8 × 8 px':'');
    }
    image.onload=()=>{
      canvas.width=image.naturalWidth;canvas.height=image.naturalHeight;ctx.drawImage(image,0,0);
      info.textContent='Обведите деталь прямоугольником. Исходная схема сохранится.';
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
    dlg.append(info,canvas,save);dlg.showModal();
  }

  async function fetchPage(row,host) {
    const key=[row.id,row.revision,row.current_revision].join('-');
    host.textContent='Загружаем изображения со страницы…';
    let entry=pending.get(key);
    if(!entry || entry.until<Date.now()){
      entry={until:Date.now()+8*60*1000,request:api(path+'/discover',{method:'POST',body:ref(row)})};
      pending.set(key,entry);
    }
    const again=button('Обновить со страницы',()=>{pending.delete(key);fetchPage(row,host);},'pm-spec-link');
    try{
      const {candidates}=await entry.request;
      if(!candidates.length) throw Error('Сайт не отдал доступные изображения. Можно открыть страницу и загрузить файл вручную.');
      const grid=el('div',{class:'pm-candidates'}),feedback=el('span',{role:'status'});
      const inputs=[];
      const add=button('Добавить выбранные',async()=>{
        const choices=inputs.filter(v=>v.check.checked).map(v=>({token:v.token,kind:v.select.value}));
        if(!choices.length)return;
        host.inert=true;
        try{
          const result=await api(path+'/attach',{method:'POST',body:{...ref(row),choices}});
          await refresh();status.textContent=message(result.items);
        }catch(error){feedback.textContent=errorText(error);}
        finally{host.inert=false;}
      },'primary');
      add.disabled=true;
      for(const c of candidates){
        const select=picker(c.kind),check=el('input',{type:'checkbox'});
        inputs.push({select,check,token:c.token});
        check.onchange=()=>{
          const total=inputs.filter(i=>i.check.checked).length;
          add.disabled=!total;add.textContent=total?'Добавить в карточку · '+total:'Добавить выбранные';
        };
        select.onchange=()=>{check.checked=true;check.onchange();};
        grid.append(el('div',{},mediaPicture(path+'/candidates/'+c.token,kinds[c.kind]),
          el('label',{class:'check'},manage?check:null,c.width+' × '+c.height),manage?select:null));
      }
      host.replaceChildren(el('div',{class:'help'},'Со страницы источника · Сверьте артикул и вид каждого изображения.'),grid,
        el('div',{class:'actions'},manage?add:null,again,feedback));
    }catch(error){
      pending.delete(key);
      host.replaceChildren(el('div',{class:'help'},errorText(error)),again);
    }
  }
  // Opening a card with the media section closed must not contact external sites.
  const queue=[];
  let running=0;
  function pump(){
    while(running<2 && queue.length){
      const {row,host}=queue.shift();
      if(!host.isConnected || !host.getClientRects().length) continue;
      running++;fetchPage(row,host).finally(()=>{running--;pump();});
    }
  }
  const observer=new IntersectionObserver(entries=>{
    for(const e of entries) if(e.isIntersecting && e.target.getClientRects().length){
      observer.unobserve(e.target);queue.push({row:e.target.material,host:e.target});
    }
    pump();
  });
  function block(row){
    const saved=!!row.file_digest,active=!row.stale && row.decision!=='rejected';
    const box=el('div',{class:'pm-gallery'});
    if(saved) {
      box.append(mediaPicture(file(row),row.caption),el('small',{},row.width+' × '+row.height+' px'));
      if(manage && active && ['diagram','crop','outline'].includes(row.kind))
        box.append(button('Выделить контур',()=>outline(row),'pm-spec-link'));
    }
    if(saved && active && manage && ['diagram','crop'].includes(row.kind) && row.decision!=='reference') {
      const loc=row.location,pending=row.location_status==='running';
      const controls=el('div',{class:'pm-locate'});
      const launch=button(pending?'Идёт распознавание…':loc?'Повторить распознавание':'Найти деталь на схеме',()=>catalogSubmit(launch,async()=>{
        const choice=await researchOrder({title:'Найти деталь на схеме',vision:true,
          detail:part.brand_name+' · '+part.numbers.find(n=>n.is_primary).number+' · Позиция '+row.callout,
          approval:'Выбранному провайдеру будут отправлены изображение схемы, бренд, артикул и номер позиции. Результат нужно проверить.'});
        if(choice) {
          await actions.start('locate',choice,{diagram_id:row.id,input_revision:row.revision});
          await refresh();
        }
      }),'pm-spec-link');
      launch.disabled=pending;
      if(!row.callout) controls.append(el('div',{class:'help'},'Для распознавания укажите позицию в форме схемы и сохраните её.'));
      else {
        if(row.location_error) controls.append(el('div',{class:'pv-warning'},row.location_error));
        if(loc?.region && !row.location_saved) {
          controls.append(button('Проверить выделение · '+row.callout,()=>outline(row,true),'primary'),
            button('Отклонить выделение',e=>catalogSubmit(e.currentTarget,async()=>{
              await api('/api/research/parts/'+part.id+'/'+row.location_id+'/dismiss',{method:'POST',body:{}});
              await refresh();
            })));
        } else if(loc && !loc.region) controls.append(el('div',{class:'help'},'Позиция не определена надёжно. '+loc.reason));
        controls.append(launch);
      }
      box.append(controls);
    }
    if(row.url && active) {
      const host=el('div',{class:'pm-page-images'});
      if(!saved) {
        const key=JSON.stringify([row.url,row.image_url]);
        if(!pages.has(key)){
          pages.add(key);host.material=row;observer.observe(host);
        }
        host.append(button('Показать со страницы',()=>{observer.unobserve(host);fetchPage(row,host);},'pm-spec-link'));
      } else {
        host.append(button('Ещё со страницы',()=>fetchPage(row,host),'pm-spec-link'));
      }
      box.append(host);
      if(manage && !saved) box.append(button('Загрузить файл для этого источника',()=>upload(row),'pm-spec-link'));
    }
    return box;
  }
  return {block,upload,reset:()=>{observer.disconnect();pages.clear();queue.length=0;},file};
}
