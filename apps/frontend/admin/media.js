'use strict';

function mediaBlock(part,actions) {
  const path='/api/media/parts/'+part.id, manage=has('catalog.manage');
  const kinds={photo:'Фото детали',marking:'Маркировка',installed:'На автомобиле',packaging:'Упаковка',
    diagram:'Схема узла',crop:'Фрагмент схемы',outline:'Контур детали',location:'Место установки'};
  const decisions={pending:'Нужно проверить',exact:'Точный артикул',reference:'Только ориентир',rejected:'Отклонено'};
  const rights={unknown:'Права не проверены',denied:'Публикация запрещена',allowed:'Есть разрешение'};
  const button=(title,onClick,cls='')=>el('button',{type:'button',onClick,class:cls},title);
  const count=el('span'),launch=el('span'),editor=el('div',{class:'pm-spec-editor'}),list=el('div');
  const status=el('div',{class:'pm-feedback',role:'status'});
  const files=mediaFiles(part,kinds,refresh,status,actions);
  const origin=row=>row.url?sourceLink({url:row.url,source_name:row.stale?row.source_name:row.search_name||row.source_name}):'Ручная загрузка';
  const panel=el('details',{class:'pm-spec-panel pm-media',open:catalogLocation().params.get('block')==='media'},
    el('summary',{},'Фото и схемы',count),
    el('div',{class:'actions'},manage?button('Загрузить изображения',()=>files.upload(),'primary'):null,launch,manage?button('+ Добавить ссылку',()=>edit()):null),
    el('p',{class:'help'},'Видимые страницы источников загружаются для просмотра. В карточку сохраняются только выбранные изображения.'),status,editor,list);
  let data,version=0;
  function entry(row) {
    const state=row.stale && row.decision!=='rejected'?'Сверить источник':decisions[row.decision];
    const description=[row.view,row.group_name,row.title,row.code,row.configuration,row.callout && 'Поз. '+row.callout].filter(Boolean);
    return el('article',{class:'pm-material'},
      el('div',{},el('div',{class:'help'},kinds[row.kind],' · ',origin(row)),
        el('strong',{},row.caption),description.length?el('div',{},description.join(' · ')):null,
        row.image_url?el('div',{},sourceLink({url:row.image_url,source_name:'Файл источника'})):null,
        row.derived_from?el('div',{},sourceLink({url:path+'/files/'+row.derived_from,source_name:'Исходная схема'})):null,
        row.note?el('div',{class:'help'},row.note):null,
        row.neighbors.length?el('details',{},el('summary',{},'На этой схеме · ',row.neighbors.length),
          row.neighbors.map(n=>el('div',{},catalogLink('Поз. '+n.callout+' · '+n.brand+' '+n.number+' · '+n.name,
            catalogPath('parts',n.id,new URLSearchParams({block:'media'}))))),
          el('small',{},'Соседство на схеме не подтверждает комплектность или совместимость.')):null),
      el('div',{},el('span',{class:'pm-state '+(row.stale || row.decision==='pending'?'review':'done')},state),
        el('div',{class:'help'},row.eligible?'Можно отобрать для публикации':rights[row.rights]),
        row.rights_note?el('div',{class:'help'},row.rights_note):null,
        el('div',{class:'help'},row.run_id && row.revision==='1'?'Поиск ИИ':row.author,' · ',date(row.updated_at))),
      manage?button(row.decision==='pending' || row.stale?'Проверить':'Изменить',()=>edit(row),'pm-spec-link'):null,files.block(row));
  }
  function render() {
    const visible=data.items.filter(i=>i.decision!=='rejected'), rejected=data.items.filter(i=>i.decision==='rejected');
    const pending=visible.filter(i=>i.stale || i.decision==='pending' || (i.location?.region && !i.location_saved)).length;
    count.textContent=visible.length?' · '+visible.length+(pending?' · Проверить '+pending:''):'';
    files.reset();list.replaceChildren();
    if (data.latest?.uncertainty) list.append(el('p',{class:'notice'},data.latest.uncertainty));
    if (data.latest?.count===0) list.append(el('p',{},'Последний поиск не дал подходящих материалов.'));
    if (!data.items.length) list.append(el('p',{class:'help'},'Добавьте фото, схему или контур с компьютера либо найдите материалы через ИИ. Права на публикацию проверяются отдельно.'));
    list.append(galleryOrder(part,data,refresh),...visible.map(entry));
    if (rejected.length) list.append(el('details',{},el('summary',{},'Отклонено · ',rejected.length),rejected.map(entry)));
  }
  async function refresh() {
    const n=++version;
    try {
      const next=await api(path);
      if(n!==version) return;
      data=next;render();
      if(editor.childElementCount) status.textContent='Данные обновились. Ввод сохранён в форме, сверьте источник перед записью.';
    } catch(error) {status.textContent=errorText(error);}
  }
  actions.refreshMedia=refresh;
  function edit(row={}) {
    if (editor.childElementCount) {
      status.textContent='Сохраните или отмените текущую правку.';
      editor.scrollIntoView({block:'nearest'});return;
    }
    status.textContent='';
    const field=(title,key,maxLength,options={})=>inputField(title,key,row[key]||'',{maxLength,id:'media-'+key,...options});
    const select=(title,key,values)=>catalogSelect(title,key,Object.entries(values),row[key]);
    const diagram=el('div',{class:'fields'},
      field('Группа узлов · выберите или введите новую','group_name',160),
      field('Название схемы','title',240),field('Код схемы','code',100),field('Позиция на схеме','callout',60));
    diagram.querySelector('input').setAttribute('list','media-groups');
    const permit=el('div',{class:'fields'},row.file_digest?null:field('Ссылка на изображение','image_url',2048,{type:'url'}),
      field('Основание или ограничение','rights_note',1000));
    const form=el('form',{},
      row.file_digest?mediaPicture(files.file(row),row.caption):null,
      row.id?el('p',{},origin(row),row.url?' · ':'',row.stale?row.findings:row.search_findings||row.findings):field('Страница с материалом','url',2048,{type:'url',required:true}),
      row.stale?el('p',{class:'notice'},'Изменился источник или артикул. Сверьте материал заново.'):null,
      el('div',{class:'fields'},select('Материал','kind',kinds),field('Подпись к изображению','caption',400,{required:true}),
        field('Ракурс','view',100),field('Конфигурация из источника','configuration',300)),
      el('datalist',{id:'media-groups'},(data?.groups||[]).map(name=>el('option',{value:name}))),diagram,
      el('div',{class:'fields'},select('Связь с деталью','decision',decisions),field('Пояснение или причина отклонения','note',1000)),
      el('details',{open:!!row.file_digest || !!row.image_url || !!row.rights_note || row.rights==='denied'},
        el('summary',{},'Файл и права · ',rights[row.rights||'unknown']),select('Публичное использование','rights',rights),permit),
      el('div',{class:'actions'},el('button',{type:'submit',class:'primary'},'Сохранить материал'),
        button('Отмена',()=>{editor.replaceChildren();status.textContent='';})));
    const f=form.elements;
    function sync() {
      diagram.hidden=!['diagram','crop'].includes(f.kind.value);
      for(const input of diagram.querySelectorAll('input')) {
        input.disabled=diagram.hidden;
        input.required=!diagram.hidden && f.decision.value==='exact' && input.name!=='code';
      }
      f.note.required=f.decision.value==='rejected';
      f.rights_note.required=f.rights.value==='allowed';
      if(f.image_url) f.image_url.required=f.rights_note.required;
      permit.closest('details').querySelector('summary').textContent='Файл и права · '+rights[f.rights.value];
    }
    form.addEventListener('change',sync,true);
    if(f.image_url) f.image_url.oninput=()=>{
      if (row.rights==='allowed' && f.image_url.value!==row.image_url && f.rights.value==='allowed') {
        f.rights.value='unknown';sync();
      }
    };
    form.addEventListener('invalid',event=>{const parent=event.target.closest('form details');if(parent)parent.open=true;},true);
    form.onsubmit=e=>{
      e.preventDefault();
      const body={...formValues(form),part_revision:part.revision,brand_revision:part.brand_revision,revision:row.revision||'0'};
      if(row.file_digest) body.image_url=row.image_url;
      if(row.id) Object.assign(body,{id:row.id,url:row.url,source_revision:row.current_revision});
      catalogSubmit(form,async()=>{
        form.inert=true;
        try {
          data=await api(path,{method:'PUT',body});
          version++;editor.replaceChildren();render();
          status.textContent='Сохранено · '+decisions[body.decision]+'.';
          await actions.refreshFitment();
          if(!row.id) await Promise.all([actions.reloadContent('media'),actions.refreshSpecifications()]);
        } finally {form.inert=false;}
      });
    };
    editor.replaceChildren(form);sync();editor.scrollIntoView({block:'nearest'});
  }
  refresh();
  return {panel,launch};
}
