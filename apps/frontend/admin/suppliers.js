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
  return { supplierId: parts[1] || '', kind: parts[2] || '', id: parts[3] || '', rows: parts[4] === 'rows', runId: params.get('run') || '', rowId: params.get('row') || '', params };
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
  if (has('suppliers.import')) area.append(supplierUploadPanel(source, supplier.id, sourceDetail.default_profile, availability));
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
    historyHost.replaceChildren(section('История файлов', el('div', {}, table(['Файл / получен', 'Состояние', 'Новые / обновлённые / отклонённые', 'Обнулено остатков', 'Дата данных поставщика', 'Сохранён', ''], (data.imports || []).map(r => [
      el('div', {}, r.filename, el('div', { class: 'muted' }, date(r.created_at))), supplierRunStatus(r.status), `${r.new_rows ?? '—'} / ${r.updated_rows ?? '—'} / ${r.rejected_rows ?? '—'}`,
      r.reset_missing_stock == null ? '—' : r.reset_missing_stock ? String(r.zeroed_stock_rows) : 'Выключено', date(r.supplier_data_at), date(r.published_at), supplierLink('Файл и колонки', `${supplierSourcePath(supplier.id, source.id)}?run=${encodeURIComponent(r.id)}`),
    ])), supplierPager(data, loadHistory))));
  }
  await loadHistory(1, history); area.append(historyHost); return area;
}
const supplierImportStages = {
  starting: 'Проверяем доступность прайса…',
  storing_file: 'Сохраняем исходный файл…',
  reading_file: 'Читаем содержимое файла…',
  saving_preview: 'Сохраняем сведения о листах и колонках…',
  checking_rows: 'Проверяем значения и дубли строк…',
  staging_rows: 'Записываем проверенные строки',
  comparing_rows: 'Сопоставляем строки с текущим прайсом…',
  comparing_stock: 'Сравниваем позиции и прежние остатки…',
  saving_positions: 'Добавляем новые и обновляем существующие позиции…',
  resetting_stock: 'Обнуляем остатки отсутствующих позиций…',
  updating_history: 'Записываем результаты в историю импорта…',
  committing: 'Ожидаем подтверждения сохранения от базы данных…',
};
function supplierImportProgress() {
  const status = el('p', { class: 'supplier-import-stage', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
  const meter = el('progress', { 'aria-label': 'Ход импорта прайса' });
  const timing = el('p', { class: 'help supplier-import-timing' });
  const element = el('div', { class: 'supplier-import-progress', hidden: true }, status, meter, timing);
  function display(message, processed = null, total = null) {
    if (status.textContent !== message) status.textContent = message;
    if (total > 0 && processed != null) { meter.max = total; meter.value = processed; }
    else meter.removeAttribute('value');
  }
  async function track(form, request, uploading = false) {
    const operation = crypto.randomUUID(), started = Date.now();
    let stopped = false, polling = !uploading, lastChange = started, lastReport = null, serverResponded = false, contactFailed = false, pollTimer;
    const scope = form.closest('#content') || form;
    const controls = [...scope.querySelectorAll('.supplier-import-form input, .supplier-import-form select, .supplier-import-form button')].filter(control => !control.disabled);
    controls.forEach(control => { control.disabled = true; });
    element.hidden = false; meter.hidden = false; element.classList.remove('is-error');
    display(uploading ? 'Передаём файл на сервер…' : 'Ожидаем начала обработки…');
    function tick() {
      const elapsed = Math.floor((Date.now() - started) / 1000);
      const unchanged = Math.floor((Date.now() - lastChange) / 1000);
      const time = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`;
      timing.textContent = `Время выполнения: ${time}.` +
        (contactFailed ? ' Не удалось обновить статус с сервера. Ожидаем ответ на запрос.' :
          unchanged >= 20 ? ` ${serverResponded ? 'Сервер отвечает. ' : ''}Без изменений ${unchanged} сек. Операция ещё не подтверждена.` : '');
    }
    async function poll() {
      if (stopped || !polling) return;
      try {
        const data = await api(`/api/supplier-import-operations/${operation}`, { signal: AbortSignal.timeout(5000) });
        if (stopped) return;
        serverResponded = true; contactFailed = false;
        const state = data.progress;
        if (state && (lastReport?.updated_at !== state.updated_at || lastReport?.stage !== state.stage || lastReport?.processed !== state.processed)) {
          lastReport = state; lastChange = Date.now();
          const label = supplierImportStages[state.stage] || 'Обработка файла…';
          const counted = state.total > 0 && state.processed != null;
          display(counted ? `${label}: ${state.processed.toLocaleString('ru-RU')} из ${state.total.toLocaleString('ru-RU')} (${Math.floor(state.processed * 100 / state.total)}%)` : label, state.processed, state.total);
        }
      } catch {
        if (!stopped) contactFailed = true;
      } finally {
        if (!stopped) { tick(); pollTimer = setTimeout(poll, 1000); }
      }
    }
    function transfer(loaded, total) {
      if (stopped) return;
      lastChange = Date.now();
      if (total > 0 && loaded < total) {
        display(`Передаём файл на сервер: ${Math.floor(loaded * 100 / total)}%`, loaded, total);
      } else if (!polling) {
        display('Файл передан. Ожидаем обработки сервером…');
        polling = true; void poll();
      }
    }
    tick();
    const clock = setInterval(tick, 1000);
    if (polling) void poll();
    try {
      const result = await request({ 'X-Import-Operation': operation }, transfer);
      display('Ответ получен. Обновляем результаты…', 1, 1);
      return result;
    } catch (error) {
      element.classList.add('is-error'); meter.hidden = true;
      const message = error.status ? errorText(error) : 'Ответ сервера не получен. Проверьте историю файла перед повторным запуском.';
      display(error.status ? `Ошибка: ${message}` : message);
      timing.textContent = '';
      throw error.status ? error : new Error(message);
    } finally {
      stopped = true; clearInterval(clock); clearTimeout(pollTimer);
      controls.forEach(control => { control.disabled = false; });
    }
  }
  return { element, track };
}
function supplierUploadFile(path, file, headers, transfer) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', path);
    xhr.responseType = 'json';
    for (const [key, value] of Object.entries({ 'Content-Type': 'application/octet-stream', 'X-CSRF-Token': csrfToken, Accept: 'application/json', ...headers })) xhr.setRequestHeader(key, value);
    xhr.upload.addEventListener('progress', event => {
      if (event.lengthComputable) transfer(event.loaded, event.total);
    });
    xhr.upload.addEventListener('load', () => transfer(file.size, file.size));
    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response?.id) return resolve(xhr.response);
      if (xhr.status === 401) { identity = null; renderLogin('Сессия завершена. Войдите снова.'); }
      const error = new Error(xhr.response?.error || 'Не удалось загрузить файл.');
      if (xhr.status < 200 || xhr.status >= 300) error.status = xhr.status;
      reject(error);
    });
    xhr.addEventListener('error', () => reject(new Error('Связь с сервером потеряна. Проверьте историю файлов.')));
    xhr.addEventListener('abort', () => reject(new Error('Передача файла прервана.')));
    xhr.send(file);
  });
}
function supplierUploadPanel(source, supplierId, defaultProfile, availability) {
  const fileInput = el('input', { id: 'supplier-upload', type: 'file', accept: '.xls,.xlsx,.csv', required: true }), progress = supplierImportProgress();
  const form = el('form', { class: 'supplier-import-form', onSubmit: event => { event.preventDefault(); submit(form, async () => {
    const file = fileInput.files?.[0];
    if (!file) throw new Error('Выберите файл прайса.');
    if (!/\.(csv|xls|xlsx)$/i.test(file.name)) throw new Error('Поддерживаются CSV, XLS и XLSX.');
    if (file.size > 20 * 1024 * 1024) throw new Error('Размер файла превышает 20 МиБ.');
    const values = formValues(form), query = new URLSearchParams({ filename: file.name, encoding: values.upload_encoding, delimiter: values.upload_delimiter });
    const data = await progress.track(form, (headers, transfer) => supplierUploadFile(`/api/supplier-sources/${source.id}/imports/upload?${query}`, file, headers, transfer), true);
    const path = `${supplierSourcePath(supplierId, source.id)}?run=${encodeURIComponent(data.id)}`;
    if (data.status === 'uploaded') await supplierNavigate(path, 'Файл сохранён. Проверьте колонки и строки.');
    else {
      await supplierNavigate(path);
      notice(data.error || 'Файл не удалось прочитать.', 'error');
    }
  }); } }, el('div', { class: 'field' }, el('label', { htmlFor: 'supplier-upload' }, 'Исходный файл'), fileInput),
    defaultProfile ? el('p', { class: 'help' }, `Будет подставлено сопоставление «${defaultProfile.profile_name}». Проверьте его после загрузки.`) : null,
    el('div', { class: 'fields' }, supplierSelect('Кодировка CSV', 'upload_encoding', [['utf8', 'UTF-8'], ['windows-1251', 'Windows-1251']], defaultProfile?.encoding || 'utf8'),
      supplierSelect('Разделитель CSV', 'upload_delimiter', [['', 'Автоматически'], [',', 'Запятая'], [';', 'Точка с запятой'], ['\t', 'Табуляция']], defaultProfile?.delimiter || '')),
    el('p', { class: 'help' }, 'CSV, XLS, XLSX · до 20 МиБ. Для CSV задайте кодировку и разделитель до загрузки. Новые строки сохраняются только после проверки.'),
    el('button', { type: 'submit', class: 'primary', disabled: !availability.active }, 'Загрузить файл'), progress.element);
  return section('Загрузить новый файл', form);
}
function supplierImportPanel(source, supplierId, profiles, data, availability) {
  const run = data.run || data, runId = run.id, config = run.config || run.profile || {}, canImport = has('suppliers.import') && availability.active;
  const area = el('div', { class: 'supplier-run' }, section(`Файл: ${run.filename || shortId(runId)}`, el('div', {},
    el('div', { class: 'supplier-meta' }, supplierRunStatus(run.status), el('span', {}, `Получен: ${date(run.created_at)}`), el('span', {}, `Данные поставщика: ${date(run.supplier_data_at)}`)),
    el('p', {}, `Строк: ${run.total_rows ?? '—'}; новых: ${run.new_rows ?? '—'}; обновляемых: ${run.updated_rows ?? '—'}; отклонённых: ${run.rejected_rows ?? '—'}.`),
    run.status === 'published' && run.reset_missing_stock != null ? el('p', {}, run.reset_missing_stock ? `Обнулено остатков: ${run.zeroed_stock_rows}.` : 'Обнуление остатков выключено.') : null,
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
    const repeated = Boolean(source.last_import_id);
    const resetStock = el('input', { type: 'checkbox', name: 'reset_missing_stock', checked: true }), progress = supplierImportProgress();
    const form = el('form', { class: 'supplier-import-form', onSubmit: event => { event.preventDefault(); submit(form, async () => {
      const body = { expected_rows: Number(run.total_rows), reset_missing_stock: repeated && resetStock.checked };
      const result = await progress.track(form, headers => api(`/api/supplier-imports/${runId}/apply`, { method: 'POST', headers, body })), saved = result.run || result;
      await renderPage();
      if (saved.status === 'published') notice(`Сохранено строк: ${saved.new_rows + saved.updated_rows}. Пропущено: ${saved.rejected_rows}. Обнулено остатков: ${saved.zeroed_stock_rows}.`, 'success');
      else notice(saved.error || `Позиции не сохранены: ${supplierRunLabels[saved.status] || saved.status || 'статус неизвестен'}.`, 'error');
    }); } }, el('p', {}, `К сохранению: ${accepted}. Будет пропущено: ${run.rejected_rows}.`),
    el('p', { class: 'muted' }, 'Новые позиции добавятся, совпавшие обновятся. При отсутствии позиции в файле её карточка и прежняя цена сохранятся.'),
    repeated ? el('div', {}, el('label', { class: 'check' }, resetStock, 'Обнулить остатки при повторной загрузке'),
      el('p', { class: 'help' }, 'При включённой галочке позиции без корректной строки в новом файле получат остаток 0, включая отклонённые строки. При выключенной их прежний остаток сохранится.')) : null,
    el('button', { type: 'submit', class: 'primary', disabled: !availability.active }, 'Сохранить позиции прайса'), progress.element);
    area.append(section('Сохранение позиций', form));
  }
  return area;
}
function supplierMappingForm(source, supplierId, profiles, run) {
  const runId = run.id, initialConfig = run.config || run.profile || {}, sheets = run.sheets || [];
  const matchedProfile = profiles.find(p => (p.name || p.profile_name) === initialConfig.profile_name);
  const savedChoice = supplierSelect('Профиль формата', 'saved_profile', [['', 'Новое сопоставление'], ...profiles.map(p => [p.id || p.name, p.name || p.profile_name])], matchedProfile?.id || matchedProfile?.name || '');
  const fields = el('div'), sample = el('div'), progress = supplierImportProgress(); let config = initialConfig;
  const sheetChoice = supplierSelect('Лист', 'sheet', sheets.map(s => [s.name, `${s.name} · ${s.rows ?? '?'} строк`]), sheets.some(s => s.name === config.sheet) ? config.sheet : sheets[0].name);
  const form = el('form', { class: 'supplier-import-form', onSubmit: event => { event.preventDefault(); submit(form, async () => {
    const values = formValues(form), mapping = {};
    for (const [key, label, required] of supplierFields) {
      if (values[`map_${key}`] !== '') mapping[key] = Number(values[`map_${key}`]);
      else if (required) throw new Error(`Выберите колонку: ${label}.`);
    }
    if (mapping.currency == null && !values.default_currency) throw new Error('Выберите валюту прайса или сопоставьте колонку валюты.');
    const body = { profile_name: values.profile_name, sheet: values.sheet, header_row: Number(values.header_row), mapping,
      default_currency: values.default_currency, decimal_separator: values.decimal_separator, encoding: values.encoding, delimiter: values.delimiter,
      supplier_data_at: values.supplier_data_at ? new Date(values.supplier_data_at).toISOString() : null };
    const result = await progress.track(form, headers => api(`/api/supplier-imports/${runId}/validate`, { method: 'POST', headers, body })), checked = result.run || result;
    await renderPage();
    if (checked.status === 'ready') notice(`Можно сохранить строк: ${checked.new_rows + checked.updated_rows}. Отклонено: ${checked.rejected_rows}.`, 'success');
    else notice(checked.error || `Проверка завершена: ${supplierRunLabels[checked.status] || checked.status || 'статус неизвестен'}. Позиции не сохранены.`, 'error');
  }); } }, run.status === 'uploaded' && Object.keys(initialConfig.mapping || {}).length ? el('p', { class: 'notice' }, 'Подставлено сохранённое сопоставление колонок. Сверьте его с заголовками и примерами нового файла, затем нажмите «Проверить колонки и строки».') : null,
  savedChoice, fields, progress.element);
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
const supplierLinkOutcomes = {
  linked: 'Связана с существующей деталью', created: 'Создана деталь и установлена связь',
  already_linked: 'Связь уже существует', not_found: 'Точное совпадение не найдено',
  unknown_brand: 'Бренд не найден', conflict: 'Противоречивые совпадения', candidate: 'Есть похожие номера — нужен выбор',
  changed: 'Исходная строка изменилась', unavailable: 'Строка недоступна', invalid: 'Некорректные данные',
  failed: 'Ошибка обработки', pending: 'Ожидает обработки',
};
const supplierJobStatuses = { queued: 'В очереди', running: 'Выполняется', completed: 'Завершено', cancelled: 'Отменено', failed: 'Ошибка' };
function supplierCanLink() { return ['suppliers.read', 'suppliers.import', 'catalog.read', 'catalog.manage'].every(has); }
function supplierPartLabel(part) {
  return [part.brand_name || part.part_brand_name, part.primary_number || part.number || part.part_number, part.name || part.part_name].filter(Boolean).join(' · ');
}
function supplierLinkResult(result) {
  const success = ['linked', 'created', 'already_linked'].includes(result.outcome);
  notice(result.reason || supplierLinkOutcomes[result.outcome] || 'Действие выполнено.', success ? 'success' : 'error');
  return success;
}
const supplierEditorRequests = new WeakMap();
async function supplierRowCatalogEditor(host, rowId, refresh, pageActive) {
  const request = {}, version = pageVersion, route = location.hash, mounted = host.isConnected;
  supplierEditorRequests.set(host, request);
  const onPage = () => pageVersion === version && (pageActive ? pageActive() : location.hash === route) && (!mounted || host.isConnected);
  const current = () => onPage() && supplierEditorRequests.get(host) === request;
  const close = () => {
    if (!current()) return;
    supplierEditorRequests.delete(host);
    host.replaceChildren();
  };
  host.replaceChildren(el('div', { class: 'toolbar' }, el('span', { role: 'status' }, 'Загрузка строки…'), supplierButton('Закрыть', close)));
  let info;
  try { info = await api(`/api/supplier-rows/${rowId}/catalog`); }
  catch (error) { if (!current()) return; close(); throw error; }
  if (!current()) return;
  const row = info.row, data = row.data || row;
  const content = el('div', { class: 'supplier-link-editor' }, el('p', {}, `${data.brand || 'Бренд не указан'} · ${data.article || 'Артикул не указан'}`),
    el('p', {}, data.name || 'Название не указано'));
  const editor = section('Связь строки с каталогом', content, supplierButton('Закрыть', close));
  host.replaceChildren(editor);
  editor.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const actions = el('div', { class: 'actions' });
  async function mutate(button, path, method, extra = {}) {
    if (!current()) return;
    button.disabled = true;
    try {
      const result = await api(`/api/supplier-rows/${rowId}/${path}`, { method, body: { expected: info.expected, ...extra } });
      if (!onPage()) return;
      if (path === 'part-link' && method === 'DELETE') {
        if (result.outcome === 'linked') { notice('Связь снята.', 'success'); close(); await refresh(); }
        else supplierLinkResult(result);
      }
      else if (supplierLinkResult(result)) { close(); await refresh(); }
    } catch (error) {
      if (onPage()) throw error;
    } finally { button.disabled = false; }
  }
  if (info.link) {
    content.append(el('p', {}, 'Строка уже связана: ', catalogLink(supplierPartLabel(info.link) || 'Открыть деталь', catalogPath('parts', info.link.part_id))));
    if (supplierCanLink()) {
      const unlink = supplierButton('Снять связь', () => mutate(unlink, 'part-link', 'DELETE', { part_id: info.link.part_id }));
      actions.append(unlink);
    }
    content.append(actions); return;
  }
  const choices = el('div');
  function partChoices(title, parts) {
    if (!parts?.length) return;
    choices.append(el('h3', {}, title), table(['Деталь', ''], parts.map(part => [
      catalogLink(supplierPartLabel(part), catalogPath('parts', part.id)),
      supplierCanLink() ? (() => { const select = supplierButton('Связать', () => mutate(select, 'part-link', 'POST', { part_id: part.id })); return select; })() : null,
    ])));
  }
  partChoices('Точные совпадения', info.exact_parts);
  partChoices('Похожие номера — выберите явно', info.candidates);
  content.append(choices);
  if (!supplierCanLink()) return;
  const selectedBrand = info.brand || null;
  let picker;
  try { picker = await catalogBrandPicker(selectedBrand, { required: true, quickAdd: true }); }
  catch (error) { if (!current()) return; throw error; }
  if (!current()) return;
  const create = el('form', { onSubmit: event => { event.preventDefault(); submit(create, async () => {
    await mutate(createButton, 'catalog-part', 'POST', { brand_id: formValues(create).brand_id });
  }); } }, picker,
    el('p', { class: 'help' }, 'Основной номер и название берутся из строки прайса. Код с разделителями добавится вариантом. Существующая деталь не изменяется.'));
  const createButton = el('button', { type: 'submit', class: 'primary' }, 'Создать или связать');
  create.append(el('div', { class: 'actions' }, createButton));
  content.append(el('h3', {}, 'Создание по данным строки'), create);
  const found = el('div'), search = el('form', { onSubmit: event => { event.preventDefault(); submit(search, async () => {
    const values = formValues(search), params = new URLSearchParams({ page: '1', page_size: '50', include_deferred:'1' });
    if (values.search_name) params.set('name', values.search_name);
    if (values.search_number) params.set('number', values.search_number);
    if (values.search_brand === 'same' && info.brand) params.set('brand_id', info.brand.id);
    let result;
    try { result = await api(`/api/catalog/parts?${params}`); }
    catch (error) { if (!current()) return; throw error; }
    if (!current()) return;
    found.replaceChildren(table(['Деталь', ''], (result.parts || []).map(part => {
      const select = supplierButton('Связать', () => mutate(select, 'part-link', 'POST', { part_id: part.id }));
      return [catalogLink(supplierPartLabel(part), catalogPath('parts', part.id)), select];
    })), el('p', { class: 'help' }, `Найдено: ${result.total || 0}. Показаны первые 50; уточните поиск при необходимости.`));
  }); } }, el('div', { class: 'fields' }, inputField('Артикул в каталоге', 'search_number', data.article || '', { maxLength: 200 }),
    inputField('Название содержит', 'search_name', '', { maxLength: 500 }),
    supplierSelect('Бренд поиска', 'search_brand', [['all', 'Все бренды'], ...(info.brand ? [['same', info.brand.name]] : [])], info.brand ? 'same' : 'all')),
    el('button', { type: 'submit' }, 'Найти в каталоге'));
  content.append(el('h3', {}, 'Выбрать другую деталь вручную'), search, found);
}
async function supplierCatalogJobsPanel(source, refreshRows, stateChanged) {
  const host = el('div', { class: 'supplier-jobs' }), list = el('div'), report = el('div'), status = el('div'), connection = el('div');
  const resultsTitle = el('summary', {}, 'Подробные результаты');
  const results = el('details', { class: 'supplier-job-results' }, resultsTitle, report);
  const history = el('details', { class: 'supplier-job-history' }, el('summary', {}, 'Предыдущие запуски'), list);
  let selectedId = '', generation = 0, timer = null, activeId = '';
  host.append(section('Массовая обработка каталога', el('div', {}, status, connection, results, history)));
  function busy(id) { activeId = id; stateChanged(Boolean(id)); }
  function schedule(action, delay = 1500) {
    clearTimeout(timer);
    timer = setTimeout(() => { if (host.isConnected) void action(); }, delay);
  }
  function unavailable(error, retry) {
    connection.replaceChildren(el('div', { class: 'notice error', role: 'alert' },
      el('strong', {}, 'Не удалось обновить состояние обработки.'),
      el('p', {}, 'Показаны последние полученные данные. Это не означает, что задание завершилось. Автоматическая проверка будет повторена.'),
      el('p', {}, errorText(error)), supplierButton('Проверить состояние сейчас', retry)));
    schedule(retry, 5000);
  }
  function drawStatus(data) {
    const job = data.job, counts = data.counts || {}, total = Number(data.total || 0), pending = Number(counts.pending || 0);
    const active = ['queued', 'running'].includes(job.status), processed = total - pending;
    const failed = Number(counts.failed || 0), skipped = ['not_found', 'unknown_brand', 'conflict', 'candidate', 'changed', 'unavailable', 'invalid'].reduce((n, key) => n + Number(counts[key] || 0), 0);
    const title = job.status === 'queued' ? 'Задание принято — ожидает обработки'
      : job.status === 'running' ? 'Обработка выполняется'
      : job.status === 'completed' ? (failed ? 'Обработка завершена с ошибками' : 'Обработка завершена')
      : job.status === 'cancelled' ? 'Обработка остановлена' : 'Обработка прервана из-за ошибки';
    const scope = Object.entries(job.filters || {}).filter(([key, value]) => value && !['all', 'false'].includes(value) && key !== 'selected_count');
    const labels = { ...supplierFilterLabels, active: 'активность', eligible: 'доступность' };
    function counter(label, value) { return el('div', { class: 'supplier-job-counter' }, el('strong', {}, String(value)), el('span', {}, label)); }
    const card = el('div', { class: `supplier-job-status ${active ? 'is-active' : job.status === 'completed' && !failed ? 'is-complete' : 'is-stopped'}`, 'data-status': job.status },
      el('h3', { role: 'status', 'aria-live': 'polite' }, active ? el('span', { class: 'supplier-job-spinner', 'aria-hidden': 'true' }) : null, title),
      el('p', {}, `${job.mode === 'create' ? 'Связать или создать' : 'Связать найденные'} · Запуск: ${date(job.created_at)}`),
      el('p', { class: 'help' }, job.filters?.selected_count != null ? `Область запуска: отмеченные строки (${job.filters.selected_count}). ` + (scope.length ? `Фильтры: ${scope.map(([key, value]) => `${labels[key] || key}: ${supplierFilterValue(key, value)}`).join(' · ')}` : '') : scope.length ? `Фильтры запуска: ${scope.map(([key, value]) => `${labels[key] || key}: ${supplierFilterValue(key, value)}`).join(' · ')}` : 'Область запуска: весь прайс.'),
      el('p', { class: 'supplier-job-progress', role: 'status', 'aria-live': 'polite' }, `Обработано ${processed} из ${total} строк (${total ? Math.floor(processed * 100 / total) : active ? 0 : 100}%). ${active ? `Осталось: ${pending}.` : `Не обработано: ${pending}.`}`),
      el('progress', { value: processed, max: total || 1, 'aria-label': 'Прогресс обработки' }),
      el('div', { class: 'supplier-job-counters' }, counter('Создано деталей', counts.created || 0),
        counter('Связано строк', Number(counts.linked || 0) + Number(counts.created || 0)), counter('Уже были связаны', counts.already_linked || 0),
        counter('Пропущено', skipped), counter('Ошибок', failed)),
      skipped ? el('p', { class: 'help' }, Object.entries(counts).filter(([key, n]) => !['pending', 'linked', 'created', 'already_linked', 'failed'].includes(key) && Number(n) > 0)
        .map(([key, n]) => `${supplierLinkOutcomes[key] || key}: ${n}`).join(' · ')) : null,
      el('p', { class: 'help' }, active ? 'Обработка идёт на сервере. Можно закрыть страницу и вернуться позже; состояние обновляется автоматически.'
        : 'Запуск завершён. Итог сохранён; причины по каждой строке доступны в подробных результатах ниже.'),
      el('p', { class: 'help' }, `Состояние проверено: ${date(new Date().toISOString())}. Последнее изменение задания: ${date(job.updated_at)}.`),
      job.error ? el('p', { class: 'notice error' }, job.error) : null,
      el('div', { class: 'actions' }, supplierButton('Показать подробные результаты', () => { results.open = true; results.scrollIntoView({ behavior: 'smooth', block: 'start' }); }),
        supplierButton('Обновить состояние', () => detail(job.id)),
        active && supplierCanLink() ? supplierButton('Остановить обработку', async () => {
          await api(`/api/catalog-jobs/${job.id}/cancel`, { method: 'POST', body: {} }); await detail(job.id); await refreshRows();
        }) : null));
    status.replaceChildren(card); resultsTitle.textContent = `Подробные результаты (${total} строк)`;
    return active;
  }
  async function detail(id, page = 1, outcome = '') {
    clearTimeout(timer); selectedId = id;
    const current = ++generation;
    const previousStatus = status.querySelector('[data-status]')?.dataset.status;
    try {
      const data = await api(`/api/catalog-jobs/${id}?${new URLSearchParams({ page: String(page), ...(outcome ? { outcome } : {}) })}`);
      if (current !== generation) return;
      connection.replaceChildren(); results.hidden = false; const active = drawStatus(data);
      if (active) busy(id); else if (activeId === id) busy('');
      const choices = [['', 'Все результаты'], ...Object.entries(supplierLinkOutcomes).map(([key, label]) => [key, key === 'pending' && !active ? 'Не обработано' : label])];
      const filter = supplierSelect('Результат обработки', 'job_outcome', choices, outcome);
      filter.querySelector('select').addEventListener('change', event => { void detail(id, 1, event.target.value); });
      const tableBody = table(['Строка', 'Результат', 'Причина / деталь'], (data.items || []).map(item => {
        const expected = item.expected || {}, value = [expected.brand, expected.article, expected.name].filter(Boolean).join(' · ');
        return [supplierLink(value || shortId(item.draft_row_id), `${supplierSourcePath(source.supplier_id, source.id)}/rows?row=${encodeURIComponent(item.draft_row_id)}`),
          item.outcome === 'pending' && !active ? 'Не обработано' : supplierLinkOutcomes[item.outcome] || item.outcome,
          el('div', {}, item.reason || '—', item.part_id ? el('div', {}, catalogLink('Открыть деталь', catalogPath('parts', item.part_id))) : null)];
      }));
      report.replaceChildren(filter, tableBody, supplierPager({ ...data, total: data.items_total ?? 0 }, next => detail(id, next, outcome)));
      if (active) schedule(() => detail(id, page, outcome));
      else {
        await load(false);
        if (['queued', 'running'].includes(previousStatus)) await refreshRows();
        if (activeId) schedule(() => load(false));
      }
    } catch (error) {
      if (current !== generation) return;
      unavailable(error, () => detail(id, page, outcome));
    }
  }
  async function load(selectLatest = false) {
    try {
      const data = await api(`/api/supplier-sources/${source.id}/catalog-jobs`), jobs = data.jobs || [];
      connection.replaceChildren();
      const active = jobs.find(job => ['queued', 'running'].includes(job.status)); busy(active?.id || '');
      list.replaceChildren(jobs.length ? table(['Запущено', 'Режим', 'Состояние', ''], jobs.map(job => [date(job.created_at),
        job.mode === 'create' ? 'Связать или создать' : 'Связать найденные', supplierJobStatuses[job.status] || job.status,
        supplierButton('Открыть результаты', () => { results.open = true; return detail(job.id); })])) : el('p', { class: 'muted' }, 'Массовая обработка ещё не запускалась.'));
      if (!selectedId || selectLatest) {
        if (jobs.length) await detail((active || jobs[0]).id);
        else { status.replaceChildren(el('p', { class: 'muted' }, 'После запуска здесь появятся состояние обработки и итоговые результаты.')); results.hidden = true; }
      } else if (active && active.id !== selectedId) {
        connection.replaceChildren(el('div', { class: 'notice' }, 'Есть выполняющееся задание для этого прайса. ', supplierButton('Показать выполняющееся задание', () => detail(active.id))));
        schedule(() => load(false));
      }
    } catch (error) {
      stateChanged(true); unavailable(error, () => load(true));
    }
  }
  host.showJob = async id => {
    results.hidden = false; busy(id); await load(false); await detail(id);
    if (!['queued', 'running'].includes(status.querySelector('[data-status]')?.dataset.status)) await refreshRows();
    host.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  host.starting = () => {
    status.replaceChildren(el('div', { class: 'supplier-job-status is-active', role: 'status', 'aria-live': 'polite' },
      el('h3', {}, el('span', { class: 'supplier-job-spinner', 'aria-hidden': 'true' }), 'Запускаем обработку…'),
      el('p', {}, 'Сервер формирует выбранный набор строк. Дождитесь подтверждения запуска.')));
    host.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  host.checkLatest = () => load(true);
  await load(true); return host;
}
const supplierImportChanges = [
  ['all', 'Все изменения'], ['new', 'Новые позиции'], ['missing', 'Нет в последнем файле'], ['rejected', 'Отклонены при импорте'],
  ['increased', 'Остаток вырос'], ['decreased', 'Остаток уменьшился'], ['unchanged', 'Остаток без изменений'],
  ['unknown', 'Нет сравнимых остатков'], ['untracked', 'Нет истории сравнения'], ['zero', 'Нулевой остаток в файле'],
];
const supplierFilterLabels = { brand: 'бренд', category: 'категория', article: 'артикул', name: 'название', stop_words: 'стоп-слова', link_state: 'связь', price_min: 'цена от', price_max: 'цена до', stock_gt: 'остаток больше', change: 'изменение' };
function supplierStopWords(value) {
  return [...new Set((value || '').split(/\r\n?|\n/u).map(word => word.trim()).filter(Boolean))].join('\n');
}
function supplierFilterValue(key, value) {
  if (key === 'stop_words') return value.split('\n').join(', ');
  if (key === 'change') return supplierImportChanges.find(([id]) => id === value)?.[1] || value;
  return value;
}
async function supplierRowsPanel(source) {
  const version = pageVersion, route = `${supplierSourcePath(source.supplier_id, source.id)}/rows`;
  let routeHash = location.hash;
  const active = () => pageVersion === version && routeHash.split('?')[0] === route && location.hash === routeHash;
  const canRead = has('catalog.read'), canWrite = supplierCanLink(), params = supplierLocation().params;
  const host = el('div', { class: 'supplier-rows-workspace' }), results = el('div'), controls = el('div'), editor = el('div'), bulk = el('div'), summary = el('div');
  const selectedIds = new Set(), selectionLimit = 500, sourceBlocked = source.effective_status === 'disabled' || source.status === 'disabled';
  const filterError = el('div', { id: 'supplier-row-filter-error', class: 'notice error', role: 'alert', tabIndex: -1 });
  const selectionStatus = el('span', { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }), selectionError = el('p', { class: 'help', role: 'status' });
  let requestNumber = 0, editorIntent = 0, pageNumber = Math.max(1, Number(params.get('page')) || 1), total = 0, stopWordsExcluded = 0, loading = false, rowsLoading = false, rowsFailed = false, jobActive = false;
  let pageChecks = [], pageCheck = null;
  function defaults() { return { brand: '', category: '', article: '', name: '', stop_words: '', price_min: '', price_max: '', stock_gt: '', change: 'all', ...(canRead ? { link_state: 'all' } : {}) }; }
  let filters = Object.fromEntries(Object.entries(defaults()).map(([key, fallback]) => [key, params.get(key) || fallback]));
  filters.stop_words = supplierStopWords(filters.stop_words);
  const stopWordsField = inputField('Стоп-слова в названии', 'stop_words', filters.stop_words, { tag: 'textarea', rows: 3, placeholder: 'опора\nремкомплект\nнасос топливный', 'aria-describedby': 'supplier-stop-words-help supplier-stop-words-status' });
  stopWordsField.classList.add('supplier-stop-words');
  const stopWordsInput = stopWordsField.querySelector('textarea');
  const stopWordsStatus = el('p', { id: 'supplier-stop-words-status', class: 'help', role: 'status', 'aria-live': 'polite' });
  stopWordsField.append(el('p', { id: 'supplier-stop-words-help', class: 'help' }, 'Одно слово или фраза в строке. Совпадение в любой части названия исключает позицию из списка и массовой обработки. Регистр не учитывается. До 1000 символов.'), stopWordsStatus);
  const pendingStopWords = () => supplierStopWords(stopWordsInput.value) !== filters.stop_words;
  stopWordsInput.addEventListener('input', syncBulkButtons);
  function syncBulkButtons() {
    bulk.querySelectorAll('button[data-scope]').forEach(button => {
      button.disabled = sourceBlocked || loading || rowsLoading || rowsFailed || jobActive || (button.dataset.scope !== 'clear' && pendingStopWords()) || (button.dataset.scope === 'selected' || button.dataset.scope === 'clear' ? !selectedIds.size : !total);
    });
    const tooLong = supplierStopWords(stopWordsInput.value).length > 1000;
    stopWordsInput.setAttribute('aria-invalid', String(tooLong));
    const stopStatus = tooLong ? 'Список превышает 1000 символов. Сократите его перед применением.' :
      pendingStopWords() ? 'Примените изменённые стоп-слова перед массовой обработкой.' :
      filters.stop_words && !rowsLoading && !rowsFailed ? `Исключено по стоп-словам: ${stopWordsExcluded.toLocaleString('ru-RU')}.` : '';
    if (stopWordsStatus.textContent !== stopStatus) stopWordsStatus.textContent = stopStatus;
    selectionStatus.textContent = `Отмечено: ${selectedIds.size} из ${selectionLimit} допустимых за один запуск.`;
    for (const check of pageChecks) { check.checked = selectedIds.has(check.value); check.disabled = sourceBlocked || loading || rowsLoading || rowsFailed || jobActive; }
    if (pageCheck) {
      const count = pageChecks.filter(check => selectedIds.has(check.value)).length;
      pageCheck.checked = pageChecks.length > 0 && count === pageChecks.length;
      pageCheck.indeterminate = count > 0 && count < pageChecks.length;
      pageCheck.disabled = sourceBlocked || !pageChecks.length || loading || rowsLoading || rowsFailed || jobActive;
    }
  }
  function validateFilters(next) {
    const errors = [];
    if (supplierStopWords(next.stop_words).length > 1000) errors.push(['stop_words', 'Список стоп-слов должен содержать не более 1000 символов.']);
    for (const key of ['price_min', 'price_max', 'stock_gt']) {
      const value = next[key] || '', input = controls.querySelector(`[name="${key}"]`);
      const valid = !input?.validity?.badInput && (value === '' || (key === 'stock_gt' ? /^\d{1,14}(?:\.\d{1,6})?$/.test(value) : /^\d{1,14}$/.test(value)));
      input?.setAttribute('aria-invalid', valid ? 'false' : 'true');
      input?.setAttribute('aria-describedby', filterError.id);
      if (!valid) errors.push([key, `${supplierFilterLabels[key]}: введите неотрицательное ${key === 'stock_gt' ? 'число, до 14 цифр и 6 знаков после точки' : 'целое число, до 14 цифр'}.`]);
    }
    if (!errors.length && next.price_min !== '' && next.price_max !== '' && Number(next.price_min) > Number(next.price_max)) {
      controls.querySelector('[name="price_max"]')?.setAttribute('aria-invalid', 'true');
      errors.push(['price_max', 'Цена «от» не должна превышать цену «до».']);
    }
    filterError.textContent = errors.map(([, message]) => message).join(' ');
    if (errors.length) { controls.querySelector(`[name="${errors[0][0]}"]`)?.focus(); return false; }
    return true;
  }
  async function applyFilters(next) {
    next.stop_words = supplierStopWords(next.stop_words);
    if (!validateFilters(next)) return;
    if (Object.keys(defaults()).some(key => next[key] !== filters[key])) { selectedIds.clear(); selectionError.textContent = ''; }
    filters = next; stopWordsInput.value = filters.stop_words; await load(1, true);
  }
  const form = el('form', { noValidate: true, onSubmit: event => { event.preventDefault(); submit(form, async () => applyFilters(formValues(form))); } }, controls, filterError,
    el('div', { class: 'actions' }, el('button', { type: 'submit' }, 'Применить фильтры'), supplierButton('Сбросить фильтры', () => applyFilters(defaults()))));
  const jobArea = canRead ? await supplierCatalogJobsPanel(source, () => load(pageNumber), active => { jobActive = active; syncBulkButtons(); }) : null;
  async function startJob(mode, selectedOnly) {
    if (sourceBlocked || loading || rowsLoading || rowsFailed || jobActive || pendingStopWords() || (selectedOnly ? !selectedIds.size : !total)) return;
    const ids = [...selectedIds], scope = { ...filters };
    if (!scope.stop_words) delete scope.stop_words;
    loading = true; syncBulkButtons(); jobArea.starting();
    try {
      const result = await api(`/api/supplier-sources/${source.id}/catalog-jobs`, { method: 'POST', body: { mode, filters: scope, ...(selectedOnly ? { row_ids: ids } : {}) } });
      if (selectedOnly) { selectedIds.clear(); selectionError.textContent = ''; syncBulkButtons(); }
      await jobArea.showJob(result.job.id);
    } catch (error) { await jobArea.checkLatest(); throw error; }
    finally { loading = false; syncBulkButtons(); }
  }
  function drawBulk() {
    if (!canWrite) return;
    const scope = Object.entries(filters).filter(([, value]) => value !== '' && value !== 'all');
    const actions = selectedOnly => el('div', { class: 'actions' }, ...[['link', 'Связать найденные'], ['create', 'Связать или создать']].map(([mode, label]) =>
      supplierButton(label, () => startJob(mode, selectedOnly), { 'data-scope': selectedOnly ? 'selected' : 'all' })));
    bulk.replaceChildren(el('div', { class: 'supplier-selection-scope' }, el('div', { class: 'toolbar' }, el('strong', {}, 'Только отмеченные строки'),
      supplierButton('Снять все отметки', () => { selectedIds.clear(); selectionError.textContent = ''; syncBulkButtons(); }, { 'data-scope': 'clear' })),
      selectionStatus, el('p', { class: 'help' }, 'Отметки сохраняются между страницами и сбрасываются при изменении применённых фильтров.'), selectionError, actions(true)),
      el('details', { class: 'supplier-all-scope' }, el('summary', {}, `Все ${total} строк по фильтрам`),
        el('p', { class: 'help' }, 'Обработка включает строки на других страницах, независимо от отметок.'),
        el('p', { class: 'help' }, scope.length ? `Применено: ${scope.map(([key, value]) => `${supplierFilterLabels[key] || key}: ${supplierFilterValue(key, value)}`).join(' · ')}` : 'Фильтры не заданы: весь прайс.'), actions(false)),
      el('p', { class: 'help' }, 'Действующие связи сохраняются. Неизвестные бренды и неоднозначные совпадения попадут в отчёт.'));
    syncBulkButtons();
  }
  function drawControls(data) {
    controls.replaceChildren(el('div', { class: 'fields supplier-row-filters' },
      supplierSelect('Бренд из прайса', 'brand', [['', 'Все бренды'], ...(data.brands || []).map(x => [x, x])], filters.brand),
      supplierSelect('Категория из прайса', 'category', [['', 'Все категории'], ...(data.categories || []).map(x => [x, x])], filters.category),
      inputField('Артикул начинается с', 'article', filters.article, { maxLength: 200 }),
      inputField('Поиск по названию', 'name', filters.name, { type: 'search', placeholder: 'Например, бампе перед', maxLength: 200 }),
      inputField('Цена от (включительно)', 'price_min', filters.price_min, { type: 'number', min: 0, step: 1, inputMode: 'numeric' }),
      inputField('Цена до (включительно)', 'price_max', filters.price_max, { type: 'number', min: 0, step: 1, inputMode: 'numeric' }),
      inputField('Остаток строго больше', 'stock_gt', filters.stock_gt, { type: 'number', min: 0, step: 'any', inputMode: 'decimal' }),
      supplierSelect('Последний сохранённый импорт', 'change', supplierImportChanges, filters.change),
      canRead ? supplierSelect('Связь с каталогом', 'link_state', [['all', 'Все строки'], ['linked', 'Связанные'], ['unlinked', 'Без связи']], filters.link_state) : null),
      stopWordsField,
      el('p', { class: 'help' }, 'Цена — в валюте строки, без пересчёта. Неизвестные цены и остатки не проходят соответствующий числовой фильтр.'));
    drawBulk();
    const counts = data.change_summary;
    summary.replaceChildren(el('div', { class: 'toolbar' }, el('strong', {}, 'Последний сохранённый импорт'), el('span', { class: 'muted' }, date(data.last_success_at))),
      counts ? el('div', { class: 'supplier-change-summary' }, ...supplierImportChanges.filter(([key]) => key !== 'all').map(([key, label]) =>
        supplierButton(`${label}: ${Number(counts[key] || 0)}`, () => applyFilters({ ...filters, stop_words: stopWordsInput.value, change: key }), { 'aria-pressed': filters.change === key ? 'true' : 'false' })))
        : el('p', { class: 'muted' }, 'Сравнение с предыдущим импортом пока недоступно.'),
      counts ? el('p', { class: 'help' }, 'Счётчики — по всему прайсу. «Нулевой остаток» — явный 0 в последнем файле; эта группа может пересекаться с другими изменениями. Если включено обнуление, отсутствующие и отклонённые позиции получают 0; иначе сохраняют прежний остаток.') : null);
  }
  function rowCheckbox(row) {
    const d = row.data || row;
    const check = el('input', { type: 'checkbox', value: row.id, checked: selectedIds.has(row.id), 'aria-label': `Отметить строку ${d.brand || ''} ${d.article || ''} (${shortId(row.id)})`,
      onChange: event => {
        selectionError.textContent = '';
        if (event.target.checked && !selectedIds.has(row.id) && selectedIds.size >= selectionLimit) selectionError.textContent = `Можно отметить не более ${selectionLimit} строк. Снимите часть отметок или запустите обработку всех строк по фильтрам.`;
        else if (event.target.checked) selectedIds.add(row.id); else selectedIds.delete(row.id);
        syncBulkButtons();
      } });
    pageChecks.push(check); return el('label', { class: 'supplier-row-check' }, check);
  }
  async function open(rowId, intent = ++editorIntent) {
    if (active() && intent === editorIntent) await supplierRowCatalogEditor(editor, rowId, () => load(pageNumber), active);
  }
  async function create(row) {
    const intent = ++editorIntent;
    try {
      const info = await api(`/api/supplier-rows/${row.id}/catalog`);
      if (!active() || intent !== editorIntent) return;
      if (!info.brand) return await open(row.id, intent);
      const result = await api(`/api/supplier-rows/${row.id}/catalog-part`, { method: 'POST', body: { expected: info.expected } });
      if (!active()) return;
      if (intent !== editorIntent) {
        if (['linked', 'created', 'already_linked'].includes(result.outcome)) await load(pageNumber);
        return;
      }
      if (supplierLinkResult(result)) await load(pageNumber); else await open(row.id, intent);
    } catch (error) { if (active() && intent === editorIntent) throw error; }
  }
  async function load(page = 1, saveLocation = false) {
    if (!active()) return;
    const request = ++requestNumber; rowsLoading = true; rowsFailed = false; syncBulkButtons();
    try {
      const query = new URLSearchParams({ ...filters, page: String(page) });
      if (!filters.stop_words) query.delete('stop_words');
      const data = await api(`/api/supplier-sources/${source.id}/rows?${query}`);
      if (request !== requestNumber || !active()) return;
      pageNumber = Number(data.page || page); total = Number(data.total || 0); stopWordsExcluded = Number(data.stop_words_excluded || 0); drawControls(data);
      if (saveLocation) { query.set('page', String(pageNumber)); history.replaceState(null, '', `${route}?${query}`); routeHash = location.hash; }
      pageChecks = []; pageCheck = canWrite ? el('input', { type: 'checkbox', 'aria-label': 'Отметить или снять все строки этой страницы', onChange: event => {
        selectionError.textContent = '';
        const additions = pageChecks.filter(check => !selectedIds.has(check.value));
        if (event.target.checked && selectedIds.size + additions.length > selectionLimit) selectionError.textContent = `Отметки не изменены: за один запуск можно выбрать до ${selectionLimit} строк.`;
        else for (const check of pageChecks) { if (event.target.checked) selectedIds.add(check.value); else selectedIds.delete(check.value); }
        syncBulkButtons();
      } }) : null;
      const rows = data.rows || [], grid = table([...(canWrite ? [el('label', { class: 'supplier-row-check' }, pageCheck)] : []), ...(canRead ? ['Каталог'] : []),
        'Бренд / артикул', 'Код с разделителями', 'Название / категория', 'Цена поставщика до скидок и доставки', 'РРЦ', 'Остаток', 'Последний импорт', 'Упаковка', 'Добавлена / обновлена', ''], rows.map(row => {
        const d = row.data || row, link = row.part_id ? el('div', {}, badge('Связана', true), el('div', {}, catalogLink(row.part_name || 'Открыть деталь', catalogPath('parts', row.part_id))),
          el('div', { class: 'muted' }, `${row.part_brand_name || ''} · ${row.part_number || ''}`), el('div', { class: 'help' }, `Других прайсов: ${row.other_sources_count || 0}`)) : el('div', {}, badge('Без связи'));
        if (canWrite) link.append(el('div', { class: 'actions supplier-row-actions' }, supplierButton(row.part_id ? 'Изменить связь' : 'Выбрать деталь', () => open(row.id)),
          !row.part_id ? supplierButton('Создать и связать', async () => {
            const buttons = [...grid.querySelectorAll('button')]; buttons.forEach(b => { b.disabled = true; });
            try { await create(row); } finally { buttons.forEach(b => { b.disabled = false; }); }
          }) : null));
        const change = row.import_change || 'untracked', changeLabel = supplierImportChanges.find(([key]) => key === change)?.[1] || change;
        const changeCell = el('div', { class: 'supplier-import-change' }, el('strong', {}, changeLabel),
          ['increased', 'decreased', 'unchanged', 'missing', 'rejected', 'unknown'].includes(change) ? el('div', {}, `${row.previous_stock ?? 'Неизвестен'} → ${d.stock ?? 'Неизвестен'}`) : null);
        return [...(canWrite ? [rowCheckbox(row)] : []), ...(canRead ? [link] : []), el('div', {}, d.brand || '—', el('div', { class: 'supplier-article' }, d.article || '—')),
          el('span', { class: 'supplier-article' }, d.article_with_separators || '—'), el('div', {}, d.name || '—', el('div', { class: 'muted' }, d.category || 'Категория не передана')),
          d.purchase_price == null ? '—' : `${d.purchase_price} ${d.currency || ''}`, d.rrp == null ? '—' : `${d.rrp} ${d.currency || ''}`, supplierStock(d.stock, source), changeCell, d.packaging || '—',
          el('div', {}, date(row.first_seen_at), el('div', { class: 'muted' }, date(row.last_seen_at))), supplierDetails(row.raw_fields)];
      }));
      if (canWrite) grid.classList.add('supplier-rows-selectable');
      if (canRead) grid.querySelectorAll('tbody > tr').forEach((tr, index) => { tr.classList.add(rows[index].part_id ? 'supplier-row-linked' : 'supplier-row-unlinked'); tr.id = `supplier-row-${rows[index].id}`; });
      results.replaceChildren(grid, supplierPager(data, next => load(next, true)));
    } catch (error) { if (request === requestNumber && active()) { rowsFailed = true; throw error; } }
    finally { if (request === requestNumber) { rowsLoading = false; syncBulkButtons(); } }
  }
  host.append(section('Изменения последнего импорта', summary), section('Фильтры позиций прайса', form), canWrite ? section('Массовая обработка', bulk) : null, jobArea,
    section('Позиции прайса', el('div', {}, canRead ? el('p', { class: 'help supplier-link-legend' }, 'Зелёные строки — связаны с каталогом. Светлые строки «Без связи» — ещё не связаны.') : null, results)), editor);
  await load(pageNumber);
  if (canRead && supplierLocation().rowId) await open(supplierLocation().rowId);
  return host;
}
