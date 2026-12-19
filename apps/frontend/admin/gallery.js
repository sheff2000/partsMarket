'use strict';

function galleryOrder(part,data,refresh,removeButton) {
  const rows=data.items.filter(r=>r.file_digest && r.decision!=='rejected').sort((a,b)=>a.display_index-b.display_index);
  const box=el('div',{class:'gallery-order'});
  if(!rows.length) return box;
  const canEdit=has('catalog.manage'),grid=el('div',{class:'gallery-strip'}),info=el('span',{class:'help',role:'status'});
  const button=(text,fn,title,disabled=false)=>el('button',{type:'button',onClick:fn,title,'aria-label':title,disabled},text);
  let main=rows.find(r=>r.is_main)?.id||null,dragged;
  async function save(next,cover,focus){
    if(grid.inert || !canEdit)return;
    grid.inert=true;info.textContent='Сохранение…';
    try {
      const result=await api('/api/media/parts/'+part.id+'/gallery',{method:'PUT',body:{
        part_revision:part.revision,brand_revision:part.brand_revision,revision:data.gallery_revision,
        main_id:cover,order:next.map(r=>r.id)}});
      data.gallery_revision=result.revision;
      rows.splice(0,rows.length,...next);main=cover;
      rows.forEach((r,i)=>{r.is_main=r.id===cover;r.display_index=i+1;});
      info.textContent='Сохранено';render();
      grid.inert=false;
      grid.children[focus]?.querySelector('.gallery-buttons button')?.focus({preventScroll:true});
      if(!grid.isConnected) await refresh();
    }catch(error){
      info.replaceChildren(errorText(error),' ',button('Обновить',refresh,'Обновить порядок'));
    }finally{grid.inert=false;}
  }
  function move(from,to){
    if(from===to || from==null || to<0 || to>=rows.length)return;
    const next=rows.slice();next.splice(to,0,next.splice(from,1)[0]);save(next,main,to);
  }
  function render(){
    grid.replaceChildren(...rows.map((r,i)=>{
      const cover=r.id===main;
      const tile=el('div',{class:'gallery-tile'+(cover?' main':''),draggable:canEdit},
        mediaPicture('/api/media/parts/'+part.id+'/files/'+r.id,r.caption),
        el('div',{class:'gallery-number'},
          el('span',{},String(i+1),r.decision==='reference'?' · Ориентир':''),
          el('span',{class:'gallery-visibility'},r.eligible?'В предпросмотре':'Скрыто'),
          canEdit?removeButton(r):null));
      if(canEdit){
        const pick=button(cover?'★ Главное':'☆ Главным',()=>save(rows.slice(),cover?null:r.id,i),
          (cover?'Снять выбор главного изображения':'Сделать главным')+' · '+r.caption);
        pick.setAttribute('aria-pressed',String(cover));
        tile.append(el('div',{class:'gallery-buttons'},pick,button('←',()=>move(i,i-1),'Переместить влево',!i),
          button('→',()=>move(i,i+1),'Переместить вправо',i===rows.length-1)));
        tile.querySelectorAll('a,img').forEach(node=>{node.draggable=false;});
        tile.ondragstart=e=>{dragged=i;e.dataTransfer.effectAllowed='move';e.dataTransfer.setData('text/plain',r.id);};
        tile.ondragover=e=>{if(dragged!=null){e.preventDefault();tile.classList.add('destination');}};
        tile.ondragleave=()=>tile.classList.remove('destination');
        tile.ondrop=e=>{e.preventDefault();tile.classList.remove('destination');move(dragged,i);dragged=null;};
        tile.ondragend=()=>{dragged=null;grid.querySelectorAll('.destination').forEach(n=>n.classList.remove('destination'));};
      } else if(cover) tile.append(el('strong',{},'★ Главное'));
      return tile;
    }));
    hint.textContent=rows.some(r=>r.id===main && !r.eligible)
      ?'Главное изображение скрыто. В предпросмотре первым откроется доступный кадр.'
      :canEdit?'Перетащите кадр или используйте стрелки. Изменения сохраняются сразу.':'';
  }
  const hint=el('p',{class:'help'});
  box.append(el('div',{class:'toolbar'},el('strong',{},'Галерея · ',rows.length),info),hint,grid);
  render();
  return box;
}

function buyerGallery(files,label,uk) {
  const gallery=el('div',{class:'pv-gallery'}),stage=el('figure'),strip=el('div',{class:'pv-strip'});
  const select=index=>{
    const current=files[index],caption=label(current);
    const display=mediaPicture(current.image_url,caption,false,current.regions);
    const legend=el('figcaption',{},caption);
    if(current.regions.length) {
      const show=el('button',{type:'button',class:'pm-spec-link'},uk?'Показати деталь':'Показать деталь');
      const img=display.querySelector('img');
      show.onclick=()=>{
        const canvas=display.querySelector('canvas');
        if(canvas){canvas.remove();img.hidden=false;show.textContent=uk?'Показати деталь':'Показать деталь';return;}
        if(!img.naturalWidth)return;
        display.append(markDiagram(img,current.regions));img.hidden=true;
        show.textContent=uk?'Сховати виділення':'Скрыть выделение';
      };
      legend.append(' ',show);
    }
    stage.replaceChildren(current.reference?el('div',{class:'pv-reference'},uk?'Орієнтовне зображення':'Ориентировочное изображение'):document.createTextNode(''),display,legend);
    [...strip.children].forEach((b,i)=>b.setAttribute('aria-pressed',String(i===index)));
  };
  if(files.length>1) files.forEach((f,i)=>{
    strip.append(el('button',{type:'button',onClick:()=>select(i),title:label(f)},
      el('img',{src:f.image_url+'?size=thumb',alt:label(f),loading:'lazy'}),f.reference?el('small',{},uk?'Орієнтир':'Ориентир'):null));
  });
  gallery.append(stage,strip);select(Math.max(files.findIndex(f=>f.main),0));
  return gallery;
}

function markDiagram(image,regions){
  const canvas=el('canvas',{width:image.naturalWidth,height:image.naturalHeight,'aria-label':image.alt});
  const ctx=canvas.getContext('2d');ctx.drawImage(image,0,0);
  const line=Math.max(2,canvas.width/220);
  for(const {left,top,width,height} of regions) {
    ctx.fillStyle='rgba(252,185,36,.17)';ctx.fillRect(left,top,width,height);
    ctx.strokeStyle='#fff';ctx.lineWidth=line*1.7;ctx.strokeRect(left,top,width,height);
    ctx.strokeStyle='#be3e0c';ctx.lineWidth=line;ctx.strokeRect(left,top,width,height);
  }
  return canvas;
}
