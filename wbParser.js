import 'dotenv/config';
import fetch from 'node-fetch';
import { pool } from './db.js';
import { isBlockedProduct } from './productFilter.js';

const TOP_N = 30;
const CLOUDFLARE_PROXY = 'https://gf-images.maxgamingbrawlstars.workers.dev';

// ============================================================
// ЗАПРОСЫ ПО КАТЕГОРИЯМ
// (запрос «женские боди» убран: боди целиком отсекаются фильтром productFilter.js — запрос был пустой тратой времени)
// ============================================================
const QUERIES_BY_CAT = {
  winter: [
    'женские зимние пуховики',
    'женские зимние куртки',
    'женские пуховики с капюшоном',
    'женские длинные пуховики',
    'женские шубы из эко меха',
    'женские дубленки',
    'женские парки зимние',
    'женские пальто зимние теплые',
    'женские теплые куртки',
    'женские пуховики оверсайз',
  ],
  top: [
    'женские свитеры',
    'женские топы',
    'женские футболки',
    'женские худи',
    'женские блузки',
    'женские кардиганы',
    'женские рубашки',
    'женские лонгсливы',
    'женские свитшоты',
  ],
  bottom: [
    'женские джинсы',
    'женские брюки',
    'женские шорты',
    'женские леггинсы',
    'женские брюки палаццо',
    'женские джинсы baggy',
    'женские юбки',
  ],
  outerwear: [
    'женские куртки',
    'женские пуховики',
    'женские жилеты',
    'женские шубы',
  ],
  suit: [
    'женские костюмы',
    'женские комплекты',
    'женские костюмы двойки',
    'женские спортивные костюмы',
  ],
  dress: [
    'женские платья',
    'женские сарафаны',
    'женские юбки',
    'женские платья вечерние',
    'женские платья миди',
    'женские платья мини',
  ],
};

// Фильтры (бельё, мужское, обувь и т.д.) — в productFilter.js

// ============================================================
// ХЕЛПЕРЫ
// ============================================================
function basketFor(id) {
  const vol = Math.floor(id / 100000);
  if (vol <= 143) return '01'; if (vol <= 287) return '02'; if (vol <= 431) return '03';
  if (vol <= 719) return '04'; if (vol <= 1007) return '05'; if (vol <= 1061) return '06';
  if (vol <= 1115) return '07'; if (vol <= 1169) return '08'; if (vol <= 1313) return '09';
  if (vol <= 1601) return '10'; if (vol <= 1655) return '11'; if (vol <= 1919) return '12';
  if (vol <= 2045) return '13'; if (vol <= 2189) return '14'; if (vol <= 2405) return '15';
  if (vol <= 2621) return '16'; if (vol <= 2837) return '17'; return '18';
}

function imageUrl(id) {
  return `https://spb-basket-cdn-03.geobasket.ru/vol${Math.floor(id/100000)}/part${Math.floor(id/1000)}/${id}/images/hq/1.webp`;
}
function fallbackUrl(id) {
  return `https://basket-${basketFor(id)}.wbbasket.ru/vol${Math.floor(id/100000)}/part${Math.floor(id/1000)}/${id}/images/big/1.webp`;
}

function formatPrice(p) {
  return p ? `${Math.round(p / 100).toLocaleString('ru-RU')} ₽` : null;
}

function shortenName(name) {
  if (!name) return 'Товар';
  const clean = name.trim();
  if (clean.length <= 150) return clean;
  const cut = clean.slice(0, 150);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 100 ? cut.slice(0, lastSpace) : cut) + '…';
}

export function categorize(name = '', hintCat = 'top') {
  const n = name.toLowerCase();
  if (/(зим|пуховик|шуба|дубленка|парка|снегоступ)/.test(n)) return 'winter';
  if (/(пальто|тренч|плащ|ветровка|бомбер|кожанк|куртк|жилет)/.test(n)) return 'outerwear';
  if (/(костюм|комплект)/.test(n)) return 'suit';
  if (/(платье|сарафан|юбка)/.test(n)) return 'dress';
  if (/(блузка|рубашк|топ|майка|футболка|боди|корсет|водолазк|поло|лонгслив|кроп|бандо|худи|свитер|кардиган|джемпер|кофт)/.test(n)) return 'top';
  if (/(брюк|джинс|штан|лосины|леггинсы|шорт|карго)/.test(n)) return 'bottom';
  return hintCat;
}

const UAS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:122.0) Gecko/20100101 Firefox/122.0',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
];
function headers() {
  return {
    'User-Agent': UAS[Math.floor(Math.random() * UAS.length)],
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
    'Origin': 'https://www.wildberries.ru',
    'Referer': 'https://www.wildberries.ru/',
    'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'cross-site',
  };
}

// ============================================================
// ЗАПРОС К WB ЧЕРЕЗ НЕСКОЛЬКО ENDPOINT'ОВ
// ============================================================
async function tryFetch(url) {
  try {
    const r = await fetch(url, { headers: headers(), signal: AbortSignal.timeout(12000) });
    if (r.ok) {
      const text = await r.text();
      try { return JSON.parse(text); } catch { return null; }
    }
  } catch {}
  try {
    const proxied = `${CLOUDFLARE_PROXY}/?url=${encodeURIComponent(url)}`;
    const r = await fetch(proxied, { headers: headers(), signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    const text = await r.text();
    try { return JSON.parse(text); } catch { return null; }
  } catch { return null; }
}

// Какой из адресов WB сейчас живой — запоминаем, чтобы следующие запросы шли сразу к нему,
// а не перебирали шесть адресов (и прокси) на каждый из ~40 поисков.
const ENDPOINTS = [
  'https://search.wb.ru/exactmatch/ru/common/v13/search',
  'https://search.wb.ru/exactmatch/ru/common/v9/search',
  'https://u-search.wb.ru/exactmatch/ru/common/v13/search',
  'https://u-search.wb.ru/exactmatch/ru/common/v9/search',
  'https://search.wb.ru/exactmatch/ru/common/v5/search',
  'https://search.wb.ru/exactmatch/ru/common/v4/search',
];
let goodEndpoint = null;

async function fetchSearch(query) {
  const params = new URLSearchParams({
    appType: '1', curr: 'rub', dest: '-1257786',
    query, resultset: 'catalog', sort: 'popular', spp: '30',
    suppressSpellcheck: 'false',
  });

  const order = goodEndpoint ? [goodEndpoint, ...ENDPOINTS.filter((e) => e !== goodEndpoint)] : ENDPOINTS;
  for (const base of order) {
    const data = await tryFetch(`${base}?${params}`);
    const products = data?.data?.products || data?.products || [];
    if (products.length) { goodEndpoint = base; return products; }
  }
  goodEndpoint = null;
  throw new Error('Все endpoints WB вернули пустоту (403 или отключены)');
}

// ============================================================
// ПАКЕТНАЯ ЗАПИСЬ: один запрос в базу на весь поиск (было — по запросу на каждый товар)
// ============================================================
export async function upsertProducts(db, rows) {
  if (!rows.length) return { added: 0, updated: 0 };
  const col = (k) => rows.map((r) => r[k]);
  const res = await db.query(
    `INSERT INTO products (wb_id, name, price, category, image_url, fallback_url, is_active, source, description, source_url, updated_at, created_at)
     SELECT t.wb_id, t.name, t.price, t.category, t.image_url, t.fallback_url, TRUE, 'auto', t.name, t.source_url, NOW(), NOW()
     FROM UNNEST($1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[])
          AS t(wb_id, name, price, category, image_url, fallback_url, source_url)
     ON CONFLICT (wb_id) DO UPDATE SET name=EXCLUDED.name, price=EXCLUDED.price, category=EXCLUDED.category,
       image_url=EXCLUDED.image_url, fallback_url=EXCLUDED.fallback_url, source_url=EXCLUDED.source_url, updated_at=NOW()
     RETURNING (xmax = 0) AS inserted`,
    [col('wb_id'), col('name'), col('price'), col('category'), col('image_url'), col('fallback_url'), col('source_url')]);
  const added = res.rows.filter((r) => r.inserted).length;
  return { added, updated: res.rows.length - added };
}

// ============================================================
// ГЛАВНАЯ ФУНКЦИЯ
// ============================================================
export async function refreshCatalog(categoryFilter = 'all') {
  const t0 = Date.now();
  console.log(`[wb] старт (category=${categoryFilter})…`);

  let catsToParse = Object.keys(QUERIES_BY_CAT);
  if (categoryFilter && categoryFilter !== 'all') catsToParse = [categoryFilter];

  let totalAdded = 0, totalUpdated = 0, totalSkipped = 0, successQueries = 0, totalQueries = 0;
  const errors = [];
  const seen = new Set();            // один товар часто попадается в нескольких запросах — пишем его один раз за прогон

  for (const cat of catsToParse) {
    for (const q of QUERIES_BY_CAT[cat] || []) {
      totalQueries++;
      let items = [];
      try {
        items = await fetchSearch(q);
        if (items.length) successQueries++;
      } catch (e) {
        errors.push(`"${q}": ${e.message}`);
        continue;
      }

      const rows = [];
      for (const p of items.slice(0, TOP_N)) {
        const id = Number(p.id);
        if (!id || seen.has(id)) continue;
        const name = p.name || 'Товар';
        if (isBlockedProduct(name)) { totalSkipped++; continue; }   // бельё, мужское, обувь, косметика, детское…
        seen.add(id);
        rows.push({
          wb_id: id,
          name: shortenName(name),
          price: formatPrice(p.salePriceU ?? p.priceU),
          category: categorize(name, cat),
          image_url: imageUrl(id),
          fallback_url: fallbackUrl(id),
          source_url: `https://www.wildberries.ru/catalog/${id}/detail.aspx`,
        });
      }

      try {
        const r = await upsertProducts(pool, rows);
        totalAdded += r.added; totalUpdated += r.updated;
      } catch (e) {
        totalSkipped += rows.length;
        errors.push(`"${q}" (запись в базу): ${e.message}`);
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  console.log(`[wb] ${Date.now() - t0}ms. +${totalAdded} ~${totalUpdated} ⊘${totalSkipped} (ok: ${successQueries}/${totalQueries})`);

  if (successQueries === 0) {
    return {
      added: 0, updated: 0, failed: 0, success: false,
      reason: `WB не отдал ни один товар. Попробуй через VPN или проверь Cloudflare Worker.`,
      errors,
    };
  }
  return { added: totalAdded, updated: totalUpdated, failed: totalSkipped, success: true, errors };
}
