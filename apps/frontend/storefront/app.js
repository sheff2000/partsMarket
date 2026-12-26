import {offer} from './offer.js';
import {detail} from './detail.js';

const params=new URLSearchParams(location.search);
const get=k=>params.get(k)||'';
const uk=get('lang')!=='ru';
const t=(ua,ru)=>uk?ua:ru;
const esc=v=>String(v??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
function href(changes) {
  const p=new URLSearchParams(params);
  for(const [k,v] of Object.entries(changes)) v?p.set(k,v):p.delete(k);
  return '?'+p;
}
const home=uk?'/':'/?lang=ru';
const main=document.querySelector('main');
const title=t('Каталог автозапчастин','Каталог автозапчастей');
const reset=t('Скинути все','Сбросить всё');
const check=t('Потребує уточнення','Требует уточнения');
const search=t('Артикул, назва або бренд','Артикул, название или бренд');
let categoryUnpublished=false;
const icon=path=>`<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
document.documentElement.lang=t('uk','ru');
document.title=title+' · partsMarket';
document.querySelector('header').innerHTML=`
  <a class="skip" href="#main">${t('До вмісту','К содержимому')}</a>
  <div class="wrap bar">
    <a class="logo" href="${home}"><i aria-hidden="true"></i>parts<span>Market</span></a>
    <form role="search" id="search">
      <input type="search" maxlength="120" aria-label="${search}" placeholder="${search}" value="${esc(get('q'))}">
      <button>${icon('M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M15 15l6 6')}${t('Знайти','Найти')}</button>
    </form>
    <nav aria-label="${t('Мова','Язык')}">${['uk','ru'].map(l=>`<a lang="${l}" ${l===document.documentElement.lang?'aria-current="true"':''}
      href="${href({lang:l})}">${l==='uk'?'UA':'RU'}</a>`).join('')}</nav>
  </div>`;
document.querySelector('#search').onsubmit=e=>{
  e.preventDefault();
  location.search=href({q:e.target.elements[0].value.trim(),cat:categoryUnpublished?null:get('cat'),page:null,part:null});
};

function options(list,selected,label) {
  return `<option value="">${label}</option>`+list.map(v=>{
    const [key,name]=Array.isArray(v)?v:[v,v];
    return `<option value="${esc(key)}" ${selected===key?'selected':''}>${esc(name)}</option>`;
  }).join('');
}
const vehicleKey=['car','model','make'].find(get);
const vehicleHref=changes=>href({make:null,model:null,car:null,page:null,...changes});
const distinct=rows=>[...new Map(rows)];
function vehicle(cars,current) {
  const [make,model,year]=document.querySelectorAll('#vehicle select');
  // Static assets can update before an already running API process restarts.
  const annualOnly=cars.length>0 && !cars[0].make_id;
  if(annualOnly) {
    model.required=year.required=true;
    for(const car of cars) {
      car.make_id=car.make;
      car.model_id=JSON.stringify([car.make,car.model]);
    }
  }
  make.innerHTML=options(distinct(cars.map(c=>[c.make_id,c.make])),current?.make_id,'Марка');
  function years(selected) {
    year.disabled=!model.value;
    year.innerHTML=options(cars.filter(c=>c.model_id===model.value)
      .map(c=>[c.id,c.year]),selected,annualOnly?t('Модельний рік','Модельный год'):t('Усі роки','Все годы'));
  }
  function models(selected) {
    model.disabled=!make.value;
    model.innerHTML=options(distinct(cars.filter(c=>c.make_id===make.value).map(c=>[c.model_id,c.model])),
      selected,annualOnly?'Модель':t('Усі моделі','Все модели'));
  }
  models(vehicleKey==='make'?null:current?.model_id);
  years(get('car'));
  make.onchange=()=>{models();years();};
  model.onchange=()=>years();
  document.querySelector('#vehicle').onsubmit=e=>{
    e.preventDefault();
    location.search=vehicleHref(year.value?{car:year.value}:model.value?{model:model.value}:{make:make.value});
  };
}
function vehicleLinks(cars,current) {
  if(!current || !current.make_id) return '';
  const byMake=vehicleKey==='make';
  const label=byMake?t('Моделі','Модели'):t('Модельний рік','Модельный год');
  const entries=byMake?distinct(cars.filter(c=>c.make_id===current.make_id).map(c=>[c.model_id,c.model])):
    cars.filter(c=>c.model_id===current.model_id).map(c=>[c.id,c.year]);
  const link=(changes,text,active=false)=>`<a href="${vehicleHref(changes)}"${active?' aria-current="page"':''}>${esc(text)}</a>`;
  return `<nav class="vehicle-links" aria-label="${label}">
    ${byMake?'':link({make:current.make_id},'← '+t('Усі моделі','Все модели')+' '+current.make)}
    <b>${label}</b>
    ${byMake?'':link({model:current.model_id},t('Усі роки','Все годы'),vehicleKey==='model')}
    ${entries.map(([id,text])=>link(byMake?{model:id}:{car:id},text,get('car')===id)).join('')}
  </nav>`;
}
function product(p) {
  const image=p.image;
  return `<a class="product" href="${href({part:p.id})}">
    <div class="visual${image?'':' no-photo'}">${image?`<img loading="lazy" src="${esc(image.image_url)}?size=thumb" alt="">`:t('Без фото','Нет фото')}
      ${image?.reference?`<small>${t('Для орієнтиру','Для ориентира')}</small>`:''}</div>
    <div class="key"><b>${esc(p.brand)}</b> ${esc(p.number)}</div>
    ${p.name?`<h2 lang="${p.nameLanguage}">${esc(p.name)}</h2>`:''}
    ${p.specs.length?`<div class="specs">${p.specs.map(s=>esc([s.name,s.value,s.unit].filter(Boolean).join(' · '))).join('<br>')}</div>`:''}
    ${p.candidate?`<strong>${t('Схожий номер · звірте артикул','Похожий номер · сверьте артикул')}</strong>`:''}
    ${p.certainty?`<strong>${p.certainty==='exact'?t('Точно підходить','Точно подходит'):check}</strong>`:''}
    ${offer(p.offer,t)}
    <span>${t('Детальніше','Подробнее')} →</span>
  </a>`;
}
function pagination(page,pages) {
  if(pages<2) return '';
  const link=(n,label,aria)=>`<a href="${href({page:n})}" aria-label="${aria}"${n===page?' aria-current="page"':''}>${label}</a>`;
  const numbers=[...new Set([1,page-1,page,page+1,pages])].filter(n=>n>=1&&n<=pages).sort((a,b)=>a-b);
  return `<nav class="pages" aria-label="${t('Сторінки каталогу','Страницы каталога')}">
    ${page>1?link(page-1,'←',t('Попередня сторінка','Предыдущая страница')):''}
    ${numbers.map((n,i)=>(n-numbers[i-1]>1?'<small aria-hidden="true">…</small>':'')+
      link(n,n,t('Сторінка ','Страница ')+n)).join('')}
    ${page<pages?link(page+1,'→',t('Наступна сторінка','Следующая страница')):''}
  </nav>`;
}
function results(d) {
  const {cars,categories,brands,types,specs,items,page,pages,total}=d;
  if(get('page') && Number(get('page'))!==page) {
    if(page===1) params.delete('page');
    else params.set('page',String(page));
    history.replaceState(null,'',href({}));
  }
  const current=vehicleKey&&cars.find(c=>c[{make:'make_id',model:'model_id',car:'id'}[vehicleKey]]===get(vehicleKey));
  const vehicleLabel=current?[current.make,vehicleKey!=='make'&&current.model,vehicleKey==='car'&&current.year].filter(Boolean).join(' '):'';
  const active=categories.find(c=>c.id===get('cat'));
  const trail=[];
  for(let node=active;node;node=categories.find(c=>c.id===node.parent)) trail.unshift(node);
  const counts=!get('brand')&&!get('type')&&!get('spec');
  const tree=parent=>categories.filter(c=>c.parent===parent).map(c=>`
    <a href="${href({cat:c.id,page:null})}" ${active===c?'aria-current="page"':''}>${esc(c.name)} ${counts?`<small>${c.count}</small>`:''}</a>
    <div>${tree(c.id)}</div>`).join('');
  const filter=(key,label,list)=>list.length||get(key)?`<label>${label}
    <select name="${key}">${options(get(key)&&!list.some(v=>(Array.isArray(v)?v[0]:v)===get(key))?
      [[get(key),t('Недоступне значення','Недоступное значение')],...list]:list,get(key),t('Усі','Все'))}</select></label>`:'';
  const chips=['q','make','model','car','cat','brand','type','spec'].filter(get).map(k=>{
    const label=({[vehicleKey]:vehicleLabel,cat:active?.name,
      spec:specs.find(([id])=>id===get(k))?.[1]})[k]||(['cat','make','model','car','spec'].includes(k)?t('Фільтр','Фильтр'):get(k));
    return `<a href="${href({[k]:null,page:null})}" aria-label="${t('Прибрати','Удалить')} ${esc(label)}">${esc(label)} ×</a>`;
  }).join('');
  main.innerHTML=`
    <form id="vehicle">
      <b>${icon('M3 10l2-6h14l2 6M3 10h18l1 3v5H2v-5l1-3M5 14h2m10 0h2M4 18v2m16-2v2')}${t('Підбір за авто','Подбор по авто')}</b>
      <select aria-label="Марка" required></select><select aria-label="Модель"></select>
      <select aria-label="${t('Модельний рік','Модельный год')}"></select>
      <button>${t('Підібрати','Подобрать')}</button>
    </form>
    ${vehicleLinks(cars,current)}
    <div class="heading"><h1>${current?t('Запчастини для ','Запчасти для ')+esc(vehicleLabel):title}</h1><span>${t('Знайдено','Найдено')} · ${total}</span></div>
    ${trail.length?`<div class="trail"><a href="${href({cat:null,page:null})}">Каталог</a>${trail.map(c=>` › <a href="${href({cat:c.id,page:null})}">${esc(c.name)}</a>`).join('')}</div>`:''}
    ${chips?`<div class="chips">${chips}<a href="${home}">${reset}</a></div>`:''}
    ${current?`<p class="hint">${vehicleKey==='car'?t('Звірте комплектацію та обмеження в картці деталі.','Сверьте комплектацию и ограничения в карточке детали.'):
      t('Деталь може підходити лише для окремих років і комплектацій. Перевірте умови в картці.',
        'Деталь может подходить только для отдельных годов и комплектаций. Проверьте условия в карточке.')}</p>`:''}
    ${uk&&items.some(p=>p.ruBlocks.length)?'<p class="hint">Частина даних каталогу доступна лише російською.</p>':''}
    <div class="layout">
      <details open id="filters"><summary>${t('Категорії та фільтри','Категории и фильтры')}</summary>
        <div class="tree">${tree(null)}</div>
        <form id="facets">${filter('brand',t('Бренд запчастини','Бренд запчасти'),brands)}
          ${filter('type',t('Тип деталі','Тип детали'),types)}
          ${filter('spec','Характеристика',specs)}
          ${brands.length||get('brand')||get('type')||get('spec')?`<button>${t('Застосувати','Применить')}</button>`:''}
        </form>
      </details>
      <div><div class="grid">${items.map(product).join('')}</div>
        ${!items.length?`<section><h2>${t('Нічого не знайдено','Ничего не найдено')}</h2>
          <p>${t('Перевірте артикул або зніміть частину фільтрів.','Проверьте артикул или снимите часть фильтров.')}</p><a href="${home}">${reset}</a></section>`:''}
        ${pagination(page,pages)}
      </div>
    </div>`;
  if(matchMedia('(max-width:760px)').matches) document.querySelector('#filters').open=false;
  document.querySelector('#facets').onsubmit=e=>{
    e.preventDefault();
    location.search=href({...Object.fromEntries(new FormData(e.target)),page:null});
  };
  vehicle(cars,current);
}
try {
  const endpoint=get('part')?'/api/catalog/parts/'+encodeURIComponent(get('part'))+'?lang='+t('uk','ru'):'/api/catalog'+location.search;
  const response=await fetch(endpoint,{credentials:'omit'});
  if(!response.ok) throw response.status;
  const data=await response.json();
  if(data.category_unpublished) {
    categoryUnpublished=true;
    const message=t('Розділ недоступний','Раздел недоступен');
    document.title=message+' · partsMarket';
    main.innerHTML=`<section role="alert"><h1>${message}</h1>
      <p>${t('Цей розділ знято з публікації. Ви можете вибрати інший розділ каталогу або знайти запчастину через пошук.',
        'Этот раздел снят с публикации. Вы можете выбрать другой раздел каталога или найти запчасть через поиск.')}</p>
      <a href="${home}">${t('Відкрити каталог','Открыть каталог')}</a></section>`;
  } else if(data.card) {
    document.title=(data.card.copy?.name||data.card.brand+' '+data.card.number)+' · partsMarket';
    main.innerHTML=detail(data.card,{t,esc,href,params});
  } else results(data);
  for(const img of main.querySelectorAll('img')) img.onerror=()=>{img.alt=t('Зображення недоступне','Изображение недоступно')};
} catch(status) {
  const message=status===400?t('Перевірте параметри посилання','Проверьте параметры ссылки'):
    status===404?t('Картка недоступна','Карточка недоступна'):t('Не вдалося завантажити каталог','Не удалось загрузить каталог');
  main.innerHTML=`<section role="alert"><h1>${message}</h1><a href="${home}">${t('Відкрити каталог','Открыть каталог')}</a></section>`;
}
