'use strict';

const root = document.getElementById('app');
let identity = null;
let csrfToken = '';
let currentPage = '';
let pageVersion = 0;
const linkToken = location.pathname.replace(/\/$/, '') === '/admin/login-link'
  ? new URLSearchParams(location.hash.slice(1)).get('token') : null;
if (linkToken) history.replaceState(null, '', location.pathname);

const routes = [
  ['home', 'Обзор', null, 'Начальная страница и доступные разделы.'],
  ['users', 'Пользователи', 'staff.users.manage', 'Профили сотрудников, состояние и пароли.'],
  ['groups', 'Группы и доступ', 'staff.groups.manage', 'Состав групп и разрешения системы.'],
  ['suppliers', 'Поставщики и прайсы', 'suppliers.read', 'Источники поставщиков, загрузки и черновой ассортимент.'],
  ['catalog', 'Каталог запчастей', 'catalog.read', 'Бренды, запчасти, основные артикулы и варианты записи.'],
  ['configuration', 'Конфигурация', ['configuration.manage','storefront.read','storefront.manage'], 'Настройки магазина и публичной витрины.'],
  ['sessions', 'Сессии и ссылки', 'staff.sessions.manage', 'Активность, отзыв доступа и одноразовые ссылки.'],
  ['audit', 'Журнал действий', 'staff.audit.read', 'История входов и административных изменений.'],
];
const permissionLabels = {
  'admin.access': 'Вход в админку',
  'staff.users.manage': 'Управление пользователями',
  'staff.groups.manage': 'Управление группами и доступом',
  'staff.sessions.manage': 'Управление сессиями и ссылками',
  'staff.audit.read': 'Чтение журнала',
  'suppliers.read': 'Просмотр поставщиков и прайсов',
  'suppliers.manage': 'Управление поставщиками и источниками',
  'suppliers.import': 'Загрузка и сохранение позиций прайсов',
  'catalog.read': 'Просмотр каталога запчастей',
  'catalog.manage': 'Создание и редактирование каталога запчастей',
  'configuration.manage': 'Управление курсом и лимитом поиска с ИИ',
  'storefront.read': 'Просмотр настроек фронта',
  'storefront.manage': 'Просмотр и изменение настроек фронта',
};
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of children.flat(Infinity)) {
    if (child != null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}
const has = (permission) => identity?.permissions?.includes(permission);
const canOpen = ([,,permission]) => !permission || (Array.isArray(permission) ? permission.some(has) : has(permission));
const superAdmin = () => Boolean(identity?.superAdmin);
const date = (value) => value ? new Date(value).toLocaleString('ru-RU') : '—';
const shortId = (value) => value ? String(value).slice(0, 8) : '—';
const errorText = (error) => error?.message || 'Не удалось выполнить запрос.';
function notice(message, kind = '') {
  const target = document.getElementById('notice');
  if (target) { target.className = `notice ${kind}`; target.textContent = message; target.focus(); }
}
async function api(path, options = {}) {
  const headers = { Accept: 'application/json', ...options.headers };
  const file=options.body instanceof File;
  if (options.body !== undefined) headers['Content-Type'] = file?'application/octet-stream':'application/json';
  if (options.method && options.method !== 'GET') headers['X-CSRF-Token'] = csrfToken;
  const response = await fetch(path, { ...options, headers, credentials: 'same-origin', cache: 'no-store',
    body: file?options.body:options.body === undefined ? undefined : JSON.stringify(options.body) });
  const data = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (data.csrfToken) csrfToken = data.csrfToken;
  if (!response.ok) {
    if (response.status === 401 && identity) { identity = null; renderLogin('Сессия завершена. Войдите снова.'); }
    const error = new Error(typeof data.error === 'string' ? data.error : data.message || 'Запрос не выполнен. Проверьте данные и права доступа.');
    error.status = response.status;
    throw error;
  }
  return data;
}
async function submit(form, action) {
  const buttons = [...form.querySelectorAll('button[type=submit]')];
  buttons.forEach((button) => { button.disabled = true; });
  try { await action(); } catch (error) { notice(errorText(error), 'error'); }
  finally { buttons.forEach((button) => { button.disabled = false; }); }
}
function inputField(label, name, value = '', options = {}) {
  const input = el(options.tag || 'input', { name, id: `field-${name}`, value: value ?? '', ...options });
  return el('div', { class: 'field' }, el('label', { htmlFor: input.id }, label), input);
}
function formValues(form) { return Object.fromEntries(new FormData(form)); }
function checks(name, items, selected = [], disabled = false) {
  const ids = selected.map((item) => typeof item === 'object' ? item.id || item.code : item);
  return el('div', { class: 'checklist' }, items.map((item) => {
    const value = item.id || item.code;
    return el('label', { class: 'check' }, el('input', { type: 'checkbox', name, value, checked: ids.includes(value), disabled: disabled || Boolean(item.disabled) }),
      item.label || item.name || item.display_name || item.login || value);
  }));
}
function selected(form, name) { return new FormData(form).getAll(name); }
function table(headers, rows) {
  if (!rows.length) return el('p', { class: 'empty' }, 'Записей пока нет.');
  return el('div', { class: 'table-scroll' }, el('table', {},
    el('thead', {}, el('tr', {}, headers.map((header) => el('th', { scope: 'col' }, header)))),
    el('tbody', {}, rows.map((row) => el('tr', {}, row.map((cell) => el('td', {}, cell)))))));
}
function badge(text, active = false, disabled = false) { return el('span', { class: `badge${active ? ' active' : ''}${disabled ? ' disabled' : ''}` }, text); }
function personLabel(person) { return person ? `${person.display_name || person.login}${person.login && person.display_name ? ` (${person.login})` : ''}` : '—'; }
function userName(id, users = []) { return personLabel(users.find((user) => user.id === id)) === '—' ? shortId(id) : personLabel(users.find((user) => user.id === id)); }
function section(title, content, extra) { return el('section', { class: 'panel' }, el('div', { class: 'toolbar' }, el('h2', {}, title), extra), content); }
function heading(title, description) { return el('div', { class: 'intro' }, el('h1', {}, title), el('p', { class: 'muted' }, description)); }
function shell() {
  root.replaceChildren(el('header', {}, el('div', { class: 'brand' }, 'partsMarket', el('small', {}, 'Локальная админ-панель')),
    el('div', { class: 'identity' }, el('span', {}, identity.user.display_name || identity.user.login), adminTheme.button(), el('button', { type: 'button', onClick: async () => {
      try { await api('/api/auth/logout', { method: 'POST', body: {} }); identity = null; location.hash = ''; await loadCsrf(); renderLogin(); }
      catch (error) { notice(errorText(error), 'error'); }
    } }, 'Выйти'))),
    el('div', { class: 'layout' }, el('nav', { 'aria-label': 'Разделы админ-панели' }, routes.filter(canOpen).map(([key, title]) =>
      el('a', { href: `#${key}`, class: currentPage === key ? 'active' : '' }, title)), currentPage === 'suppliers' ? el('div', { id: 'supplier-sidebar', class: 'supplier-sidebar' }) : null),
    el('main', { id: 'main' }, el('div', { id: 'notice', class: 'notice', role: 'status', tabIndex: -1 }), el('div', { id: 'content' }))));
}
async function loadCsrf() { const data = await api('/api/auth/csrf'); csrfToken = data.csrfToken; }
function authFrame(title, body, message = '') {
  root.replaceChildren(el('main', { class: 'auth' }, el('div', { class: 'auth-heading' }, el('div', { class: 'brand' }, 'partsMarket'), adminTheme.button()),
    el('p', { class: 'muted' }, 'Вход для сотрудников'), el('section', { class: 'panel' }, el('h1', {}, title),
      el('div', { id: 'notice', class: `notice${message ? ' error' : ''}`, role: 'status', tabIndex: -1 }, message), body),
    el('p', { class: 'help' }, 'Доступ предоставляется через группы персонала. Покупатели используют отдельный контур.')));
}
function renderLogin(message = '') {
  const form = el('form', { onSubmit: (event) => { event.preventDefault(); submit(form, async () => {
    const values = formValues(form);
    await api('/api/auth/login', { method: 'POST', body: values });
    form.reset(); identity = await api('/api/auth/me'); csrfToken = identity.csrfToken || csrfToken;
    if (location.pathname !== '/admin/') history.replaceState(null, '', '/admin/');
    await renderPage();
  }); } }, inputField('Логин', 'login', '', { required: true, autoComplete: 'username', maxLength: 100 }),
  inputField('Пароль', 'password', '', { type: 'password', required: true, autoComplete: 'current-password', maxLength: 128 }),
  el('button', { type: 'submit', class: 'primary' }, 'Войти'));
  authFrame('Вход в админ-панель', form, message);
}
function renderLink() {
  const form = el('form', { onSubmit: (event) => { event.preventDefault(); submit(form, async () => {
    await api('/api/auth/link', { method: 'POST', body: { token: linkToken } });
    identity = await api('/api/auth/me'); csrfToken = identity.csrfToken || csrfToken;
    history.replaceState(null, '', '/admin/'); await renderPage();
  }); } }, el('p', {}, 'Подтвердите вход по одноразовой ссылке. Ссылка действует ограниченное время и может быть использована один раз.'),
  el('button', { type: 'submit', class: 'primary' }, 'Подтвердить вход'), el('p', { class: 'help' }, el('a', { href: '/admin/' }, 'Войти с паролем')));
  authFrame('Одноразовый вход', form);
}
async function renderPage(successMessage = '') {
  if (!identity) return renderLogin();
  currentPage = (location.hash.slice(1) || 'home').split('/')[0].split('?')[0];
  const route = routes.find((item) => item[0] === currentPage);
  const version = ++pageVersion;
  shell();
  const content = document.getElementById('content');
  if (!route || !canOpen(route)) {
    content.append(heading('Раздел недоступен', 'У вашей учётной записи нет разрешения для этого раздела.')); return;
  }
  if ((currentPage !== 'suppliers' || !supplierLocation().supplierId) && (currentPage !== 'catalog' || !catalogLocation().id)) content.append(heading(route[1], route[3]));
  const body = el('div', {}, el('p', { class: 'muted' }, 'Загрузка…')); content.append(body);
  if (successMessage) notice(successMessage, 'success');
  try {
    const result = await ({ home: homePage, users: usersPage, groups: groupsPage, sessions: sessionsPage, audit: auditPage, suppliers: suppliersPage, catalog: catalogPage, configuration: configurationPage })[currentPage]();
    if (version === pageVersion) body.replaceChildren(result);
  } catch (error) { if (version === pageVersion) { body.replaceChildren(); notice(errorText(error), 'error'); } }
}
function homePage() {
  return el('div', {}, section('Добро пожаловать', el('div', {}, el('p', {}, `Вы вошли как ${personLabel(identity.user)}.`),
    el('p', { class: 'muted' }, 'Права проверяются сервером на каждом запросе. Назначения групп применяются к действующей сессии.'),
    superAdmin() ? badge('Суперадминистратор', true) : badge('Сотрудник'))),
  el('div', { class: 'cards' }, routes.filter((route) => route[0] !== 'home' && canOpen(route)).map(([key, title, , text]) =>
    el('a', { class: 'card', href: `#${key}` }, el('strong', {}, title), el('span', { class: 'muted' }, text)))),
  section('Ваши разрешения', el('ul', {}, (identity.permissions || []).map((permission) => el('li', {}, permissionLabels[permission] || permission)))),
  el('footer', {}, 'Последняя активность означает время запроса. Это не достоверный статус присутствия онлайн.'));
}
async function usersPage() {
  const data = await api('/api/users');
  let groups = data.groups || [];
  if (has('staff.groups.manage') && !groups.length) groups = (await api('/api/groups')).groups;
  const editor = el('div');
  const area = el('div', {}, editor);
  function openEditor(user = null) {
    const isOwner = user?.is_super_admin || user?.superAdmin || (user?.groups || []).some((group) => group.code === 'super_admin' || groups.find((g) => g.id === (group.id || group))?.code === 'super_admin');
    const locked = isOwner && !superAdmin();
    const profile = el('form', { onSubmit: (event) => { event.preventDefault(); submit(profile, async () => {
      const values = formValues(profile);
      const body = { login: values.login, display_name: values.display_name, email: values.email || null, phone: values.phone || null };
      if (user) {
        body.status = user.deleted_at ? 'disabled' : values.status;
        if (!user.deleted_at && values.deleted === 'on') body.deleted = true;
      }
      if (values.password) body.password = values.password;
      await api(user ? `/api/users/${user.id}` : '/api/users', { method: user ? 'PATCH' : 'POST', body });
      profile.reset(); await renderPage(user ? 'Профиль сохранён.' : 'Сотрудник создан. Назначьте ему группы доступа.');
    }); } });
    profile.append(el('div', { class: 'fields' },
      inputField('Логин', 'login', user?.login, { required: true, pattern: '[A-Za-z0-9][A-Za-z0-9_.@+\\-]{2,99}', minLength: 3, maxLength: 100, autoComplete: 'off', disabled: locked }),
      inputField('Имя сотрудника', 'display_name', user?.display_name, { required: true, maxLength: 200, disabled: locked }),
      inputField('Электронная почта', 'email', user?.email, { type: 'email', maxLength: 254, disabled: locked }),
      inputField('Телефон', 'phone', user?.phone, { maxLength: 32, disabled: locked }),
      inputField(user ? 'Новый пароль (пусто — сохранить текущий)' : 'Начальный пароль', 'password', '', { type: 'password', autoComplete: 'new-password', required: !user, minLength: 8, maxLength: 128, disabled: locked }),
      el('div', { class: 'field' }, el('label', { htmlFor: 'field-status' }, 'Состояние'), el('select', { id: 'field-status', name: 'status', disabled: locked || !user || Boolean(user?.deleted_at) },
        el('option', { value: 'active', selected: user?.status !== 'disabled' }, 'Активен'), el('option', { value: 'disabled', selected: user?.status === 'disabled' }, 'Заблокирован')))));
    profile.append(el('p', { class: 'help' }, 'Пароль — от 8 до 128 символов. Смена пароля и состояния отзывает действующие сессии и ссылки входа.'));
    if (user) profile.append(el('fieldset', {}, el('legend', {}, 'Деактивация'),
      el('label', { class: 'check' }, el('input', { type: 'checkbox', name: 'deleted', checked: Boolean(user.deleted_at), disabled: locked || Boolean(user.deleted_at) }), 'Деактивировать с сохранением истории'),
      el('p', { class: 'help' }, 'Деактивация сохраняет историю и блокирует вход. Восстановление деактивированного профиля не предусмотрено.')));
    profile.append(el('div', { class: 'actions' }, el('button', { type: 'submit', class: 'primary', disabled: locked }, user ? 'Сохранить профиль' : 'Создать сотрудника'),
      el('button', { type: 'button', onClick: () => editor.replaceChildren() }, 'Закрыть')));
    const block = el('section', { class: 'panel editor' }, el('h2', {}, user ? `Профиль: ${user.login}` : 'Новый сотрудник'), locked ? el('div', { class: 'notice' }, 'Защищённым сотрудником управляет только суперадминистратор.') : null, profile);
    if (user && has('staff.groups.manage')) {
      const groupForm = el('form', { onSubmit: (event) => { event.preventDefault(); submit(groupForm, async () => {
        await api(`/api/users/${user.id}/groups`, { method: 'PUT', body: { groupIds: selected(groupForm, 'groups') } });
        await renderPage('Группы сотрудника сохранены.');
      }); } }, el('fieldset', {}, el('legend', {}, 'Группы доступа'),
        checks('groups', groups.map((group) => ({ ...group, label: `${group.name} (${group.code})`, disabled: group.is_system && !superAdmin() })), user.groups || user.group_ids || [], user.id === identity.user.id || locked),
        el('p', { class: 'help' }, 'Сервер защищает последнего владельца и запрещает повышение собственных привилегий.')),
        el('button', { type: 'submit', disabled: user.id === identity.user.id || locked }, 'Сохранить группы'));
      block.append(groupForm);
    }
    editor.replaceChildren(block); block.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  area.append(section('Сотрудники', table(['Сотрудник', 'Контакты', 'Состояние', 'Группы', ''], (data.users || []).map((user) => [
    el('div', {}, el('strong', {}, user.display_name), el('div', { class: 'muted' }, user.login)),
    el('div', {}, user.email || '—', el('div', { class: 'muted' }, user.phone || '')),
    badge(user.deleted_at ? 'Деактивирован' : user.status === 'active' ? 'Активен' : 'Заблокирован', user.status === 'active' && !user.deleted_at, user.status !== 'active' || Boolean(user.deleted_at)),
    (user.groups || user.group_ids || []).map((group) => typeof group === 'object' ? group.name || group.code : groups.find((g) => g.id === group)?.name || shortId(group)).join(', ') || '—',
    el('button', { type: 'button', onClick: () => openEditor(user) }, 'Открыть'),
  ])), el('button', { type: 'button', class: 'primary', onClick: () => openEditor() }, 'Добавить сотрудника')));
  return area;
}
async function groupsPage() {
  const data = await api('/api/groups');
  const editor = el('div'); const area = el('div', {}, editor);
  function openEditor(group = null) {
    const system = Boolean(group?.is_system);
    const ownGroup = (group?.members || []).some((member) => (member.id || member) === identity.user.id);
    const readOnly = system || ownGroup;
    const form = el('form', { onSubmit: (event) => { event.preventDefault(); submit(form, async () => {
      const values = formValues(form);
      const body = { name: values.name, description: values.description || '', permissions: selected(form, 'permissions'), memberIds: selected(form, 'members') };
      if (!group) body.code = values.code;
            await api(group ? `/api/groups/${group.id}` : '/api/groups', { method: group ? 'PATCH' : 'POST', body });
      await renderPage('Группа сохранена.');
    }); } });
    form.append(el('div', { class: 'fields' },
      inputField('Стабильный код', 'code', group?.code, { required: true, minLength: 2, maxLength: 64, pattern: '[a-z][a-z0-9_]{1,63}', disabled: Boolean(group) }),
      inputField('Название', 'name', group?.name, { required: true, maxLength: 150, disabled: readOnly })),
      inputField('Описание', 'description', group?.description, { tag: 'textarea', maxLength: 2000, disabled: readOnly }));
    const permissions = (data.permissions || []).map((permission) => ({ ...permission,
      disabled:permission.code==='configuration.manage' && !['administrators','super_admin'].includes(group?.code),label: `${permissionLabels[permission.code] || permission.name} — ${permission.code}` }));
    form.append(el('div', { class: 'split' }, el('fieldset', {}, el('legend', {}, 'Разрешения'), checks('permissions', permissions, group?.permissions || [], readOnly)),
      el('fieldset', {}, el('legend', {}, 'Участники'), checks('members', (data.users || []).map((user) => ({ ...user, label: `${personLabel(user)}${user.deleted_at || user.status === 'disabled' ? ' · неактивен' : ''}`, disabled: user.id === identity.user.id })), group?.members || [], readOnly))));
    if (system) form.append(el('p', { class: 'help' }, 'Системная группа защищена. Её код, название и разрешения неизменны. Состав меняется через группы в профиле сотрудника.'));
    else if (ownGroup) form.append(el('p', { class: 'help' }, 'Вы состоите в этой группе. Изменять свою группу нельзя; обратитесь к другому уполномоченному сотруднику.'));
    else form.append(el('p', { class: 'help' }, 'Изменения прав применяются к действующим сессиям. Повышение собственных привилегий запрещено сервером.'));
    form.append(el('div', { class: 'actions' }, el('button', { type: 'submit', class: 'primary', disabled: readOnly }, 'Сохранить группу'),
      el('button', { type: 'button', onClick: () => editor.replaceChildren() }, 'Закрыть')));
    const block = el('section', { class: 'panel editor' }, el('h2', {}, group ? `Группа: ${group.name}` : 'Новая группа'), form);
    editor.replaceChildren(block); block.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  const permissions = data.permissions || [];
  area.append(section('Матрица доступа', table(['Группа', 'Участники', ...permissions.map((permission) => permissionLabels[permission.code] || permission.name), ''],
    (data.groups || []).map((group) => [el('div', {}, el('strong', {}, group.name), el('div', { class: 'muted' }, group.code), group.is_system ? badge('Системная') : null),
      String((group.members || []).length), ...permissions.map((permission) => (group.permissions || []).some((p) => (p.code || p) === permission.code) ? '✓' : '—'),
      el('button', { type: 'button', onClick: () => openEditor(group) }, 'Открыть')])),
    el('button', { type: 'button', class: 'primary', onClick: () => openEditor() }, 'Создать группу')));
  return area;
}
function credentialState(item, link = false) {
  if (item.revoked_at) return badge('Отозвана', false, true);
  if (link && item.consumed_at) return badge('Использована');
  if (new Date(item.expires_at).getTime() <= Date.now() || (item.absolute_expires_at && new Date(item.absolute_expires_at).getTime() <= Date.now())) return badge('Истекла');
  return badge('Активна', true);
}
async function sessionsPage() {
  const data = await api('/api/sessions'); const users = data.users || [];
  const area = el('div'); const secret = el('div');
  async function revoke(kind, id) {
    if (!confirm(`Отозвать ${kind === 'sessions' ? 'выбранную сессию' : 'выбранную ссылку'}?`)) return;
    try { await api(`/api/${kind}/${id}/revoke`, { method: 'POST', body: {} }); await renderPage('Доступ отозван.'); }
    catch (error) { notice(errorText(error), 'error'); }
  }
  area.append(el('div', { class: 'notice' }, 'Последняя активность — время запроса к серверу, а не подтверждение присутствия человека онлайн.'));
  area.append(section('Сессии', table(['Сотрудник / вход', 'Создана / автор', 'Последний запрос', 'Срок / абсолютный предел', 'Состояние', ''], (data.sessions || []).map((session) => [
    el('div', {}, session.user_login || userName(session.user_id, users), el('div', { class: 'muted' }, session.login_method === 'login_link' ? 'По одноразовой ссылке' : 'По паролю'), el('div', { class: 'id' }, shortId(session.id))),
    el('div', {}, date(session.created_at), el('div', { class: 'muted' }, session.issued_by_login || (session.issued_by ? userName(session.issued_by, users) : 'Самостоятельный вход'))),
    date(session.last_seen_at), el('div', {}, date(session.expires_at), el('div', { class: 'muted' }, date(session.absolute_expires_at))),
    credentialState(session), session.revoked_at ? '—' : el('button', { type: 'button', class: 'danger', onClick: () => revoke('sessions', session.id) }, 'Отозвать'),
  ]))));
  if (superAdmin()) {
    const form = el('form', { onSubmit: (event) => { event.preventDefault(); submit(form, async () => {
      const result = await api('/api/links', { method: 'POST', body: { userId: formValues(form).userId } });
      const url = new URL(result.url, location.origin).href;
      secret.replaceChildren(el('section', { class: 'panel' }, el('h3', {}, 'Ссылка выдана — сохраните сейчас'),
        el('p', {}, 'Секрет показывается только в этой выдаче. После обновления страницы восстановить его нельзя.'),
        el('div', { class: 'secret' }, url), el('p', { class: 'help' }, `Действует до ${date(result.expiresAt || result.expires_at)}. Открытие требует подтверждения входа.`),
        el('button', { type: 'button', onClick: () => secret.replaceChildren() }, 'Скрыть секрет')));
      notice('Одноразовая ссылка выдана. Список обновится при обновлении раздела.', 'success');
    }); } }, el('div', { class: 'field' }, el('label', { htmlFor: 'link-user' }, 'Сотрудник'),
      el('select', { id: 'link-user', name: 'userId', required: true }, el('option', { value: '' }, 'Выберите сотрудника'),
        users.filter((user) => user.status === 'active' && !user.deleted_at).map((user) => el('option', { value: user.id }, personLabel(user))))),
      el('button', { type: 'submit', class: 'primary' }, 'Выдать одноразовую ссылку'));
    area.append(section('Выдать ссылку входа', form), secret);
  } else area.append(el('p', { class: 'muted' }, 'Выдавать ссылки входа за сотрудников может только суперадминистратор.'));
  area.append(section('Одноразовые ссылки', table(['Сотрудник', 'Автор выдачи', 'Создана', 'Действует до', 'Состояние / использована', ''], (data.links || []).map((link) => [
    el('div', {}, link.user_login || userName(link.user_id, users), el('div', { class: 'id' }, shortId(link.id))),
    link.issued_by_login || userName(link.issued_by, users), date(link.created_at), date(link.expires_at),
    el('div', {}, credentialState(link, true), link.consumed_at ? el('div', { class: 'muted' }, date(link.consumed_at)) : null),
    link.revoked_at || link.consumed_at ? '—' : el('button', { type: 'button', class: 'danger', onClick: () => revoke('links', link.id) }, 'Отозвать'),
  ])), el('button', { type: 'button', onClick: () => renderPage() }, 'Обновить')));
  return area;
}
async function auditPage() {
  const data = await api('/api/audit');
  return section('Последние события (до 500)', table(['Время', 'Автор', 'Событие', 'Цель', 'Результат', 'Детали'], (data.events || []).map((event) => [
    date(event.occurred_at), event.actor_login || event.actor_user_login || shortId(event.actor_user_id),
    event.event_code, el('div', {}, event.target_login || event.resource_type || '—', el('div', { class: 'id' }, event.resource_id || '')),
    badge(event.outcome === 'success' ? 'Успех' : event.outcome === 'denied' ? 'Отказ' : 'Ошибка', event.outcome === 'success', event.outcome !== 'success'),
    el('div', { class: 'details' }, JSON.stringify(event.details || {})),
  ])), el('button', { type: 'button', onClick: () => renderPage() }, 'Обновить'));
}
window.addEventListener('hashchange', () => { if (identity) renderPage(); });
(async () => {
  try {
    await loadCsrf();
    if (linkToken) return renderLink();
    try { identity = await api('/api/auth/me'); csrfToken = identity.csrfToken || csrfToken; }
    catch (error) { if (error.status !== 401) throw error; }
    if (identity) await renderPage(); else renderLogin();
  } catch (error) { renderLogin(errorText(error)); }
})();
