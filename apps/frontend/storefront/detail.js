import {offer} from './offer.js';
// The public API has already selected the permitted assets and reviewed fields.
export function detail(card, { t, esc, href }) {
  const { copy, brand, number, paths, media, fitment, relations } = card;
  const key = esc(brand + ' ' + number);
  const join = values => values.filter(Boolean).map(esc).join(' · ');
  const marker = block => card.ruBlocks.includes(block) ? ' <small lang="uk">російською</small>' : '';
  const lang = block => block==='copy' && card.copyLanguage ? ` lang="${card.copyLanguage}"` :
    card.ruBlocks.includes(block) ? ' lang="ru"' : '';
  const category = ({ path, ids }) => path.map((name, i) =>
    `<a href="${href({ part:null, cat:ids[i], page:null })}">${esc(name)}</a>`).join(' › ');

  function gallery() {
    if (!media.length) return `<div class="pd-empty">${t('Фото поки немає','Фото пока нет')}</div>`;
    const selected = Math.max(0, media.findIndex(m => m.main));
    const kinds = {
      photo:'Фото', marking:t('Маркування','Маркировка'), installed:t('На автомобілі','На автомобиле'),
      packaging:t('Паковання','Упаковка'), diagram:t('Схема вузла','Схема узла'),
      crop:t('Фрагмент схеми','Фрагмент схемы'), outline:t('Контур деталі','Контур детали'),
      location:t('Місце встановлення','Место установки')
    };
    return `<div class="pd-gallery" role="group" aria-label="${t('Фото й схеми','Фото и схемы')}">
      ${media.map((m,i) => {
        const label = join([kinds[m.kind],m.caption,m.view,m.callout && t('Позиція ','Позиция ')+m.callout]);
        const reference = m.reference ? t('Для орієнтиру. Вигляд може відрізнятися.','Для ориентира. Вид может отличаться.') : '';
        const src = esc(m.image_url);
        return `<input id="pd-${i}" type="radio" name="pd-frame" ${i===selected?'checked':''}
            aria-label="${i+1}. ${reference} ${label}">
          <label for="pd-${i}"><img src="${src}?size=thumb" alt=""></label>
          <figure><a href="${src}"><img loading="${i===selected?'eager':'lazy'}" src="${src}" alt="${label||key}"></a>
            <figcaption><strong>${reference}</strong> <span${lang('media')}>${label}</span>${marker('media')}</figcaption>
          </figure>`;
      }).join('')}
    </div>`;
  }

  function fields(block,title) {
    if (!card[block].length) return '';
    return `<section><h2>${title}${marker(block)}</h2><dl${lang(block)}>${card[block].map(s =>
      `<div><dt>${esc(s.name)}</dt><dd>${s.state==='absent' ? t('Відсутнє','Отсутствует') :
        esc([s.value,s.unit].filter(Boolean).join(' '))}</dd></div>`).join('')}</dl></section>`;
  }

  function application(r) {
    const d = r.details;
    const compatibility = typeof r.compatibility==='string' && r.compatibility.trim();
    const state = r.verdict==='excluded' ? 'excluded' : !compatibility && r.certainty==='exact' ? 'exact' : 'check';
    const status = {
      excluded:t('Не підходить','Не подходит'), exact:t('Точно підходить','Точно подходит'),
      check:t('Потребує уточнення','Требует уточнения')
    };
    const conditions = compatibility ? esc(compatibility) : join([
      r.market || (state==='exact' ? t('Усі ринки','Все рынки') : t('Ринок не вказано','Рынок не указан')),
      r.generation,r.modification,d.trim,d.body,d.engine,d.transmission,d.drive,d.equipment,
      d.production_from && t('Випуск від ','Выпуск от ')+d.production_from,
      d.production_to && t('Випуск до ','Выпуск до ')+d.production_to
    ]);
    return `<li><strong>${join([r.make+' '+r.model,r.year_from])}</strong>
      <b class="pd-${state}">${status[state]}</b><span${compatibility ? '' : lang('fitment')}>${conditions}</span></li>`;
  }

  function relation(r) {
    const roles = {
      original:r.incoming ? 'Аналог' : t('Оригінал','Оригинал'),
      alternative:t('Можливий аналог','Возможный аналог'), pair:t('Парна деталь','Парная деталь'),
      hardware:t('Кріплення','Крепёж'), required_with:t('Потрібно для монтажу','Нужно для монтажа'),
      optional_with:t('Додатково для монтажу','Дополнительно для монтажа'),
      same_assembly:t('У тому самому вузлі','В том же узле'), service_kit:t('Сервісний комплект','Сервисный комплект'),
      repair_related:t('Для супутнього ремонту','Для сопутствующего ремонта')
    };
    const reverse = {
      alternative:t('Це можливий аналог для','Это возможный аналог для'),
      hardware:t('Це кріплення для','Это крепёж для'),
      required_with:t('Ця деталь потрібна для монтажу','Эта деталь нужна для монтажа'),
      optional_with:t('Ця деталь запропонована для монтажу','Эта деталь предложена для монтажа'),
      service_kit:t('Це сервісний комплект для','Это сервисный комплект для')
    };
    const replacement = ['replaced_by','replaces'].includes(r.kind);
    const newer = (r.kind==='replaced_by') !== r.incoming;
    const role = replacement ? (newer ? t('Новий номер','Новый номер') : t('Попередній номер','Предыдущий номер'))
      : (r.incoming && reverse[r.kind]) || roles[r.kind];
    const other = esc(r.brand+' '+r.number);
    return `<li><span>${role}</span><strong>${r.part_id ? `<a href="${href({part:r.part_id})}">${other}</a>` : other}</strong>
      <span${lang('relations')}>${join([r.name,r.conditions,r.quantity && r.quantity+' шт.'])}</span></li>`;
  }

  return `<article class="pd">
    <div class="pd-nav"><a href="${href({part:null})}">← ${t('До результатів','К результатам')}</a>
      ${paths.map(p => `<span${lang('paths')}>${category(p)}${marker('paths')}</span>`).join('')}</div>
    <div class="pd-top">
      ${gallery()}
      <div>
        ${copy?`<div class="pd-key">${esc(brand)} <span>Артикул ${esc(number)}</span></div>`:''}
        <h1${lang('copy')}>${copy?.name ? esc(copy.name) : key}${marker('copy')}</h1>
        ${card.type ? `<span${lang('type')}>${esc(card.type)}${marker('type')}</span>` : ''}
        ${offer(card.offer,t)}
        ${copy?.summary ? `<p${lang('copy')}>${esc(copy.summary)}</p>` : ''}
        ${fitment.length ? `<a class="pd-jump" href="#fitment">${t('Перевірити сумісність','Проверить совместимость')} ↓</a>` : ''}
      </div>
    </div>
    ${copy?.description && copy.description!==copy.summary ?
      `<section><h2>${t('Опис','Описание')}${marker('copy')}</h2><p${lang('copy')}>${esc(copy.description)}</p></section>` : ''}
    ${fields('identification',t('Ідентифікація','Идентификация'))}
    ${fields('specifications','Характеристики')}
    ${fitment.length ? `<section id="fitment"><h2>${t('Сумісність з авто','Совместимость с авто')}${marker('fitment')}</h2>
      <p>${t('Умови можуть бути неповними. Звірте артикул, модельний рік, ринок і комплектацію автомобіля. Перед замовленням перевірте сумісність за VIN.','Условия могут быть неполными. Сверьте артикул, модельный год, рынок и комплектацию автомобиля. Перед заказом проверьте совместимость по VIN.')}</p>
      <ul>${[...new Set(fitment.map(application))].join('')}</ul></section>` : ''}
    ${relations.length ? `<section><h2>${t('Пов’язані деталі','Связанные детали')}${marker('relations')}</h2>
      <ul>${relations.map(relation).join('')}</ul></section>` : ''}
  </article>`;
}
