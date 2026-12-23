'use strict';

function mediaBlock(part,actions) {
  const path='/api/media/parts/'+part.id,manage=has('catalog.manage');
  const basis={part_revision:part.revision,brand_revision:part.brand_revision};
  const kinds={photo:'Фото детали',marking:'Маркировка',installed:'На автомобиле',packaging:'Упаковка',
    diagram:'Схема узла',crop:'Фрагмент схемы',outline:'Контур детали',location:'Место установки'};
  const button=(title,onClick,cls='')=>el('button',{type:'button',onClick,class:cls},title);
  const launch=el('span'),progress=el('span',{role:'status'}),list=el('div'),count=el('span',{class:'help'});
  const status=el('div',{class:'pm-feedback',role:'status'});
  const files=mediaFiles(part,kinds,refresh,status,actions);
  const origin=row=>sourceLink({url:row.url,source_name:row.search_name||row.source_name||new URL(row.url).hostname});
  const panel=el('section',{class:'panel pm-media','aria-label':'Фото и схемы'},
    el('div',{class:'toolbar'},el('div',{class:'actions'},manage?button('Загрузить изображения',()=>files.upload(),'primary'):null,
      launch,manage?button('+ Добавить ссылку',addLink):null,button('Проверить схемы',()=>schemeReview([part.id]))),count),
    progress,status,list);
  let data,version=0;
  const groupId=row=>row.source_id||row.id;
  function render(anchor) {
    const previous=anchor && list.querySelector('[data-group="'+anchor+'"]')?.getBoundingClientRect().top;
    const visible=data.items.filter(r=>r.decision!=='rejected');
    const removed=data.items.filter(r=>r.decision==='rejected' && r.file_digest);
    const hidden=new Map(),groups=new Map();
    for(const row of data.items) {
      if(row.source_hidden) hidden.set(row.source_id,row);
      if(row.decision==='rejected')continue;
      const id=groupId(row);
      if(!groups.has(id))groups.set(id,[]);
      groups.get(id).push(row);
    }
    const pending=visible.filter(i=>i.stale || i.decision==='pending' || (i.location?.region && !i.location_saved)).length;
    const images=visible.filter(i=>i.file_digest).length;
    actions.report('media',{value:'В галерее · '+images,filled:images>0,review:pending?'Проверить · '+pending:null});
    count.textContent=pending?'На проверке · '+pending:'';
    files.reset(removed);
    const gallery=galleryOrder(part,data,refresh,files.removeButton);
    const nodes=[gallery];
    const unavailable=el('details',{class:'pm-unavailable',hidden:true,open:!!list.querySelector('.pm-unavailable[open]')},el('summary'));
    function sortEmpty(article,empty) {
      if(!article.isConnected)return;
      if(empty)unavailable.append(article);
      else if(article.parentElement===unavailable)unavailable.before(article);
      const total=unavailable.childElementCount-1;
      unavailable.hidden=!total;
      unavailable.firstChild.textContent='Страницы без доступных изображений · '+total;
    }
    if(data.latest?.uncertainty) nodes.push(el('p',{class:'notice'},data.latest.uncertainty));
    if(data.latest?.count===0) nodes.push(el('p',{},'Последний поиск не дал подходящих материалов.'));
    if(!visible.length) nodes.push(el('p',{class:'help'},'Загрузите фотографии с компьютера или найдите их по бренду и артикулу.'));
    else nodes.push(el('p',{class:'pm-media-guide'},el('strong',{},'Добавить'),' — точный артикул. ',
      el('strong',{},'Как ориентир'),' — пример с пометкой о возможных отличиях. Без прав снимок виден только в админке.',
      manage && visible.some(r=>r.url && !r.source_hidden)?' Скрытую страницу можно вернуть из «Скрытые источники и снятые фото». Добавленные фото останутся в карточке.':null));
    for(const [id,rows] of groups) {
      const row=rows.find(r=>!r.file_digest && !r.stale)||rows[0];
      const header=el('div',{class:'pm-source-head'},el('div',{},row.url?origin(row):el('strong',{},row.derived_from?'Из схемы':'С компьютера'),
        row.source_hidden?' · Сохранённые изображения':row.url?el('div',{class:'pm-source-text'},row.stale?row.findings:row.search_findings||row.findings):null));
      if(manage && row.url && !row.source_hidden) {
        const dismiss=button('Скрыть источник',()=>visibility(row,true,header),'pm-spec-link');
        dismiss.title='Скрыть страницу из подбора фото этой запчасти. Сохранённые файлы останутся.';
        header.append(dismiss);
      }
      const article=el('article',{class:'pm-source','data-group':id},header);
      const stale=rows.find(r=>!r.file_digest && r.stale && r.decision==='pending');
      if(stale) {
        const warning=el('div',{class:'notice'},'Источник изменился. Откройте страницу и сверьте артикул. ');
        if(manage)warning.append(button('Артикул совпадает, показать фото',async()=>{
          warning.inert=true;
          try {
            const {id,url,revision,kind,caption,image_url,group_name,title,code,configuration,callout,note,view,rights,rights_note}=stale;
            const next=await api(path,{method:'PUT',body:{...basis,id,url,revision,kind,caption,image_url,
              group_name,title,code,configuration,callout,note,view,rights,rights_note,source_revision:stale.current_revision,decision:'pending'}});
            version++;data=next;render(stale.source_id);
          }catch(error){warning.append(el('div',{},errorText(error)));}
          finally{warning.inert=false;}
        },'pm-spec-link'));
        article.append(warning);
      }
      article.append(files.group(rows,empty=>sortEmpty(article,empty)));
      nodes.push(article);
    }
    nodes.push(unavailable);
    if(hidden.size || removed.length) {
      const archive=el('details',{class:'pm-archive',open:!!list.querySelector('.pm-archive[open]')},
        el('summary',{},'Скрытые источники и снятые фото · ',hidden.size+removed.length));
      for(const row of hidden.values()) {
        const line=el('div',{class:'pm-source-head'},origin(row));
        if(manage)line.append(button('Вернуть источник',()=>visibility(row,false,line)));
        archive.append(line);
      }
      for(const row of removed)archive.append(files.removed(row));
      nodes.splice(1,0,archive);
    }
    list.replaceChildren(...nodes);
    if(previous!=null && panel.getClientRects().length) {
      const current=list.querySelector('[data-group="'+anchor+'"]');
      if(current)window.scrollBy(0,current.getBoundingClientRect().top-previous);
    }
  }
  async function refresh(anchor) {
    const n=++version;
    try {
      const next=await api(path);
      if(n!==version)return;
      data=next;render(typeof anchor==='string'?anchor:null);
    } catch(error) {if(n===version){actions.report('media',{error:true});status.textContent=errorText(error);}}
  }
  actions.refreshMedia=refresh;

  async function visibility(row,hidden,host) {
    host.inert=true;
    try {
      const next=await api(path+'/source-visibility',{method:'PUT',body:{...basis,source_id:row.source_id,
        source_revision:row.current_revision,revision:row.visibility_revision,hidden}});
      version++;data=next;render(row.source_id);
      status.replaceChildren(hidden?'Источник скрыт для этой запчасти. ':'Источник возвращён. ');
      if(hidden)status.append(button('Вернуть источник',()=>visibility(data.items.find(r=>r.source_id===row.source_id),false,status),'pm-spec-link'));
    } catch(error){host.append(el('span',{class:'pv-warning'},errorText(error)));}
    finally{host.inert=false;}
  }
  function addLink() {
    const dlg=files.modal('Добавить страницу с изображениями');
    const url=el('input',{type:'url',required:true,maxLength:2048,placeholder:'https://…'});
    const info=el('div',{role:'status'});
    const form=el('form',{},el('label',{},'Страница или ссылка на изображение',url),info,
      el('button',{type:'submit',class:'primary'},'Показать изображения'));
    form.onsubmit=async e=>{
      e.preventDefault();form.inert=true;
      try{
        const href=new URL(url.value).href;
        const existing=data?.items.find(r=>r.url===href && r.decision!=='rejected');
        if(existing) {
          if(existing.source_hidden)throw Error('Верните страницу в разделе «Скрытые источники и снятые фото».');
          dlg.close();files.showPage(existing.source_id);
          return;
        }
        const caption=[part.brand_name,part.numbers.find(n=>n.is_primary).number].join(' ');
        const next=await api(path,{method:'PUT',body:{...basis,url:href,revision:'0',caption,kind:'photo',decision:'pending',rights:'unknown'}});
        version++;data=next;render();dlg.close();
        files.showPage(next.items.find(r=>r.url===href)?.source_id);
        await Promise.all([actions.reloadContent('media'),actions.refreshSpecifications()]);
      }catch(error){info.textContent=errorText(error);}
      finally{form.inert=false;}
    };
    dlg.append(form);dlg.showModal();
  }
  refresh();
  return {panel,launch,progress};
}
