export const models = [
  { id: 'gpt-5.4-mini', name: 'GPT-5.4 mini', provider: 'openai', hint: 'Экономичный вариант для типовых деталей. Если номера похожи или источники расходятся, сравните с более сильной моделью.' },
  { id: 'gpt-6-luna', name: 'GPT-6 Luna', provider: 'openai', hint: 'Для больших списков и простых классификаций. Меньше возможностей для сложного анализа, чем у Astra.' },
  { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', provider: 'openai', hint: 'Баланс качества и затрат для повседневных описаний. Для спорной идентификации лучше попробовать Astra.' },
  { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', provider: 'openai', hint: 'Для сложных номеров и противоречивых источников. Обычно дороже экономичных моделей, ответ может занять больше времени.' },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', provider: 'anthropic', hint: 'Быстрая обработка однотипных позиций. Для сопоставления сложных источников предпочтительнее Sonnet или Opus.' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', provider: 'anthropic', hint: 'Универсальный вариант для поиска и редактирования. Выше затраты, чем у Haiku.' },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', provider: 'anthropic', hint: 'Для подробной сверки и неоднозначных описаний. Более затратный вариант для массовой работы.' },
] as const;
export function providerOf(id: string) {
  return models.find(model => model.id === id)?.provider;
}
