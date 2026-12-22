// The API supplies a rounded decimal string. Avoid converting money to a JS float.
export function offer(data,t) {
  if(!data) return '';
  const {price_uah,availability}=data;
  let price=t('Ціна уточнюється','Цена уточняется');
  if(price_uah) {
    const [whole,cents]=price_uah.split('.');
    price=BigInt(whole).toLocaleString('uk-UA')+','+cents+' грн';
  }
  const labels={
    in_stock:t('Є в наявності','Есть в наличии'),
    low:t('2 шт. або менше','2 шт. или менее'),
    out_of_stock:t('Немає в наявності','Нет в наличии'),
    unknown:t('Наявність уточнюється','Наличие уточняется'),
  };
  return `<div class="offer"><b>${price}</b><div class="availability ${availability}">${labels[availability]}</div></div>`;
}
