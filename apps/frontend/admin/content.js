'use strict';

const partLanguages = { uk: 'Українська', ru: 'Русский', en: 'English' };

function sourceLink(source) {
  return el('a', { href: source.url, target: '_blank', rel: 'noopener noreferrer' },
    source.source_name, ' · ', new URL(source.url).hostname, ' ↗');
}

async function partContentBlock(part, actions) {
  const endpoint = '/api/content/parts/' + part.id;
  const basis = { part_revision: part.revision, brand_revision: part.brand_revision };
  const manage = has('catalog.manage');
  let data = await api(endpoint);
  const host = el('div', { class: 'part-content' });
  const overview = el('div'), editor = el('div', { class: 'content-editor' });
  const status = el('div', { role: 'status', class: 'help' });
  const button = (label, action) => el('button', { type: 'button', class: 'catalog-write', onClick: action }, label);
  function close(message = '') {
    editor.replaceChildren();
    status.textContent = message;
    overview.inert = false;
  }
  function open(title, fields, label, submit) {
    if (editor.childElementCount && !confirm('Заменить открытый черновик? Несохранённый ввод будет потерян.')) return;
    const form = el('form', { onSubmit: event => {
      event.preventDefault();
      catalogSubmit(form, async hash => {
        const [path, method, body] = submit(formValues(form), form, event.submitter?.value);
        host.inert = true;
        try {
          data = await api(endpoint + path, { method, body: { ...basis, ...body } });
          if (location.hash === hash) { close('Сохранено.'); render(); }
        } finally { host.inert = false; }
      });
    } }, el('h3', {}, title), fields, el('div', { class: 'actions' },
      el('button', { type: 'submit', class: 'primary catalog-write', value: 'accepted' }, label),
      label === 'Подтвердить сведения' ? el('button', { type: 'submit', class: 'danger catalog-write', value: 'rejected' }, 'Отклонить') : null,
      button('Отмена', () => close())));
    status.textContent = '';
    overview.inert = true;
    editor.replaceChildren(form);
    form.querySelector('input,textarea,button').focus({ preventScroll: true });
    form.scrollIntoView({ block: 'nearest' });
  }
  function editSource(row = {}) {
    open(row.id ? 'Изменить источник' : 'Добавить источник', [
      el('div', { class: 'fields' },
        inputField('Источник', 'source_name', row.source_name, { required: true, maxLength: 200 }),
        inputField('Ссылка на страницу', 'url', row.url, { type: 'url', required: true, maxLength: 2048 })),
      inputField('Название в источнике', 'original_name', row.original_name, { maxLength: 500 }),
      inputField('Найденные сведения', 'findings', row.findings, { tag: 'textarea', rows: 4, maxLength: 4000 }),
      el('p', { class: 'muted' }, 'После сохранения сведения нужно проверить. Изменение источника потребует повторной сверки связанных текстов.'),
    ], 'Сохранить источник', values => [row.id ? '/sources/' + row.id : '/sources', row.id ? 'PUT' : 'POST',
      { ...values, ...(row.id ? { revision: row.revision } : {}) }]);
  }
  function reviewSource(row) {
    open('Проверка сведений', [sourceLink(row), el('p', { class: 'content-copy' }, row.original_name, '\n', row.findings),
      inputField('Комментарий к решению (обязателен при отклонении)', 'review_note', row.review_note, { tag: 'textarea', maxLength: 1000 })],
      'Подтвердить сведения', (values, _form, decision) =>
        ['/sources/' + row.id + '/review', 'POST', { ...values, revision: row.revision, decision }]);
  }
  function editText(language, suggestion) {
    const row = data.texts.find(t => t.language === language);
    const value = suggestion || row || {};
    const sources = data.sources.filter(s => !s.stale && s.decision === 'accepted');
    const checked = sources.filter(s => suggestion ? suggestion.urls.includes(s.url)
      : row?.sources.some(ref => ref.id === s.id && ref.revision === s.revision));
    open('Текст · ' + partLanguages[language], [
      row?.stale ? el('p', { class: 'notice' }, 'Источники изменились. Сверьте текст и заново выберите актуальные сведения.') : null,
      suggestion && row ? el('p', { class: 'notice' }, 'При сохранении этот черновик заменит текущую языковую версию.') : null,
      inputField('Название для каталога', 'name', value.name, { id: 'text-name', maxLength: 500 }),
      inputField('Синонимы, по одному на строку', 'aliases', value.aliases?.join('\n'), { tag: 'textarea', rows: 2 }),
      inputField('Краткое описание', 'short_description', value.short_description, { tag: 'textarea', maxLength: 1000 }),
      inputField('Подробное описание', 'description', value.description, { tag: 'textarea', maxLength: 6000, rows: 5 }),
      el('fieldset', {}, el('legend', {}, 'Подтверждённые источники'), sources.length
        ? checks('source', sources.map(s => ({ id: s.id, label: s.source_name + ' · ' + (s.original_name || s.url) })), checked)
        : 'Пока нет. Черновик можно сохранить без источников.'),
    ], 'Сохранить черновик', (values, form) => {
      const ids = selected(form, 'source');
      const aliases = values.aliases.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      if (aliases.length > 50 || aliases.some(s => s.length > 200)) throw new Error('Допустимо до 50 синонимов по 200 символов.');
      return ['/texts/' + language, 'PUT', { revision: row?.revision || '0', name: values.name, aliases,
        short_description: values.short_description, description: values.description,
        sources: sources.filter(s => ids.includes(s.id)).map(({ id, revision }) => ({ id, revision })) }];
    });
  }
  function copy(row) {
    return el('div', { class: 'content-copy' }, el('strong', {}, row.name), row.aliases.length ? el('p', {}, row.aliases.join(' · ')) : null,
      el('p', {}, row.short_description), row.description ? el('p', {}, row.description) : null,
      data.sources.filter(s => row.sources.some(ref => ref.id === s.id)).map(s => el('div', {}, sourceLink(s))));
  }
  function render() {
    const decisions = { accepted: 'Подтверждено', rejected: 'Отклонено', pending: 'На проверке' };
    const statuses = { reviewed: 'Проверено', draft: 'Черновик', stale: 'Сверить заново' };
    overview.replaceChildren(el('div', { class: 'toolbar' }, el('h3', {}, 'Источники · ', data.sources.length),
      manage ? button('Добавить источник', () => editSource()) : null),
      ...data.sources.map(s => el('article', {},
        el('div', { class: 'toolbar' }, sourceLink(s), badge(s.stale ? 'Другой бренд или артикул' : decisions[s.decision],
          !s.stale && s.decision === 'accepted', s.stale || s.decision === 'rejected')),
        el('strong', {}, s.original_name), el('div', { class: 'content-copy' }, s.findings),
        el('p', { class: 'help' }, s.brand_name, ' · ', s.number, ' · ', s.author, ' · ', date(s.recorded_at)),
        s.reviewer ? el('p', { class: 'help' }, s.reviewer, ' · ', date(s.reviewed_at), ' ', s.review_note) : null,
        manage ? el('div', { class: 'actions' }, button('Изменить источник', () => editSource(s)),
          !s.stale ? button('Проверить сведения', () => reviewSource(s)) : null) : null)),
      el('h3', {}, 'Наименования и описания'),
      ...Object.entries(partLanguages).map(([lang, label]) => {
        const row = data.texts.find(t => t.language === lang);
        return el('article', {}, el('div', { class: 'toolbar' }, el('strong', {}, label),
          row ? badge(statuses[row.status], row.status === 'reviewed', row.stale) : el('span', { class: 'muted' }, 'Нет текста'),
          manage ? button(row ? 'Изменить текст' : 'Добавить текст', () => editText(lang)) : null),
          row ? copy(row) : null,
          row ? el('p', { class: 'help' }, row.author, ' · ', date(row.updated_at),
            row.reviewer ? ' · Проверка ' + row.reviewer + ' · ' + date(row.reviewed_at) : '') : null,
          manage && row?.status === 'draft' ? row.name && row.short_description && row.sources.length
            ? button('Проверить текст', () => open('Проверка · ' + label, [copy(row)], 'Подтвердить текст',
                () => ['/texts/' + lang + '/review', 'POST', { revision: row.revision }]))
            : el('p', { class: 'help' }, 'Для проверки нужны название, краткое описание и подтверждённый источник.') : null);
      }));
  }
  actions.text = editText;
  actions.source = source => {
    const known = data.sources.find(s => s.url === source.url);
    if (known) {
      if (!confirm('Ссылка уже сохранена. Открыть существующие сведения для сверки?')) return;
      editSource(known);
    } else editSource(source);
  };
  host.append(status, overview, editor);
  render();
  return section('Источники и тексты', host);
}
