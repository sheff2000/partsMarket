'use strict';

async function researchSettings() {
  const config = await api('/api/research/settings');
  const form = el('form', { class: 'research-settings', onSubmit: event => {
    event.preventDefault();
    catalogSubmit(form, async hash => {
      const values = formValues(form);
      await api('/api/research/settings', { method: 'PUT', body: {
        enabled: !!values.enabled, model: values.model, daily_limit: Number(values.daily_limit),
        revision: config.revision, ...(values.key ? { key: values.key } : {}),
      } });
      if (location.hash === hash) await renderPage('Настройки поиска сохранены. Платный запрос не выполнялся.');
    });
  } });
  form.append(el('p', {}, 'Использовано запусков за сегодня: ', config.used, ' из ', config.daily_limit, ' · Время Киева'),
    el('p', { class: 'muted' }, 'OpenAI Responses API с веб-поиском. Запуск из карточки передаёт бренд, основной артикул, язык и задание блока. Запросы оплачиваются по тарифу API.'),
    el('label', { class: 'check' }, el('input', { name: 'enabled', type: 'checkbox', checked: config.enabled, disabled: !config.admin }), 'Включить поиск с ИИ'),
    el('div', { class: 'fields' },
      inputField('Модель OpenAI', 'model', config.model, { required: true, disabled: !config.admin, maxLength: 80 }),
      inputField('Лимит запусков в сутки для всех сотрудников', 'daily_limit', config.daily_limit, { type: 'number', required: true, min: 1, max: 1000, disabled: !config.admin })),
    el('p', { class: 'muted' }, 'На запуск выделено до 4 обращений к поиску и 4 500 выходных токенов. Неудачные запуски учитываются в лимите.'),
    badge(config.configured ? 'Ключ настроен' : 'Ключ не задан', config.configured));
  if (config.admin) {
    if (config.editable_key) form.append(inputField(config.configured ? 'Заменить ключ API (необязательно)' : 'Ключ API', 'key', '',
      { type: 'password', autoComplete: 'new-password', placeholder: 'sk-…', maxLength: 500 }),
      el('p', { class: 'muted' }, 'Ключ сохраняется в закрытом файле сервера. Пустое поле оставляет прежний ключ.'));
    else form.append(el('p', {}, 'Ключ управляется через окружение сервера.'));
    form.append(el('button', { type: 'submit', class: 'primary catalog-write' }, 'Сохранить настройки'));
  } else form.append(el('p', { class: 'muted' }, 'Настройки меняет суперадминистратор.'));
  return section('Поиск с ИИ · OpenAI', form);
}

async function researchPanel(part, actions) {
  const path = '/api/research/parts/' + part.id;
  const host = el('div', { class: 'research-panel' });
  const manage = has('catalog.manage');
  const language = catalogSelect('Язык текста', 'research_language', Object.entries(partLanguages), 'uk');
  const labels = { classification: 'Классификация', text: 'Наименование и описание' };
  const link = catalogLink('Настройки ИИ', '#catalog/research');
  const button = (name, action) => el('button', { type: 'button', onClick: action }, name);
  let page = 1, timer, version = 0;
  function update(next = page) {
    page = next;
    load().catch(error => { if (host.isConnected) notice(errorText(error), 'error'); });
  }
  function renderRun(run) {
    const result = run.result;
    const usable = manage && !run.stale && !run.dismissed_at && run.status === 'completed';
    const state = run.expired ? 'Прерван' : run.status === 'running' ? 'Поиск…' : run.status === 'failed' ? 'Ошибка'
      : run.dismissed_at ? 'Отклонено' : run.stale ? 'Бренд или артикул изменился' : 'Предложение ИИ';
    const info = el('details', { class: 'research-run', open: !run.dismissed_at && !run.stale && run.status !== 'failed' },
      el('summary', {}, labels[run.block], ' · ', partLanguages[run.language], ' · ', state, ' · ', date(run.started_at)),
      el('p', { class: 'help' }, run.author, ' · ', run.brand, ' ', run.number, ' · ', run.model,
        run.usage ? ' · Поиск: ' + run.usage.web_calls + ' · Токены (вход / выход): ' + (run.usage.input_tokens ?? '—') + ' / ' + (run.usage.output_tokens ?? '—') : ''),
      run.error ? el('p', { class: 'notice error' }, run.error) : null);
    if (!result) return info;
    if (result.uncertainty) info.append(el('p', { class: 'notice' }, result.uncertainty));
    if (run.block === 'text') {
      info.append(el('strong', {}, result.name), el('p', {}, result.aliases.join(' · ')), el('p', {}, result.short_description),
        el('p', { class: 'content-copy' }, result.description));
      if (usable) info.append(button('Открыть черновик текста', () => actions.text(run.language,
        { ...result, urls: result.sources.map(s => s.url) })));
    } else {
      const proposal = (kind, path) => el('div', { class: 'tax-row' }, el('strong', {}, path.join(' / ')),
        usable ? button(kind === 'types' ? 'Выбрать или создать тип' : 'Выбрать или создать категорию',
          () => actions.classification(kind, path)) : null);
      if (result.part_type) info.append(proposal('types', [result.part_type]));
      for (const path of result.category_paths) info.append(proposal('categories', path));
      if (usable) info.append(el('p', { class: 'help' }, 'Для нового пути создавайте по одному уровню. Повторите выбор до нужной подкатегории. Проверьте выбор перед сохранением.'));
    }
    info.append(el('h3', {}, 'Источники поиска'));
    for (const source of result.sources) info.append(el('div', { class: 'research-source' },
      sourceLink(source), el('div', {}, source.original_name), el('p', {}, source.findings),
      usable ? button('Сверить и добавить источник', () => actions.source(source)) : null));
    if (usable) info.append(button('Отклонить предложение', event => {
      if (!confirm('Отклонить предложение? История и сохранённые вручную данные останутся.')) return;
      catalogSubmit(event.currentTarget, async () => {
        await api(path + '/' + run.id + '/dismiss', { method: 'POST', body: {} });
        await load();
      });
    }));
    return info;
  }
  async function load() {
    clearTimeout(timer);
    const request = ++version;
    const [config, data] = await Promise.all([api('/api/research/settings'), api(path + '?page=' + page)]);
    if (request !== version) return;
    const running = data.runs.filter(r => r.status === 'running' && !r.expired);
    function start(block) {
      const b = button(block === 'text' ? 'Найти название и описание' : 'Подобрать тип и категории', () => {
        const lang = block === 'text' ? language.querySelector('select').value : 'ru';
        const number = part.numbers.find(n => n.is_primary).number;
        if (!confirm('Запустить платный веб-поиск OpenAI для ' + part.brand_name + ' ' + number + '?\n' +
          labels[block] + ' · ' + partLanguages[lang] + ' · ' + config.model)) return;
        catalogSubmit(b, async () => {
          await api(path, { method: 'POST', body: { block, language: lang, settings_revision: config.revision,
            part_revision: part.revision, brand_revision: part.brand_revision } });
          page = 1;
          await load();
        });
      });
      b.disabled = !config.enabled || !config.configured || config.used >= config.daily_limit || running.some(r => r.block === block);
      return b;
    }
    const controls = el('div', { class: 'research-controls' }, language, start('text'), start('classification'));
    host.replaceChildren(el('p', { class: 'muted' }, !config.enabled || !config.configured
      ? 'Поиск выключен. Для запуска суперадминистратор должен настроить ключ и включить поиск.'
      : config.model + ' · Запуски за сегодня: ' + config.used + ' из ' + config.daily_limit + '. Результаты требуют ручной проверки.'),
      ...(manage ? [controls] : []),
      ...data.runs.map((r, i) => { const item = renderRun(r); if (i > 0 && r.status !== 'running') item.open = false; return item; }),
      el('div', { class: 'actions' }, page > 1 ? button('Новее', () => update(page - 1)) : null,
        data.more ? button('Старее', () => update(page + 1)) : null, data.runs.length ? button('Обновить историю', () => update()) : null));
    if (running.length) timer = setTimeout(() => { if (host.isConnected) update(); }, 3000);
  }
  try { await load(); } catch { host.append(el('p', {}, 'История поиска временно недоступна.'), button('Повторить', () => update())); }
  return section('Поиск с ИИ', host, link);
}
