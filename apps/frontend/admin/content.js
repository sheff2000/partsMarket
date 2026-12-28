'use strict';

const partLanguages = { ru: 'Русский', uk: 'Українська' };
function sourceLink(source) {
  return el('a', { href: source.url, target: '_blank', rel: 'noopener noreferrer' }, source.source_name, ' ↗');
}
async function partContentBlock(part, actions, requestedLanguage) {
  const endpoint = '/api/content/parts/' + part.id;
  const basis = { part_revision: part.revision, brand_revision: part.brand_revision };
  const manage = has('catalog.manage');
  let data = await api(endpoint);
  const host = el('div', { class: 'part-content' });
  const status = el('p', { role:'status',class:'pm-feedback' });
  const byLanguage = key => data.texts.find(t => t.language === key);
  function generatedReferences() {
    const generated=data.generated;
    return generated?.source_refs?.length ? generated.source_refs
      : generated?.source_id ? [{id:generated.source_id,revision:generated.source_revision}] : [];
  }
  function generatedHeading(generated) {
    if(!generated.active)return 'Автоматический вариант · сейчас скрыт';
    return part.deferred_at?'Автоописание · карточка скрыта на витрине':'Описание на витрине · автоматически';
  }
  actions.refreshDeferral=()=>{
    const summary=host.querySelector('.pm-generated-copy>summary');
    if(summary&&data.generated)summary.textContent=generatedHeading(data.generated);
  };
  actions.identityText=key=>data.generated?.active && data.generated[key]?
    {...data.generated[key],generated:true,sources:generatedReferences()}:
    byLanguage(key);
  const pending = data.texts.filter(t => partLanguages[t.language] && t.status !== 'reviewed')
    .sort((a,b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  let lang = Object.hasOwn(partLanguages,requestedLanguage) ? requestedLanguage
    : pending[0]?.language || (byLanguage('ru') || !byLanguage('uk') ? 'ru' : 'uk');
  const button = (label, onClick, extra = {}) => el('button',{ type:'button', onClick, ...extra },label);
  function mark(event) { event.currentTarget.dataset.dirty = 'true'; }
  const dirty = () => !!host.querySelector('[data-dirty]');
  function clearToSwitch() { return !dirty() || confirm('Отменить несохранённые изменения в редакторе?'); }
  function checkDescriptions() {
    if(dirty() || host.querySelector('.pm-source-form')) {
      notice('Сначала сохраните или закройте открытую правку.','error');
      return;
    }
    descriptionDecision(host,[part],async message=>{
      data=await api(endpoint);
      status.textContent=message;
      render();
    });
  }
  function generatedDescription(row) {
    const generated=data.generated;
    const copy=generated?.[lang];
    if(!copy) return null;
    return el('details',{class:'pm-generated-copy',open:generated.active},
      el('summary',{},generatedHeading(generated)),
      generated.mode==='research'?el('p',{class:'help'},'Сформировано по подтверждённым сведениям исследования этой запчасти.'):null,
      descriptionText(copy,lang),
      manage && generated.active?el('div',{class:'actions'},
        button('В ручной редактор',()=>{
          if(!clearToSwitch()) return;
          const refs=generatedReferences();
          const sources=data.sources.filter(s=>refs.some(r=>r.id===s.id&&r.revision===s.revision));
          render({...copy,aliases:row?.aliases||[],urls:sources.map(s=>s.url)});
          status.textContent='Автоматический вариант перенесён в редактор. Сохраните или отмените правки.';
          host.querySelector('[name=name]')?.focus();
        })):null);
  }
  function sourceForm(s = {}) {
    const form = el('form', { class:'pm-source-form', onInput:mark,onSubmit:e => {
      e.preventDefault();
      if (host.querySelector('.pm-copy[data-dirty]')) return notice('Сначала сохраните текст как черновик.','error');
      catalogSubmit(form, async () => {
        const values = formValues(form);
        data = await api(endpoint + '/sources' + (s.id ? '/' + s.id : ''), {
          method:s.id ? 'PUT' : 'POST',body:{ ...basis,...values,...(s.id ? { revision:s.revision } : {}) },
        });
        actions.refreshSpecifications?.(); actions.refreshMedia?.(); actions.refreshFitment?.(); actions.refreshRelations?.();
        status.textContent = 'Источник добавлен для проверки. Отметьте его при утверждении текста.';
        render();
      });
    } }, inputField('Название сайта','source_name',s.source_name,{ required:true,maxLength:200,id:'site-'+(s.id||'new') }),
      inputField('Ссылка','url',s.url,{ type:'url',required:true,maxLength:2048,id:'url-'+(s.id||'new') }),
      inputField('Оригинальное название','original_name',s.original_name,{ maxLength:500,id:'orig-'+(s.id||'new') }),
      inputField('Что удалось установить','findings',s.findings,{ tag:'textarea',maxLength:4000,id:'facts-'+(s.id||'new') }),
      el('div',{ class:'actions' },el('button',{ type:'submit',class:'primary catalog-write' },'Сохранить источник'),
        button('Закрыть без сохранения',()=>form.remove())));
    return form;
  }
  actions.reportContent=()=>{
    if(data.generated?.active) {
      actions.report('content',{value:'Готово RU / UA · авто',filled:true,review:null});
      return;
    }
    const texts=data.texts.filter(t=>partLanguages[t.language]);
    const ready=texts.filter(t=>t.status==='reviewed');
    const drafts=texts.filter(t=>t.status==='draft');
    const result=actions.textResult;
    const newer=result && !(Date.parse(byLanguage(result.language)?.updated_at)>=Date.parse(result.finished_at));
    const language=t=>t.language==='ru'?'RU':'UA';
    const value=ready.length===2?'Готово RU и UA':ready.length?'Готово '+language(ready[0]):'Текстов · '+texts.length;
    const draft=drafts.length===2?'Черновики · 2':drafts.length?'Черновик '+language(drafts[0]):null;
    actions.report('content',{value,filled:ready.length>0,
      review:texts.some(t=>t.stale)?'Сверить заново':draft||(newer?'Новый вариант':null)});
  };
  function render(suggestion) {
    actions.reportContent();
    actions.refreshIdentity?.();
    if (host.isConnected && catalogLocation().id === part.id) {
      const params = catalogLocation().params;
      params.set('lang',lang);
      history.replaceState(null,'',catalogPath('parts',part.id,params));
      actions.refreshPartQueue?.();
    }
    const row = byLanguage(lang);
    const value = suggestion || row || {};
    const choices = new Map();
    const autoRefs=data.generated?.active?generatedReferences():[];
    const rail = el('aside',{ class:'pm-sources' },el('h3',{},'Источники · ',data.sources.length),
      el('p',{ class:'muted' },'Ссылки из поиска добавляются сами. Отметьте только те, которые проверили и использовали.'));
    for (const s of data.sources) {
      const blocked = s.stale || s.decision === 'rejected';
      const linked = row?.sources.some(r => r.id === s.id && r.revision === s.revision);
      const check = el('input',{ type:'checkbox', disabled:blocked || !manage,
        checked:!blocked && (suggestion ? suggestion.urls.includes(s.url) : !!linked),
        'aria-label':'Использовать ' + s.source_name,onChange:()=>{
          form.dataset.dirty='true';
          const manual=form.querySelector('.pm-manual-copy');
          if(manual) manual.open=true;
        } });
      choices.set(s.id,check);
      const inAuto=autoRefs.some(r=>r.id===s.id&&r.revision===s.revision);
      const entry = el('article',{},el('div',{ class:'pm-source-head' },check,sourceLink(s)),
        el('div',{ class:'help' },new URL(s.url).hostname,' · ',s.stale ? 'Нужна сверка номера' :
          s.decision === 'accepted' ? 'Проверен' : s.decision === 'rejected' ? 'Отклонён' : 'На проверке',
          inAuto?' · Использован в автоописании':''),
        el('details',{},el('summary',{},s.original_name || 'Сведения'),el('div',{class:'content-copy'},s.findings),
          el('p',{class:'help'},s.run_id ? 'ИИ · ' : '',s.author,' · ',date(s.recorded_at),s.review_note ? ' · '+s.review_note : ''),
          manage ? el('div',{ class:'actions' },button(s.decision==='rejected'?'Исправить и вернуть':'Изменить',()=> {
            if (!rail.querySelector('form')) entry.append(sourceForm(s));
          }), s.decision !== 'rejected' ? button('Отклонить',e => {
            if (dirty()) return notice('Сначала сохраните черновик.','error');
            const reason = prompt('Отклонение затронет все блоки этой запчасти. Ссылку можно будет исправить и вернуть на проверку. Почему источник не подходит?');
            if (reason?.trim()) catalogSubmit(e.currentTarget,async()=>{
              data=await api(endpoint+'/sources/'+s.id+'/review',{method:'POST',body:{...basis,revision:s.revision,decision:'rejected',review_note:reason}});
              actions.refreshSpecifications?.(); actions.refreshMedia?.(); actions.refreshFitment?.(); actions.refreshRelations?.();
              render();
            });
          }) : null) : null));
      rail.append(entry);
    }
    if (manage) rail.append(button('+ Добавить свою ссылку',()=> {
      if (!rail.querySelector('form')) rail.append(sourceForm());
      rail.querySelector('form input').focus();
    }));
    const tabs = el('div',{class:'pm-views'},Object.entries(partLanguages).map(([key,label]) => {
      const text = byLanguage(key);
      const state = data.generated?.active?'Готово (авто)':
        !text ? 'Нет текста' : text.stale ? 'Сверить' : text.reviewed_by ? 'Готово' : 'Черновик';
      return button(label+' · '+state,()=>{ if (lang!==key && clearToSwitch()) {lang=key; status.textContent=''; render();} },
        {class:key===lang?'chosen':''});
    }));
    const form = el('form',{ class:'pm-copy',onInput:mark,onSubmit:event=>{
      event.preventDefault();
      const finish = event.submitter?.value === 'finish';
      const translate = lang === 'ru' && (finish || event.submitter?.value === 'translate');
      const refs = data.sources.filter(s=>choices.get(s.id).checked).map(({id,revision})=>({id,revision}));
      if (finish && (!form.elements.namedItem('name').value.trim() || !form.elements.namedItem('short_description').value.trim()))
        return notice('Для утверждения укажите название и краткое описание.','error');
      if (finish && !refs.length) return notice('Отметьте хотя бы один проверенный источник рядом с текстом.','error');
      if (host.querySelector('.pm-source-form[data-dirty]')) return notice('Сохраните открытую ссылку перед сохранением текста.','error');
      const target = byLanguage('uk');
      const manualWarning=data.generated?.active?
        'После сохранения автоматические описания RU и UA будут сняты с витрины. Для показа ручного текста его нужно утвердить.':'';
      const approval=finish?['Подтвердить текст и отмеченные источники ('+refs.length+')?',manualWarning].filter(Boolean).join(' '):'';
      if(!finish && manualWarning && !confirm(manualWarning)) return;
      if (!translate && approval && !confirm(approval)) return;
      catalogSubmit(form, async () => {
        const values = formValues(form);
        const aliases = values.aliases.split(/\r?\n/).map(a=>a.trim()).filter(Boolean);
        if (aliases.length>50 || aliases.some(a=>a.length>200)) throw new Error('До 50 синонимов по 200 символов.');
        host.inert=true;
        try {
          const choice = translate ? await researchOrder({
            title:finish?'Утвердить и перевести':'Сохранить и перевести',
            detail:part.brand_name+' · '+part.numbers.find(n=>n.is_primary).number+' · На украинский язык',
            translation:true,approval,replace:!!target,
          }) : null;
          if (translate && !choice) return;
          data=await api(endpoint+'/texts/'+lang,{method:'PUT',body:{...basis,...values,aliases,revision:row?.revision||'0',sources:refs,finish}});
          if (finish) { actions.refreshSpecifications?.(); actions.refreshMedia?.(); actions.refreshFitment?.(); actions.refreshRelations?.(); }
          status.textContent=finish?'Текст утверждён.':'Черновик сохранён.';
          render();
          if (choice && !choice.saveOnly) {
            try {
              await actions.start('translation',choice,{ input_revision:byLanguage('ru').revision,target_revision:target?.revision||'0' });
              status.textContent+=' Перевод запущен. Украинский текст появится для проверки.';
            } catch (error) { status.textContent+=' Перевод не запущен. '+errorText(error); }
          }
        } finally { host.inert=false; }
      });
    } });
    const field = (label,key,max,rows) => inputField(label,key,value[key] || '',{ id:'copy-'+key,maxLength:max,readOnly:!manage,
      ...(rows ? {tag:'textarea',rows} : {}) });
    if (suggestion) form.dataset.dirty='true';
    form.append(tabs);
    const generated=generatedDescription(row);
    if(generated) form.append(generated);
    const manual=generated?el('details',{class:'pm-manual-copy',open:!!suggestion||!data.generated.active},
      el('summary',{},'Ручной редактор',row?row.stale?' · Сверить':row.reviewed_by?' · Утверждено':' · Черновик':' · Нет текста')):form;
    if(generated) form.append(manual);
    manual.append(
      row?.stale ? el('p',{ class:'notice' },'Данные изменились. Проверьте текст и выбранные источники.') : '',
      field('Название','name',500),field('Краткое описание','short_description',1000,3),field('Подробное описание','description',6000,8),
      el('details',{},el('summary',{},'Синонимы · ',value.aliases?.length||0),
        inputField('По одному на строку','aliases',value.aliases?.join('\n'),{tag:'textarea',readOnly:!manage})),
      row ? el('p',{ class:'help' },'Изменено ',date(row.updated_at),' · ',row.author,
        row.reviewer ? ' · Проверил '+row.reviewer : '') : '');
    if (manage) {
      const submit = (name,key,primary=false) => el('button',{ class:'catalog-write'+(primary?' primary':''),type:'submit',value:key },name);
      manual.append(el('div',{class:'pm-save'},data.generated?.active?
        el('p',{class:'help'},'Ручное сохранение отменяет показ автоматических описаний RU и UA.'):null,
        el('p',{class:'help'},lang==='ru'
        ? 'Проверьте текст и источники. После утверждения русский текст готов, перевод откроется для проверки.'
        : 'Проверьте перевод и отметьте источники. Утверждение завершает работу над украинским текстом.'),
        el('div',{ class:'actions' },submit('Сохранить черновик','draft'),
          lang==='ru'?submit('Сохранить и перевести','translate'):null,
          submit(lang==='ru'?'Утвердить и перевести':'Утвердить перевод','finish',true))));
    }
    host.replaceChildren(status,el('div',{class:'pm-workspace'},form,rail));
  }
  actions.editLanguage=key=>{
    if(lang===key) return true;
    if(!clearToSwitch()) return false;
    lang=key; status.textContent=''; render();
    return true;
  };
  actions.text=(key,suggestion)=>{
    if (!partLanguages[key] || !clearToSwitch()) return;
    actions.show('content'); lang=key; render(suggestion);
    status.textContent='Предложение открыто для редактирования. Сохраните изменения.';
    host.scrollIntoView({block:'start'});
  };
  actions.reloadContent=async block=>{
    const next=await api(endpoint);
    if (host.inert || dirty() || host.querySelector('.pm-source-form')) {
      status.replaceChildren('Есть новые данные. Ввод оставлен в форме. ',button('Обновить',()=>{if(clearToSwitch()){data=next;render();status.textContent='';}}));
      return;
    }
    data=next;
    if (block==='translation') {lang='uk';status.textContent='Перевод готов к проверке.';}
    if (block==='text') {lang='ru';status.textContent='Источники добавлены. Первое описание сохранено черновиком. Другие варианты доступны в истории.';}
    render();
  };
  render();
  return section('Тексты и проверка',host,manage?button('Проверить описания',checkDescriptions):null);
}
