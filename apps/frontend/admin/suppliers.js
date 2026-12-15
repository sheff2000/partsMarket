'use strict';

const supplierFields = [
  ['brand', 'Бренд', true], ['article', 'Артикул / код', true], ['article_with_separators', 'Код с разделителями', false], ['name', 'Название', true],
  ['purchase_price', 'Цена поставщика до скидок и доставки', true], ['rrp', 'Рекомендованная розничная цена'],
  ['stock', 'Остаток'], ['currency', 'Валюта'], ['category', 'Категория поставщика'], ['packaging', 'Упаковка'],
];
const supplierCapabilities = [
  ['price_download', 'Загрузка прайса'], ['price_check', 'Проверка цены'], ['stock_check', 'Проверка наличия'],
  ['order_create', 'Оформление заказа'], ['order_status', 'Статусы заказа'],
];
const supplierRunLabels = { uploaded: 'Файл загружен', invalid: 'Есть ошибки', ready: 'Проверен, можно сохранить', published: 'Сохранён в прайс', superseded: 'Нужна повторная проверка' };
const supplierAuthMethods = [['unknown', 'Неизвестно'], ['none', 'Без авторизации'], ['api_key', 'API-ключ'], ['basic', 'Basic'], ['oauth2', 'OAuth 2'], ['other', 'Другой']];
function supplierLocation() {
  const [path, query] = location.hash.slice(1).split('?');
  const parts = (path || 'suppliers').split('/');
  const params = new URLSearchParams(query || '');
  return { supplierId: parts[1] || '', kind: parts[2] || '', id: parts[3] || '', rows: parts[4] === 'rows', runId: params.get('run') || '' };
}
const supplierPath = (id) => `#suppliers/${encodeURIComponent(id)}`;
const supplierSourcePath = (sid, id) => `${supplierPath(sid)}/source/${encodeURIComponent(id)}`;
const supplierWarehousePath = (sid, id) => `${supplierPath(sid)}/warehouse/${encodeURIComponent(id)}`;
function supplierLink(label, href, className = '') { return el('a', { href, class: className }, label); }
async function supplierNavigate(hash, message = '') {
  history.pushState(null, '', hash);
  await renderPage(message);
}
function supplierSelect(label, name, choices, value = '', props = {}) {
  const input = el('select', { id: `supplier-${name}`, name, ...props }, choices.map(([key, text]) => el('option', { value: key, selected: String(value ?? '') === String(key) }, text)));
  return el('div', { class: 'field' }, el('label', { htmlFor: input.id }, label), input);
}
function supplierButton(label, action, props = {}) {
  return el('button', { type: 'button', ...props, onClick: async () => { try { await action(); } catch (error) { notice(errorText(error), 'error'); } } }, label);
}
function supplierDetails(raw, label = 'Исходные поля') {
  return el('details', {}, el('summary', {}, label), el('pre', { class: 'supplier-raw' }, JSON.stringify(raw ?? {}, null, 2)));
}
function supplierPager(data, load) {
  const page = Number(data.page || 1), size = Number(data.page_size || 50), total = Number(data.total || 0);
  return el('div', { class: 'toolbar supplier-pager' }, el('span', { class: 'muted' }, `Всего: ${total}. Страница ${page} из ${Math.max(1, Math.ceil(total / size))}.`),
    el('div', { class: 'actions' }, supplierButton('Назад', () => load(page - 1), { disabled: page <= 1 }), supplierButton('Далее', () => load(page + 1), { disabled: page * size >= total })));
}
function supplierShipping(warehouse) {
  if (!warehouse) return 'Склад не задан; условия доставки не указаны.';
  const low = warehouse.delivery_days_min, high = warehouse.delivery_days_max;
  const days = low == null && high == null ? 'Срок не указан' : low === high ? `${low} дней` : `${low ?? '?'}–${high ?? '?'} дней`;
  const cost = warehouse.delivery_cost == null ? 'Стоимость не указана' : `${warehouse.delivery_cost} ${warehouse.delivery_currency || ''}`;
  return `${warehouse.location || 'Местоположение не указано'} · ${days} · ${cost}${warehouse.delivery_notes ? ` · ${warehouse.delivery_notes}` : ''}`;
}
function supplierStatus(status) { return badge(status === 'active' ? 'Активен' : 'Отключён', status === 'active', status !== 'active'); }
function supplierStock(value, source) { return value == null ? 'Неизвестен' : source.stock_semantics === 'upper_bound' ? `≤ ${value} (оценка)` : String(value); }
function supplierRunStatus(status) { return badge(supplierRunLabels[status] || status, status === 'published', status === 'invalid' || status === 'superseded'); }
function supplierSourcePayload(source) {
  return { name: source.name, status: source.status, warehouse_id: source.warehouse_id || null, stock_semantics: source.stock_semantics || 'reported', stock_note: source.stock_note || '' };
}
function supplierWarehousePayload(warehouse) {
  return { name: warehouse.name, external_code: warehouse.external_code || '', status: warehouse.status,
    location: warehouse.location || '', delivery_days_min: warehouse.delivery_days_min ?? null, delivery_days_max: warehouse.delivery_days_max ?? null,
    delivery_cost: warehouse.delivery_cost ?? null, delivery_currency: warehouse.delivery_currency || '', delivery_notes: warehouse.delivery_notes || '' };
}
function supplierSourceAvailability(source, supplier, warehouses) {
  const warehouse = warehouses.find(w => w.id === source.warehouse_id);
  const blockedBy = source.blocked_by || (supplier.status !== 'active' ? 'supplier' : warehouse && warehouse.status !== 'active' ? 'warehouse' : source.status !== 'active' ? 'source' : null);
  const active = source.effective_status ? source.effective_status === 'active' : !blockedBy;
  return { active, reason: active ? '' : ({ supplier: 'Поставщик отключён. Включите его в карточке поставщика.', warehouse: 'Склад отключён. Включите его в карточке склада.', source: 'Прайс отключён. Включите его для загрузки и сохранения позиций.' }[blockedBy] || 'Работа с прайсом приостановлена.') };
}
function supplierBreadcrumbs(supplier, warehouse = null, source = null, rows = false) {
  return el('div', { class: 'supplier-breadcrumbs', 'aria-label': 'Путь в разделе поставщиков' },
    supplierLink('Поставщики', '#suppliers'), el('span', {}, '/'), supplierLink(supplier.name, supplierPath(supplier.id)),
    warehouse ? [el('span', {}, '/'), supplierLink(warehouse.name, supplierWarehousePath(supplier.id, warehouse.id))] : null,
    source ? [el('span', {}, '/'), supplierLink(source.name, supplierSourcePath(supplier.id, source.id))] : null,
    rows ? [el('span', {}, '/'), el('span', {}, 'Позиции')] : null);
}
function supplierSidebar(suppliers, route) {
  const host = document.getElementById('supplier-sidebar');
  const current = supplierLocation();
  if (!host || current.supplierId !== route.supplierId || current.kind !== route.kind || current.id !== route.id) return;
  host.replaceChildren(
    el('div', { class: 'supplier-nav-heading' }, 'Поставщики'),
    ...suppliers.map(supplier => {
      const active = supplier.id === route.supplierId;
      return el('a', { href: supplierPath(supplier.id), class: active ? 'active' : '',
        ...(active ? { 'aria-current': 'true' } : {}) }, supplier.name);
    }),
  );
}
function supplierEditor(host, supplier = null) {
  const form = el('form', { onSubmit: event => { event.preventDefault(); submit(form, async () => {
    const result = await api(supplier ? `/api/suppliers/${supplier.id}` : '/api/suppliers', { method: supplier ? 'PUT' : 'POST', body: formValues(form) });
    await supplierNavigate(supplierPath(supplier?.id || result.id), 'Поставщик сохранён.');
  }); } }, el('div', { class: 'fields' }, inputField('Название поставщика', 'name', supplier?.name, { required: true, maxLength: 200 }),
    supplierSelect('Состояние', 'status', [['active', 'Активен'], ['disabled', 'Отключён']], supplier?.status || 'active'),
    inputField('Контакты', 'contacts', supplier?.contacts, { tag: 'textarea', maxLength: 4000 }), inputField('Сайт', 'website', supplier?.website, { type: 'url', maxLength: 2000 })),
    inputField('Заметки', 'notes', supplier?.notes, { tag: 'textarea', maxLength: 4000 }),
    el('div', { class: 'actions' }, el('button', { type: 'submit', class: 'primary' }, 'Сохранить поставщика'), supplierButton('Отмена', () => host.replaceChildren())));
  host.replaceChildren(section(supplier ? 'Изменить поставщика' : 'Новый поставщик', form)); host.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function supplierIntegrationEditor(host, supplierId, integration = null) {
  const form = el('form', { onSubmit: event => { event.preventDefault(); submit(form, async () => {
    const values = formValues(form), capabilities = {};
    for (const [key] of supplierCapabilities) capabilities[key] = values[`cap_${key}`];
    await api(`/api/suppliers/${supplierId}/integration`, { method: 'PUT', body: { api_url: values.api_url, documentation_url: values.documentation_url,
      auth_method: values.auth_method, capabilities, notes: values.integration_notes } });
    await renderPage('Сведения об API сохранены.');
  }); } }, el('p', { class: 'help' }, 'Сохраняются адреса и известные возможности API. Ключи и пароли здесь не нужны.'),
  el('div', { class: 'fields' }, inputField('Адрес API', 'api_url', integration?.api_url, { type: 'url', required: true, maxLength: 2000 }),
    inputField('Документация', 'documentation_url', integration?.documentation_url, { type: 'url', maxLength: 2000 }),
    supplierSelect('Авторизация', 'auth_method', supplierAuthMethods, integration?.auth_method || 'unknown'),
    supplierCapabilities.map(([key, label]) => supplierSelect(label, `cap_${key}`, [['unknown', 'Неизвестно'], ['supported', 'Поддерживается'], ['unsupported', 'Не поддерживается']], integration?.capabilities?.[key] || 'unknown'))),
  inputField('Заметки об API', 'integration_notes', integration?.notes, { tag: 'textarea', maxLength: 4000 }),
  el('div', { class: 'actions' }, el('button', { type: 'submit', class: 'primary' }, 'Сохранить API'), supplierButton('Отмена', () => host.replaceChildren())));
  host.replaceChildren(section(integration ? 'Изменить сведения об API' : 'Добавить API', form)); host.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function supplierWarehouseEditor(host, supplierId, warehouse = null) {
  const form = el('form', { onSubmit: event => { event.preventDefault(); submit(form, async () => {
    const values = formValues(form), body = { ...values, delivery_days_min: values.delivery_days_min === '' ? null : Number(values.delivery_days_min),
      delivery_days_max: values.delivery_days_max === '' ? null : Number(values.delivery_days_max), delivery_cost: values.delivery_cost || null, delivery_currency: values.delivery_currency.toUpperCase() };
    const result = await api(`/api/suppliers/${supplierId}/warehouses${warehouse ? `/${warehouse.id}` : ''}`, { method: warehouse ? 'PUT' : 'POST', body });
    await supplierNavigate(supplierWarehousePath(supplierId, warehouse?.id || result.id), 'Склад сохранён.');
  }); } }, el('div', { class: 'fields' }, inputField('Название склада', 'name', warehouse?.name, { required: true, maxLength: 200 }),
    inputField('Код склада у поставщика (необязательно)', 'external_code', warehouse?.external_code, { maxLength: 100 }),
    supplierSelect('Состояние', 'status', [['active', 'Активен'], ['disabled', 'Отключён']], warehouse?.status || 'active'),
    inputField('Местоположение', 'location', warehouse?.location, { maxLength: 500 }),
    inputField('Минимальный срок доставки, дней', 'delivery_days_min', warehouse?.delivery_days_min, { type: 'number', min: 0, max: 3650 }),
    inputField('Максимальный срок доставки, дней', 'delivery_days_max', warehouse?.delivery_days_max, { type: 'number', min: 0, max: 3650 }),
    inputField('Стоимость доставки, если фиксирована', 'delivery_cost', warehouse?.delivery_cost, { inputMode: 'decimal', pattern: '[0-9]+([.][0-9]{1,4})?' }),
    supplierSelect('Валюта доставки', 'delivery_currency', [['', 'Не указана'], ['UAH', 'UAH'], ['USD', 'USD'], ['EUR', 'EUR']], warehouse?.delivery_currency || '')),
    inputField('Условия доставки', 'delivery_notes', warehouse?.delivery_notes, { tag: 'textarea', maxLength: 2000 }),
    el('div', { class: 'actions' }, el('button', { type: 'submit', class: 'primary' }, 'Сохранить склад'), supplierButton('Отмена', () => host.replaceChildren())));
  host.replaceChildren(section(warehouse ? 'Изменить склад' : 'Новый склад', form)); host.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function supplierSourceEditor(host, supplierId, warehouses, source = null, warehouseId = '') {
  const form = el('form', { onSubmit: event => { event.preventDefault(); submit(form, async () => {
    const values = formValues(form);
    const result = await api(source ? `/api/supplier-sources/${source.id}` : `/api/suppliers/${supplierId}/sources`, { method: source ? 'PUT' : 'POST', body: { ...values, warehouse_id: values.warehouse_id || null } });
    await supplierNavigate(supplierSourcePath(supplierId, source?.id || result.id), 'Прайс сохранён.');
  }); } }, el('div', { class: 'fields' }, inputField('Название прайса', 'name', source?.name, { required: true, maxLength: 200 }),
    supplierSelect('Состояние', 'status', [['active', 'Активен'], ['disabled', 'Отключён']], source?.status || 'active'),
    supplierSelect('Склад (необязательно)', 'warehouse_id', [['', 'Без привязки к складу'], ...warehouses.map(w => [w.id, `${w.name}${w.status === 'disabled' ? ' · отключён' : ''}`])], source?.warehouse_id || warehouseId),
    supplierSelect('Остаток в прайсе', 'stock_semantics', [['reported', 'Количество, заявленное поставщиком'], ['upper_bound', 'Не более указанного количества']], source?.stock_semantics || 'reported')),
    inputField('Пояснение к остатку', 'stock_note', source?.stock_note, { tag: 'textarea', maxLength: 2000 }),
    el('p', { class: 'help' }, 'Повторные загрузки обновляют этот прайс. Позиции, которых нет в новом файле, сохраняются.'),
    el('div', { class: 'actions' }, el('button', { type: 'submit', class: 'primary' }, 'Сохранить прайс'), supplierButton('Отмена', () => host.replaceChildren())));
  host.replaceChildren(section(source ? 'Изменить прайс' : 'Новый прайс', form)); host.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function supplierSourcesTable(supplier, sources, warehouses) {
  return table(['Прайс', 'Склад', 'Состояние', 'Последняя попытка', 'Последнее сохранение', ''], sources.map(s => [
    supplierLink(s.name, supplierSourcePath(supplier.id, s.id)), warehouses.find(w => w.id === s.warehouse_id)?.name || 'Не задан',
    supplierStatus(s.effective_status || s.status), date(s.last_attempt_at), date(s.last_success_at),
    supplierLink('Позиции', `${supplierSourcePath(supplier.id, s.id)}/rows`),
  ]));
}
async function suppliersPage() {
  const route = supplierLocation();
  if (!route.supplierId) {
    const data = await api('/api/suppliers'), editor = el('div');
    return el('div', {}, editor, section('Все поставщики', table(['Поставщик', 'Контакты', 'Состояние', 'Добавлен', ''], (data.suppliers || []).map(s => [
      supplierLink(s.name, supplierPath(s.id)), s.contacts || '—', supplierStatus(s.status), date(s.created_at), supplierLink('Открыть', supplierPath(s.id)),
    ])), has('suppliers.manage') ? supplierButton('Добавить поставщика', () => supplierEditor(editor), { class: 'primary' }) : null));
  }
  const [detail, directory] = await Promise.all([
    api(`/api/suppliers/${route.supplierId}`),
    api('/api/suppliers'),
  ]);
  supplierSidebar(directory.suppliers || [], route);
  if (!route.kind) return supplierCardPage(detail);
  if (route.kind === 'warehouse' && route.id && !route.rows) return supplierWarehousePage(detail, route.id);
  if (route.kind === 'source' && route.id) {
    const sourceDetail = await api(`/api/supplier-sources/${route.id}`);
    if (sourceDetail.source.supplier_id !== detail.supplier.id) throw new Error('Прайс другого поставщика недоступен.');
    return route.rows ? supplierRowsPage(detail, sourceDetail.source) : supplierSourcePage(detail, sourceDetail, route.runId);
  }
  throw new Error('Страница поставщика не найдена.');
}
async function supplierCardPage(detail) {
  const supplier = detail.supplier, warehouses = detail.warehouses || [], sources = detail.sources || [], editor = el('div');
  const integration = Object.prototype.hasOwnProperty.call(detail, 'integration') ? detail.integration : (await api(`/api/suppliers/${supplier.id}/integration`)).integration;
  const area = el('div', {}, supplierBreadcrumbs(supplier), heading(supplier.name, 'Контакты и настройки поставщика.'), editor);
  area.append(section('Карточка поставщика', el('div', {}, el('div', { class: 'supplier-meta' }, supplierStatus(supplier.status), el('span', {}, `Добавлен: ${date(supplier.created_at)}`)),
    el('p', {}, supplier.contacts || 'Контакты не указаны.'), el('p', {}, supplier.website || 'Сайт не указан.'), el('p', {}, supplier.notes || 'Заметок пока нет.')),
    has('suppliers.manage') ? supplierButton('Изменить поставщика', () => supplierEditor(editor, supplier)) : null));
  const apiBody = integration ? el('div', {}, el('p', {}, integration.api_url), el('p', { class: 'muted' }, integration.documentation_url || 'Документация не указана.'),
    el('p', {}, `Авторизация: ${supplierAuthMethods.find(([key]) => key === integration.auth_method)?.[1] || 'Неизвестно'}`),
    table(['Возможность', 'Поддержка'], supplierCapabilities.map(([key, label]) => [label, { supported: 'Поддерживается', unsupported: 'Не поддерживается' }[integration.capabilities?.[key]] || 'Неизвестно'])),
    integration.notes ? el('p', {}, integration.notes) : null) : el('p', { class: 'muted' }, 'API не добавлен. Прайсы можно загружать файлами.');
  area.append(section('API поставщика', apiBody, has('suppliers.manage') ? el('div', { class: 'actions' },
    supplierButton(integration ? 'Изменить API' : 'Добавить API', () => supplierIntegrationEditor(editor, supplier.id, integration)),
    integration ? supplierButton('Удалить API', async () => { if (!confirm('Удалить сведения об API? Поставщик, склады, прайсы и их позиции сохранятся.')) return;
      await api(`/api/suppliers/${supplier.id}/integration`, { method: 'DELETE', body: {} }); await renderPage('Сведения об API удалены.');
    }, { class: 'danger' }) : null) : null));
  area.append(section('Склады', table(['Склад', 'Код склада', 'Доставка', 'Состояние'], warehouses.map(w => [
    supplierLink(w.name, supplierWarehousePath(supplier.id, w.id)), w.code, supplierShipping(w), supplierStatus(w.status),
  ])), has('suppliers.manage') ? supplierButton('Добавить склад', () => supplierWarehouseEditor(editor, supplier.id)) : null));
  area.append(section('Прайсы', supplierSourcesTable(supplier, sources, warehouses), has('suppliers.manage') ? supplierButton('Добавить прайс', () => supplierSourceEditor(editor, supplier.id, warehouses), { class: 'primary' }) : null));
  return area;
}
function supplierWarehousePage(detail, id) {
  const supplier = detail.supplier, warehouses = detail.warehouses || [], warehouse = warehouses.find(w => w.id === id), editor = el('div');
  if (!warehouse) throw new Error('Склад не найден.');
  const area = el('div', {}, supplierBreadcrumbs(supplier, warehouse), heading(warehouse.name, 'Условия доставки и прайсы этого склада.'), editor);
  area.append(section('Карточка склада', el('div', {}, el('div', { class: 'supplier-meta' }, supplierStatus(warehouse.status), el('span', {}, `Номер: ${warehouse.code}`), el('span', {}, `Добавлен: ${date(warehouse.created_at)}`)),
    el('p', {}, `Код у поставщика: ${warehouse.external_code || 'не указан'}`), el('p', {}, supplierShipping(warehouse))),
    has('suppliers.manage') ? el('div', { class: 'actions' }, supplierButton('Изменить склад', () => supplierWarehouseEditor(editor, supplier.id, warehouse)),
      supplierButton(warehouse.status === 'active' ? 'Отключить склад' : 'Включить склад', async () => {
        await api(`/api/suppliers/${supplier.id}/warehouses/${warehouse.id}`, { method: 'PUT', body: { ...supplierWarehousePayload(warehouse), status: warehouse.status === 'active' ? 'disabled' : 'active' } });
        await renderPage(warehouse.status === 'active' ? 'Склад отключён. Прайсы и позиции сохранены.' : 'Склад включён.');
      })) : null));
  area.append(section('Прайсы склада', supplierSourcesTable(supplier, (detail.sources || []).filter(s => s.warehouse_id === warehouse.id), warehouses),
    has('suppliers.manage') ? supplierButton('Добавить прайс склада', () => supplierSourceEditor(editor, supplier.id, warehouses, null, warehouse.id), { class: 'primary' }) : null));
  return area;
}
async function supplierSourcePage(detail, sourceDetail, selectedRunId = '') {
  const supplier = detail.supplier, source = sourceDetail.source, warehouses = detail.warehouses || [], profiles = sourceDetail.profiles || [], editor = el('div');
  const warehouse = warehouses.find(w => w.id === source.warehouse_id), availability = supplierSourceAvailability(source, supplier, warehouses);
  const area = el('div', {}, supplierBreadcrumbs(supplier, warehouse, source), heading(source.name, 'Файлы, сопоставление колонок и сохранение позиций этого прайса.'), editor);
  area.append(section('Карточка прайса', el('div', {}, el('div', { class: 'supplier-meta' }, supplierStatus(source.status), el('span', {}, `Добавлен: ${date(source.created_at)}`),
    el('span', {}, `Последняя попытка: ${date(source.last_attempt_at)}`), el('span', {}, `Сохранён: ${date(source.last_success_at)}`)),
    warehouse ? supplierLink(warehouse.name, supplierWarehousePath(supplier.id, warehouse.id)) : el('p', {}, 'Без привязки к складу.'),
    el('p', { class: 'muted' }, supplierShipping(warehouse)), !availability.active ? el('p', { class: 'notice' }, availability.reason) : null,
    el('p', {}, 'Остаток — оценка поставщика, без гарантии наличия.'), source.stock_semantics === 'upper_bound' ? el('p', {}, 'Число означает «не более указанного»; фактическое количество может быть меньше.') : null,
    source.stock_note ? el('p', {}, source.stock_note) : null,
    el('p', { class: 'help' }, 'Цена поставщика предварительная: до индивидуальных скидок и стоимости доставки. Дата файла и дата данных поставщика учитываются отдельно.')),
    has('suppliers.manage') ? el('div', { class: 'actions' }, supplierButton('Изменить прайс', () => supplierSourceEditor(editor, supplier.id, warehouses, source)),
      supplierButton(source.status === 'active' ? 'Отключить прайс' : 'Включить прайс', async () => {
        await api(`/api/supplier-sources/${source.id}`, { method: 'PUT', body: { ...supplierSourcePayload(source), status: source.status === 'active' ? 'disabled' : 'active' } });
        await renderPage(source.status === 'active' ? 'Прайс отключён. Его позиции сохранены.' : 'Прайс включён.');
      }), supplierButton('Удалить прайс', async () => {
        if (!confirm(`Удалить прайс «${source.name}» без возможности восстановления? Будут удалены его файлы, профили форматов, история загрузок и все позиции. Другие прайсы сохранятся.`)) return;
        await api(`/api/supplier-sources/${source.id}`, { method: 'DELETE', body: {} }); await supplierNavigate(supplierPath(supplier.id), 'Прайс удалён.');
      }, { class: 'danger' })) : null));
  area.append(el('div', { class: 'supplier-page-actions' }, supplierLink('Открыть позиции прайса', `${supplierSourcePath(supplier.id, source.id)}/rows`, 'supplier-action-link')));
  const history = await api(`/api/supplier-sources/${source.id}/imports?page=1`), imports = history.imports || [];
  const lastUsable = imports.find(r => Array.isArray(r.sheets) && r.sheets.length) || imports[0];
  if (has('suppliers.import')) area.append(supplierUploadPanel(source, supplier.id, profiles, availability));
  if (profiles.length) area.append(section('Сохранённые форматы', el('div', {}, profiles.map(profile => {
    const p = profile.config || profile;
    return el('details', { class: 'supplier-profile' }, el('summary', {}, profile.name || p.profile_name || 'Формат'),
      el('p', { class: 'help' }, `Лист: ${p.sheet || '—'} · Заголовки: строка ${p.header_row || 1} · Валюта: ${p.default_currency || 'из колонки'}`),
      table(['Поле', 'Колонка файла'], supplierFields.map(([key, label]) => [label, p.mapping?.[key] == null ? 'Не передано' : Number(p.mapping[key]) + 1])));
  }))));
  if (lastUsable) area.append(section('Файл и сопоставление', el('div', {}, el('p', {}, 'Сопоставление сохранено с файлом. Его можно открыть для просмотра или повторной проверки.'),
    supplierLink('Открыть последний файл и сопоставление', `${supplierSourcePath(supplier.id, source.id)}?run=${encodeURIComponent(lastUsable.id)}`, 'supplier-action-link'))));
  const activeRunId = selectedRunId || lastUsable?.id;
  if (activeRunId) {
    const runData = await api(`/api/supplier-imports/${activeRunId}`);
    if ((runData.run || runData).source_id !== source.id) throw new Error('Файл другого прайса недоступен.');
    area.append(supplierImportPanel(source, supplier.id, profiles, runData, availability));
  }
  const historyHost = el('div'); let requestNumber = 0;
  async function loadHistory(page = 1, initialData = null) {
    const request = ++requestNumber, data = initialData || await api(`/api/supplier-sources/${source.id}/imports?page=${page}`);
    if (request !== requestNumber) return;
    historyHost.replaceChildren(section('История файлов', el('div', {}, table(['Файл / получен', 'Состояние', 'Новые / обновлённые / отклонённые', 'Дата данных поставщика', 'Сохранён', ''], (data.imports || []).map(r => [
      el('div', {}, r.filename, el('div', { class: 'muted' }, date(r.created_at))), supplierRunStatus(r.status), `${r.new_rows ?? '—'} / ${r.updated_rows ?? '—'} / ${r.rejected_rows ?? '—'}`,
      date(r.supplier_data_at), date(r.published_at), supplierLink('Файл и колонки', `${supplierSourcePath(supplier.id, source.id)}?run=${encodeURIComponent(r.id)}`),
    ])), supplierPager(data, loadHistory))));
  }
  await loadHistory(1, history); area.append(historyHost); return area;
}
function supplierUploadPanel(source, supplierId, profiles, availability) {
  const fileInput = el('input', { id: 'supplier-upload', type: 'file', accept: '.xls,.xlsx,.csv', required: true }), progress = el('p', { class: 'help', role: 'status' });
  const form = el('form', { onSubmit: event => { event.preventDefault(); submit(form, async () => {
    const file = fileInput.files?.[0];
    if (!file) throw new Error('Выберите файл прайса.');
    if (!/\.(csv|xls|xlsx)$/i.test(file.name)) throw new Error('Поддерживаются CSV, XLS и XLSX.');
    if (file.size > 20 * 1024 * 1024) throw new Error('Размер файла превышает 20 МиБ.');
    const values = formValues(form), query = new URLSearchParams({ filename: file.name, encoding: values.upload_encoding, delimiter: values.upload_delimiter });
    progress.textContent = 'Загрузка и чтение файла…';
    try {
      const response = await fetch(`/api/supplier-sources/${source.id}/imports/upload?${query}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-CSRF-Token': csrfToken, Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store', body: file });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { if (response.status === 401) { identity = null; renderLogin('Сессия завершена. Войдите снова.'); } throw new Error(data.error || 'Не удалось загрузить файл.'); }
      await supplierNavigate(`${supplierSourcePath(supplierId, source.id)}?run=${encodeURIComponent(data.id)}`, 'Файл сохранён. Проверьте колонки и строки.');
    } finally { progress.textContent = ''; }
  }); } }, el('div', { class: 'field' }, el('label', { htmlFor: 'supplier-upload' }, 'Исходный файл'), fileInput),
    el('div', { class: 'fields' }, supplierSelect('Кодировка CSV', 'upload_encoding', [['utf8', 'UTF-8'], ['windows-1251', 'Windows-1251']], profiles[0]?.config?.encoding || 'utf8'),
      supplierSelect('Разделитель CSV', 'upload_delimiter', [['', 'Автоматически'], [',', 'Запятая'], [';', 'Точка с запятой'], ['\t', 'Табуляция']], profiles[0]?.config?.delimiter || '')),
    el('p', { class: 'help' }, 'CSV, XLS, XLSX · до 20 МиБ. Для CSV задайте кодировку и разделитель до загрузки. Новые строки сохраняются только после проверки.'),
    el('button', { type: 'submit', class: 'primary', disabled: !availability.active }, 'Загрузить файл'), progress);
  return section('Загрузить новый файл', form);
}
function supplierImportPanel(source, supplierId, profiles, data, availability) {
  const run = data.run || data, runId = run.id, config = run.config || run.profile || {}, canImport = has('suppliers.import') && availability.active;
  const area = el('div', { class: 'supplier-run' }, section(`Файл: ${run.filename || shortId(runId)}`, el('div', {},
    el('div', { class: 'supplier-meta' }, supplierRunStatus(run.status), el('span', {}, `Получен: ${date(run.created_at)}`), el('span', {}, `Данные поставщика: ${date(run.supplier_data_at)}`)),
    el('p', {}, `Строк: ${run.total_rows ?? '—'}; новых: ${run.new_rows ?? '—'}; обновляемых: ${run.updated_rows ?? '—'}; отклонённых: ${run.rejected_rows ?? '—'}.`),
    run.error ? el('p', { class: 'notice error' }, run.error) : null,
    el('a', { href: `/api/supplier-imports/${runId}/file`, download: '' }, 'Скачать исходник'))));
  const editableStatus = ['uploaded', 'invalid', 'ready'].includes(run.status), sheets = run.sheets || [];
  if (canImport && editableStatus && sheets.length) area.append(supplierMappingForm(source, supplierId, profiles, run));
  else {
    if (config.mapping) area.append(section('Сохранённое сопоставление', el('div', {}, el('div', { class: 'supplier-meta' }, el('span', {}, `Профиль: ${config.profile_name || '—'}`),
      el('span', {}, `Лист: ${config.sheet || '—'}`), el('span', {}, `Заголовки: строка ${config.header_row || 1}`), el('span', {}, `Валюта: ${config.default_currency || 'из колонки'}`)),
      table(['Поле', 'Колонка файла'], supplierFields.map(([key, label]) => [label, config.mapping[key] == null ? 'Не передано' : Number(config.mapping[key]) + 1])))));
    if (has('suppliers.import') && (!editableStatus || run.status === 'superseded')) area.append(section('Проверить сопоставление', el('div', {},
      el('p', {}, 'Повторная проверка создаст новую версию обработки этого исходника. Уже сохранённые позиции останутся доступны.'),
      supplierButton('Проверить или изменить сопоставление', async () => {
        const result = await api(`/api/supplier-imports/${runId}/recheck`, { method: 'POST', body: {} }); const next = result.run || result;
        await supplierNavigate(`${supplierSourcePath(supplierId, source.id)}?run=${encodeURIComponent(next.id)}`, 'Открыта новая проверка исходного файла.');
      }, { disabled: !availability.active }))));
  }
  if ((data.errors || []).length) area.append(section(`Отклонённые строки (${run.rejected_rows})`, el('div', {},
    data.errors.length < run.rejected_rows ? el('p', { class: 'muted' }, `Показаны первые ${data.errors.length}.`) : null,
    table(['Строка', 'Причина', 'Исходные значения'], data.errors.map(row => [row.row_number, row.error, supplierDetails(row.raw_fields)])))));
  if ((data.preview || []).length) area.append(section('Предварительный просмотр строк', table(['Строка', 'Бренд', 'Артикул', 'Код с разделителями', 'Название', 'Цена поставщика / РРЦ', 'Остаток', 'Исходные значения'], data.preview.map(row => {
    const d = row.data || {};
    return [row.row_number, d.brand || '—', el('span', { class: 'supplier-article' }, d.article || '—'),
      el('span', { class: 'supplier-article' }, d.article_with_separators || '—'), d.name || '—', `${d.purchase_price ?? '—'} / ${d.rrp ?? '—'} ${d.currency || ''}`, supplierStock(d.stock, source), supplierDetails(row.raw_fields)];
  }))));
  if (has('suppliers.import') && run.status === 'ready') {
    const accepted = run.new_rows + run.updated_rows;
    const form = el('form', { onSubmit: event => { event.preventDefault(); submit(form, async () => {
      const result = await api(`/api/supplier-imports/${runId}/apply`, { method: 'POST', body: { expected_rows: Number(run.total_rows) } }), saved = result.run || result;
      await renderPage();
      if (saved.status === 'published') notice(`Сохранено строк: ${saved.new_rows + saved.updated_rows}. Пропущено: ${saved.rejected_rows}.`, 'success');
      else notice(saved.error || `Позиции не сохранены: ${supplierRunLabels[saved.status] || saved.status || 'статус неизвестен'}.`, 'error');
    }); } }, el('p', {}, `К сохранению: ${accepted}. Будет пропущено: ${run.rejected_rows}.`),
    el('p', { class: 'muted' }, 'Новые позиции добавятся, совпавшие обновятся. Пропущенные строки не изменят ранее сохранённые позиции.'),
    el('button', { type: 'submit', class: 'primary', disabled: !availability.active }, 'Сохранить позиции прайса'));
    area.append(section('Сохранение позиций', form));
  }
  return area;
}
function supplierMappingForm(source, supplierId, profiles, run) {
  const runId = run.id, initialConfig = run.config || run.profile || {}, sheets = run.sheets || [];
  const savedChoice = supplierSelect('Профиль формата', 'saved_profile', [['', 'Новое сопоставление'], ...profiles.map(p => [p.id || p.name, p.name || p.profile_name])], '');
  const fields = el('div'), sample = el('div'); let config = initialConfig;
  const sheetChoice = supplierSelect('Лист', 'sheet', sheets.map(s => [s.name, `${s.name} · ${s.rows ?? '?'} строк`]), config.sheet || sheets[0].name);
  const form = el('form', { onSubmit: event => { event.preventDefault(); submit(form, async () => {
    const values = formValues(form), mapping = {};
    for (const [key, label, required] of supplierFields) {
      if (values[`map_${key}`] !== '') mapping[key] = Number(values[`map_${key}`]);
      else if (required) throw new Error(`Выберите колонку: ${label}.`);
    }
    if (mapping.currency == null && !values.default_currency) throw new Error('Выберите валюту прайса или сопоставьте колонку валюты.');
    const result = await api(`/api/supplier-imports/${runId}/validate`, { method: 'POST', body: { profile_name: values.profile_name, sheet: values.sheet, header_row: Number(values.header_row), mapping,
      default_currency: values.default_currency, decimal_separator: values.decimal_separator, encoding: values.encoding, delimiter: values.delimiter,
      supplier_data_at: values.supplier_data_at ? new Date(values.supplier_data_at).toISOString() : null } }), checked = result.run || result;
    await renderPage();
    if (checked.status === 'ready') notice(`Можно сохранить строк: ${checked.new_rows + checked.updated_rows}. Отклонено: ${checked.rejected_rows}.`, 'success');
    else notice(checked.error || `Проверка завершена: ${supplierRunLabels[checked.status] || checked.status || 'статус неизвестен'}. Позиции не сохранены.`, 'error');
  }); } }, savedChoice, fields);
  function remember() {
    const values = formValues(form);
    config = { ...config, ...values, mapping: Object.fromEntries(supplierFields.filter(([key]) => values[`map_${key}`] !== '').map(([key]) => [key, Number(values[`map_${key}`])])) };
  }
  function drawFields() {
    const sheet = sheets.find(s => s.name === sheetChoice.querySelector('select').value) || sheets[0], headerRow = Number(config.header_row || 1);
    const headers = sheet.sample?.[headerRow - 1] || [], columns = Number(sheet.columns || Math.max(0, ...(sheet.sample || []).map(r => r.length)));
    const choices = [['', 'Не передано'], ...Array.from({ length: columns }, (_, i) => [String(i), `${i + 1}. ${String(headers[i] || 'Без названия').slice(0, 90)}`])];
    fields.replaceChildren(el('div', { class: 'fields' }, inputField('Название профиля формата', 'profile_name', config.profile_name || config.name || 'Основной формат', { required: true, maxLength: 100 }), sheetChoice,
      inputField('Строка заголовков (данные со следующей)', 'header_row', config.header_row || 1, { type: 'number', min: 1, max: 100, required: true }),
      inputField('Дата данных поставщика, если известна', 'supplier_data_at', config.supplier_data_at ? new Date(new Date(config.supplier_data_at).getTime() - new Date(config.supplier_data_at).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '', { type: 'datetime-local' }),
      supplierSelect('Разделитель десятичных чисел', 'decimal_separator', [['.', 'Точка'], [',', 'Запятая']], config.decimal_separator || '.'),
      supplierSelect('Валюта прайса', 'default_currency', [['', 'Выберите валюту / указана в колонке'], ['USD', 'USD'], ['EUR', 'EUR'], ['UAH', 'UAH']], config.default_currency || ''),
      supplierSelect('Кодировка CSV', 'encoding', [['utf8', 'UTF-8'], ['windows-1251', 'Windows-1251']], config.encoding || 'utf8'),
      supplierSelect('Разделитель CSV', 'delimiter', [['', 'Автоматически'], [',', 'Запятая'], [';', 'Точка с запятой'], ['\t', 'Табуляция']], config.delimiter || '')),
      el('h3', {}, 'Колонки файла'), el('div', { class: 'fields' }, supplierFields.map(([key, label, required]) => supplierSelect(`${label}${required ? ' *' : ''}`, `map_${key}`, choices, config.mapping?.[key] == null ? '' : String(config.mapping[key]), { required: Boolean(required) }))),
      sample, el('p', { class: 'help' }, '* Обязательные поля: бренд, артикул, название и цена. Значение валюты из строки имеет приоритет перед валютой прайса. Пустой остаток остаётся неизвестным. Формулы не исполняются.'),
      el('button', { type: 'submit', class: 'primary' }, 'Проверить колонки и строки'));
    sample.replaceChildren(el('h3', {}, 'Первые строки исходного листа'), table(['Строка', ...Array.from({ length: columns }, (_, i) => String(i + 1))], (sheet.sample || []).map((row, index) => [index + 1, ...Array.from({ length: columns }, (_, i) => row[i] ?? '')])));
    fields.querySelector('input[name="header_row"]')?.addEventListener('change', () => { remember(); drawFields(); });
  }
  sheetChoice.querySelector('select').addEventListener('change', () => { remember(); drawFields(); });
  savedChoice.querySelector('select').addEventListener('change', event => {
    const profile = profiles.find(p => String(p.id || p.name) === event.target.value);
    const currentDate = formValues(form).supplier_data_at;
    config = profile ? { ...(profile.config || profile.settings || profile), profile_name: profile.name || profile.profile_name, supplier_data_at: currentDate ? new Date(currentDate).toISOString() : null } : { supplier_data_at: currentDate ? new Date(currentDate).toISOString() : null };
    sheetChoice.querySelector('select').value = sheets.some(s => s.name === config.sheet) ? config.sheet : sheets[0].name; drawFields();
  });
  drawFields(); return section('Сопоставление колонок', form);
}
async function supplierRowsPage(detail, source) {
  const supplier = detail.supplier, warehouse = (detail.warehouses || []).find(w => w.id === source.warehouse_id);
  return el('div', {}, supplierBreadcrumbs(supplier, warehouse, source, true), heading(`Позиции: ${source.name}`, 'Ассортимент этого прайса с исходными значениями поставщика.'),
    el('div', { class: 'supplier-page-actions' }, supplierLink('К прайсу и загрузкам', supplierSourcePath(supplier.id, source.id), 'supplier-action-link')),
    await supplierRowsPanel(source));
}
async function supplierRowsPanel(source) {
  const host = el('div'), results = el('div'), controls = el('div'); let requestNumber = 0, filters = { brand: '', category: '', article: '', name: '' };
  const form = el('form', { onSubmit: event => { event.preventDefault(); submit(form, async () => { filters = formValues(form); await load(1); }); } }, controls, el('button', { type: 'submit' }, 'Применить фильтры'));
  function drawControls(data) {
    controls.replaceChildren(el('div', { class: 'fields' }, supplierSelect('Бренд из прайса', 'brand', [['', 'Все бренды'], ...(data.brands || []).map(x => [x, x])], filters.brand),
      supplierSelect('Категория из прайса', 'category', [['', 'Все категории'], ...(data.categories || []).map(x => [x, x])], filters.category),
      inputField('Артикул начинается с', 'article', filters.article, { maxLength: 200 }),
      inputField('Поиск по названию', 'name', filters.name, { type: 'search', placeholder: 'Например, бампе перед', maxLength: 200 })));
  }
  async function load(page = 1) {
    const request = ++requestNumber, data = await api(`/api/supplier-sources/${source.id}/rows?${new URLSearchParams({ ...filters, page: String(page) })}`);
    if (request !== requestNumber) return;
    drawControls(data);
    results.replaceChildren(table(['Бренд / артикул', 'Код с разделителями', 'Название / категория', 'Цена поставщика до скидок и доставки', 'РРЦ', 'Остаток', 'Упаковка', 'Добавлена / обновлена', ''], (data.rows || []).map(row => {
      const d = row.data || row;
      return [el('div', {}, d.brand || '—', el('div', { class: 'supplier-article' }, d.article || '—')),
        el('span', { class: 'supplier-article' }, d.article_with_separators || '—'), el('div', {}, d.name || '—', el('div', { class: 'muted' }, d.category || 'Категория не передана')),
        d.purchase_price == null ? '—' : `${d.purchase_price} ${d.currency || ''}`, d.rrp == null ? '—' : `${d.rrp} ${d.currency || ''}`, supplierStock(d.stock, source), d.packaging || '—',
        el('div', {}, date(row.first_seen_at), el('div', { class: 'muted' }, date(row.last_seen_at))),
        supplierDetails(row.raw_fields)];
    })), supplierPager(data, load));
  }
  await load(); host.append(section('Позиции прайса', el('div', {}, form, el('p', { class: 'help' }, 'Это строки поставщика. Ведущие нули артикула сохранены; бренд, категория и исходные поля доступны без изменения.'), results))); return host;
}
