import { fetch } from 'sdk';

// The shared serverless filter mirrors productFilter.js, which lives outside the sandbox.
const START = '(?<![а-яёa-z0-9])';   // начало слова
const END = '(?![а-яёa-z])';          // конец слова

// 🩲 Нижнее бельё и всё «около него»
const UNDERWEAR = new RegExp(START + '(' + [
  'бель[яеёюи]', 'нижн[а-яё]*\\s+бель', 'бельев',
  'трус', 'стринг', 'танга', 'бразилиан', 'слипы' , 'боксер', 'панталон', 'рейтуз', 'кальсон',
  'бюстгальтер', 'бюст', 'лифчик', 'бралет', 'бра' + END, 'топ[\\s-]*бра', 'пуш[\\s-]*ап', 'push[\\s-]*up',
  'боди', 'корсаж', 'утягива', 'корректиру', 'моделирующ', 'грация', 'комбинаци',
  'пеньюар', 'неглиж', 'пижам', 'ночн[а-яё]*\\s*сорочк', 'сорочк[а-яё]*\\s*ночн', 'для\\s+сна', 'халат',
  'термобель', 'термо[\\s-]*(шорт|штан|кальсон|майк|топ)',
  'эротич', 'секси', 'sexy', 'lingerie',
  'чулк', 'колготк', 'гольфы', 'носк', 'гетры',
  'купальник', 'плавк', 'бикини', 'пляжн',
].join('|') + ')', 'i');

// 👨 Мужское
const MALE = new RegExp(START + '(мужск|мужчин|для\\s+парн|для\\s+юнош|для\\s+мальч|male' + END + '|men' + END + '|boy)', 'i');

// 🚫 Остальное, что не одежда для примерки
const OTHER = new RegExp(START + '(' + [
  'ботинк', 'сапог', 'туфл', 'кроссовк', 'балетк', 'шлепан', 'тапочк', 'сандал', 'босоножк', 'лофер', 'мокасин', 'кеды', 'слипон', 'угги', 'валенк',
  'ремень', 'ремн', 'кошел', 'рюкзак', 'клатч', 'сумк' , 'пояс' + END + '(?!.{0,3}(на|для))',
  'косметик', 'парфюм', 'крем' + END, 'маск[аиу]' + END, 'сыворотк', 'помад', 'тушь', 'пудр[аы]' + END,
  'игрушк', 'подушк', 'полотенц', 'постел', 'детск', 'школьн', 'беременн',
  'больших\\s+размеров', 'для\\s+полных',
].join('|') + ')', 'i');

export function isUnderwear(name = '') { return UNDERWEAR.test(String(name)); }
export function isBlockedProduct(name = '') {
  const n = String(name);
  return UNDERWEAR.test(n) || MALE.test(n) || OTHER.test(n);
}

export function isVisible(p) {
  return !!(p?.is_active && p.category && p.category !== 'accessory' && p.name
    && !(p.source === 'auto' ? isBlockedProduct(p.name) : isUnderwear(p.name)));
}

export function productId(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

export function wbNumber(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim().slice(0, 2048);
  const match = text.match(/^([1-9]\d{5,11})$/)
    || text.match(/(?:^|\s)(?:https?:\/\/)?(?:[a-z0-9-]+\.)*(?:wildberries|wb)\.ru\/catalog\/([1-9]\d{5,11})(?!\d)/i)
    || text.match(/[?&]nm=([1-9]\d{5,11})(?!\d)/i)
    || text.match(/(?:^|\s)([1-9]\d{5,11})(?:$|\s)/);
  return match ? Number(match[1]) : null;
}

export function humanPhoto(value) {
  if (typeof value !== 'string' || value.length < 48 || value.length >= 4_000_000) return false;
  const header = value.match(/^data:image\/(jpeg|png|webp);base64,/);
  if (!header) return false;
  const data = value.slice(header[0].length);
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return false;
  if (header[1] === 'jpeg') return data.startsWith('/9j/');
  if (header[1] === 'png') return data.startsWith('iVBORw0KGgo');
  return /^UklGR.{6}XRUJQ/.test(data); // RIFF + length + WEBP
}

// Never fetch a client-supplied link. Resolve only the article number, even
// when a user pasted a full URL or a share message from Wildberries.
function categoryFor(name) {
  if (/зим|пуховик|шуб|дубл[её]нк|парка/i.test(name)) return 'winter';
  if (/пальто|тренч|плащ|ветровк|бомбер|кожанк|куртк|жилет/i.test(name)) return 'outerwear';
  if (/костюм|комплект|комбинезон/i.test(name)) return 'suit';
  if (/плать|сарафан/i.test(name)) return 'dress';
  if (/брюк|джинс|штан|лосин|леггинс|шорт|карго|юбк|кюлот|джоггер/i.test(name)) return 'bottom';
  if (/блуз|рубашк|топ|майк|футболк|водолазк|поло|лонгслив|кроп|бандо|худи|свитер|кардиган|джемпер|кофт|свитшот|жакет|пиджак|толстовк|туник|пуловер/i.test(name)) return 'top';
  return null;
}

function wbImages(wb) {
  const vol = Math.floor(wb / 100000);
  const limits = [143,287,431,719,1007,1061,1115,1169,1313,1601,1655,1919,2045,2189,2405,2621,2837];
  const index = limits.findIndex(v => vol <= v);
  const basket = index < 0 ? '18' : String(index + 1).padStart(2, '0');
  const path = `vol${vol}/part${Math.floor(wb / 1000)}/${wb}`;
  return [
    `https://spb-basket-cdn-03.geobasket.ru/${path}`,
    `https://basket-${basket}.wbbasket.ru/${path}`,
  ];
}

export function garmentPhoto(product) {
  // The regional HQ URL may redirect or time out outside WB. Proxy only public garment images.
  const backup = product.fallback_url;
  if (typeof backup === 'string' && /^https:\/\/basket-\d+\.wbbasket\.ru\/vol\d+\/part\d+\/\d+\/images\/[a-z0-9]+\/\d+\.webp$/i.test(backup)) {
    return 'https://gf-images.maxgamingbrawlstars.workers.dev/?url=' + encodeURIComponent(backup);
  }
  for (const url of [product.image_url, product.fallback_url]) {
    if (typeof url === 'string' && /^https:\/\/(?:[a-z0-9-]+\.)+(?:geobasket|wbbasket|wildberries|wb)\.ru\/[a-z0-9/_.-]+$/i.test(url)) {
      return /\/images\/[a-z0-9]+$/i.test(url) ? url + '/1.webp' : url;
    }
  }
  const wb = wbNumber(product.wb_id);
  return wb ? wbImages(wb)[0] + '/images/hq/1.webp' : null;
}

export async function lookupWb(article) {
  const wb = wbNumber(article);
  if (!wb) return null;
  const [cdn, backup] = wbImages(wb);
  const urls = [
    `https://card.wb.ru/cards/v2/detail?appType=1&curr=rub&dest=-1257786&spp=30&nm=${wb}`,
    `${cdn}/info/ru/card.json`,
    `${backup}/info/ru/card.json`,
  ];
  for (const url of urls) {
    try {
      const r = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!r.ok) continue;
      const data = await r.json();
      const p = data?.data?.products?.[0] || data?.products?.[0] || data;
      if (Number(p?.nm_id ?? p?.id ?? wb) !== wb) continue;
      const name = p?.name || p?.imt_name || p?.subj_name;
      if (typeof name !== 'string' || !name.trim()) continue;
      const full = name + ' ' + (p.subj_name || '');
      const category = categoryFor(full);
      if (!category || isBlockedProduct(full)) return null;
      const price = Number(p.salePriceU || p.sizes?.[0]?.price?.total);
      return {
        wb_id: wb, name: name.trim().slice(0, 150), category,
        price: price > 0 ? Math.round(price / 100) + ' ₽' : null,
        image_url: cdn + '/images/hq/1.webp',
        fallback_url: backup + '/images/big/1.webp',
        description: String(p.description || name).slice(0, 1500),
        source_url: `https://www.wildberries.ru/catalog/${wb}/detail.aspx`,
      };
    } catch { /* Try the next WB metadata source. */ }
  }
  return null;
}
