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
  location.search=href({q:e.target.elements[0].value.trim(),page:null,part:null});
};

function options(list,selected,label) {
  return `<option value="">${label}</option>`+list.map(v=>{
    const [key,name]=Array.isArray(v)?v:[v,v];
    return `<option value="${esc(key)}" ${selected===key?'selected':''}>${esc(name)}</option>`;
  }).join('');
}
function vehicle(cars) {
  const current=cars.find(c=>c.id===get('car'));
  const [make,model,year]=document.querySelectorAll('#vehicle select');
  const unique=items=>[...new Set(items)];
  make.innerHTML=options(unique(cars.map(c=>c.make)),current?.make,'Марка');
  function years(selected) {
    year.disabled=!model.value;
    year.innerHTML=options(cars.filter(c=>c.make===make.value && c.model===model.value)
      .map(c=>[c.id,c.year]),selected,t('Модельний рік','Модельный год'));
  }
  function models(selected) {
    model.disabled=!make.value;
    model.innerHTML=options(unique(cars.filter(c=>c.make===make.value).map(c=>c.model)),selected,'Модель');
    years(current?.id);
  }
  models(current?.model);
  make.onchange=()=>models();
  model.onchange=()=>years();
  document.querySelector('#vehicle').onsubmit=e=>{
    e.preventDefault();
    if(year.value) location.search=href({car:year.value,page:null});
  };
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
  const current=cars.find(c=>c.id===get('car'));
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
  const chips=['q','car','cat','brand','type','spec'].filter(get).map(k=>{
    const label=({car:current&&[current.make,current.model,current.year].join(' '),cat:active?.name,
      spec:specs.find(([id])=>id===get(k))?.[1]})[k]||(['cat','car','spec'].includes(k)?t('Фільтр','Фильтр'):get(k));
    return `<a href="${href({[k]:null,page:null})}" aria-label="${t('Прибрати','Удалить')} ${esc(label)}">${esc(label)} ×</a>`;
  }).join('');
  main.innerHTML=`
    <form id="vehicle">
      <b>${icon('M3 10l2-6h14l2 6M3 10h18l1 3v5H2v-5l1-3M5 14h2m10 0h2M4 18v2m16-2v2')}${t('Підбір за авто','Подбор по авто')}</b>
      <select aria-label="Марка" required></select><select aria-label="Модель" required></select>
      <select aria-label="${t('Модельний рік','Модельный год')}" required></select>
      <button>${t('Підібрати','Подобрать')}</button>
    </form>
    <div class="heading"><h1>${title}</h1><span>${t('Знайдено','Найдено')} · ${total}</span></div>
    ${trail.length?`<div class="trail"><a href="${href({cat:null,page:null})}">Каталог</a>${trail.map(c=>` › <a href="${href({cat:c.id,page:null})}">${esc(c.name)}</a>`).join('')}</div>`:''}
    ${chips?`<div class="chips">${chips}<a href="${home}">${reset}</a></div>`:''}
    ${current?`<p>${t('Звірте комплектацію та обмеження в картці деталі.','Сверьте комплектацию и ограничения в карточке детали.')}</p>`:''}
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
  vehicle(cars);
}
try {
  const endpoint=get('part')?'/api/catalog/parts/'+encodeURIComponent(get('part'))+'?lang='+t('uk','ru'):'/api/catalog'+location.search;
  const response=await fetch(endpoint,{credentials:'omit'});
  if(!response.ok) throw response.status;
  const data=await response.json();
  if(data.card) {
    document.title=(data.card.copy?.name||data.card.brand+' '+data.card.number)+' · partsMarket';
    main.innerHTML=detail(data.card,{t,esc,href,params});
  } else results(data);
  for(const img of main.querySelectorAll('img')) img.onerror=()=>{img.alt=t('Зображення недоступне','Изображение недоступно')};
} catch(status) {
  const message=status===400?t('Перевірте параметри посилання','Проверьте параметры ссылки'):
    status===404?t('Картка недоступна','Карточка недоступна'):t('Не вдалося завантажити каталог','Не удалось загрузить каталог');
  main.innerHTML=`<section role="alert"><h1>${message}</h1><a href="${home}">${t('Відкрити каталог','Открыть каталог')}</a></section>`;
}
