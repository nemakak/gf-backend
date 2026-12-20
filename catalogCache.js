// ============================================================
// catalogCache.js — быстрый каталог для Style Room
// Кладётся рядом с server.js (папка gf-backend).
//
// Что делает:
//  1) держит весь каталог в памяти и обновляет раз в минуту (в фоне, без ожидания пользователем);
//  2) добавляет индекс в базе;
//  3) подменяет два маршрута: /api/catalog и /api/catalog-personal (формат ответов прежний).
//
// Что ускорено по сравнению с прошлой версией:
//  • хэши id/категории считаются ОДИН раз при загрузке, а не на каждый запрос для каждого товара;
//  • закреплённые товары отделены заранее — сортируется только остальное;
//  • «для тебя»: выбирается нужное число случайных товаров, а не перемешивается весь каталог;
//  • ответ каталога кэшируется у клиента на минуту (адрес содержит seed — выдача не «залипает»).
// ============================================================

import { isUnderwear } from './productFilter.js';

const TTL_MS = 60_000; // как часто обновлять каталог из базы

function h32(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// быстрое перемешивание двух 32-битных чисел (вместо хэширования строки)
function mix(a, b) {
  let x = (a ^ Math.imul(b, 0x9e3779b1)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

// n случайных элементов без полного перемешивания массива
function sample(arr, n) {
  const a = arr.slice();
  const k = Math.min(n, a.length);
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(Math.random() * (a.length - i));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, k);
}
const shuffle = (arr) => sample(arr, arr.length);

function publicItem(p) {
  return {
    id: p.id, wb_id: p.wb_id, name: p.name, price: p.price, category: p.category,
    image_url: p.image_url, fallback_url: p.fallback_url, description: p.description, source_url: p.source_url,
  };
}

// Выдача страницы: закреплённые первыми (в стабильном порядке), остальные — в порядке, зависящем от seed.
export function pageOf(list, seedHash, from, to) {
  const pinned = [], rest = [];
  for (const p of list) (p.is_pinned ? pinned : rest).push(p);
  const keyed = rest.map((p) => ({ p, k: mix(p._h, seedHash) }));
  keyed.sort((a, b) => a.k - b.k);
  const ordered = pinned.length ? [...pinned, ...keyed.map((x) => x.p)] : keyed.map((x) => x.p);
  return ordered.slice(from, to);
}

export function registerCatalogRoutes({ app, pool, verifyTelegramInitData }) {
  // Индекс ускоряет выборку активных товаров по категории
  pool.query(`CREATE INDEX IF NOT EXISTS products_active_cat_idx ON products (is_active, category)`).catch(() => {});

  let cache = { at: 0, items: [], byCat: new Map() };
  let loading = null;

  async function reload() {
    const r = await pool.query(
      `SELECT id, wb_id, name, price, category, image_url, fallback_url, description, source_url, is_pinned
       FROM products
       WHERE is_active = TRUE AND category != 'accessory'`
    );
    const byCat = new Map();
    const rows = [];
    for (const p of r.rows) {
      if (isUnderwear(p.name)) continue;        // бельё никогда не показываем
      p._h = h32(`${p.category}|${p.id}`);      // считаем один раз
      rows.push(p);
      if (!byCat.has(p.category)) byCat.set(p.category, []);
      byCat.get(p.category).push(p);
    }
    cache = { at: Date.now(), items: rows, byCat };
  }

  // Первый раз ждём базу, потом отдаём из памяти, а обновляем втихую в фоне
  async function getCache() {
    if (Date.now() - cache.at < TTL_MS) return cache;
    if (!loading) loading = reload().catch((e) => console.error('[catalogCache]', e.message)).finally(() => { loading = null; });
    if (cache.at === 0) await loading; // самый первый запуск — дождёмся
    return cache;
  }
  getCache().catch(() => {}); // прогреваем сразу при старте сервера

  // ---------- админ: переименовать товар / очистить раздел (кнопки в админке приложения) ----------
  async function adminOnly(req, res) {
    const tgUser = verifyTelegramInitData(req.body?.initData || '');
    if (!tgUser) { res.status(401).json({ error: 'Unauthorized' }); return null; }
    const a = await pool.query('SELECT is_admin FROM users WHERE tg_id = $1', [tgUser.id]);
    if (a.rows[0]?.is_admin !== true) { res.status(403).json({ error: 'Forbidden' }); return null; }
    return tgUser;
  }
  app.post('/api/admin/products/rename', async (req, res) => {
    try {
      if (!(await adminOnly(req, res))) return;
      const id = Number(req.body?.productId);
      const name = String(req.body?.newName || '').trim().slice(0, 150);
      if (!Number.isSafeInteger(id) || name.length < 2) return res.status(400).json({ error: 'Неверное название' });
      const r = await pool.query('UPDATE products SET name = $1, updated_at = NOW() WHERE id = $2 RETURNING name', [name, id]);
      if (!r.rowCount) return res.status(404).json({ error: 'Товар не найден' });
      cache.at = 0;                                   // каталог в памяти обновится при ближайшем запросе
      res.json({ success: true, name: r.rows[0].name });
    } catch (e) { console.error('[admin-rename]', e.message); res.status(500).json({ error: 'Server error' }); }
  });
  app.post('/api/admin/products/clear-category', async (req, res) => {
    try {
      if (!(await adminOnly(req, res))) return;
      const category = String(req.body?.category || '');
      if (!category || category === 'all') return res.status(400).json({ error: 'Выбери раздел' });
      let affected = 0;
      if (req.body?.mode === 'delete') {
        try { affected = (await pool.query('DELETE FROM products WHERE category = $1', [category])).rowCount; }
        catch { affected = (await pool.query('UPDATE products SET is_active = FALSE WHERE category = $1 AND is_active = TRUE', [category])).rowCount; } // если товары где-то используются — просто скрываем
      } else {
        affected = (await pool.query('UPDATE products SET is_active = FALSE WHERE category = $1 AND is_active = TRUE', [category])).rowCount;
      }
      cache.at = 0;
      res.json({ success: true, affected });
    } catch (e) { console.error('[admin-clear]', e.message); res.status(500).json({ error: 'Server error' }); }
  });

  // ---------- /api/catalog ----------
  app.get('/api/catalog', async (req, res) => {
    try {
      const { category, limit = 300, offset = 0, seed = '' } = req.query;
      const c = await getCache();
      const cleanSeed = String(seed).replace(/[^a-zA-Z0-9_-]/g, '');
      const isAll = !category || category === 'all' || category === 'accessory';
      const list = isAll ? c.items : (c.byCat.get(String(category)) || []);

      const from = Math.max(0, Number(offset) || 0);
      const to = from + Math.max(1, Math.min(300, Number(limit) || 300));
      const items = pageOf(list, h32(cleanSeed), from, to).map(publicItem);

      res.set('Cache-Control', 'private, max-age=60');
      res.json({ success: true, items });
    } catch (e) {
      console.error('[catalog]', e.message);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // ---------- /api/catalog-personal ----------
  app.get('/api/catalog-personal', async (req, res) => {
    const initData = req.headers['x-init-data'] || '';
    const limit = Math.min(50, Number(req.query.limit) || 40);
    try {
      const c = await getCache();
      const randomItems = () => sample(c.items, limit).map(publicItem);

      const tgUser = verifyTelegramInitData(initData);
      if (!tgUser) return res.json({ success: true, items: randomItems(), personalized: false });

      // два маленьких запроса идут одновременно, а не по очереди
      const [prefs, u] = await Promise.all([
        pool.query(
          `SELECT category, COUNT(*)::int AS c
           FROM product_views
           WHERE user_id = $1 AND viewed_at > NOW() - INTERVAL '30 days' AND category IS NOT NULL
           GROUP BY category ORDER BY c DESC LIMIT 3`,
          [tgUser.id]
        ),
        pool.query('SELECT personalization FROM users WHERE tg_id = $1', [tgUser.id]),
      ]);

      const topCats = prefs.rows.map((x) => x.category);
      const p = u.rows[0]?.personalization || {};
      const fix = (x) => (x === 'autumn' ? 'winter' : x);   // старое название «autumn» теперь «winter»
      if (p.style_cat && !topCats.includes(fix(p.style_cat))) topCats.unshift(fix(p.style_cat));
      if (p.season_cat && !topCats.includes(fix(p.season_cat))) topCats.push(fix(p.season_cat));

      if (!topCats.length) return res.json({ success: true, items: randomItems(), personalized: false });

      const favLimit = Math.ceil(limit * 0.7);
      // собираем «любимые» из заранее разложенных по категориям списков, а не фильтруем весь каталог
      const favPool = topCats.flatMap((cat) => c.byCat.get(cat) || []);
      const fav = sample(favPool, favLimit);
      const favIds = new Set(fav.map((x) => x.id));
      const restPool = c.items.filter((x) => !topCats.includes(x.category) && !favIds.has(x.id));
      const rand = sample(restPool, limit - fav.length);   // если любимых мало — добираем другими

      const items = shuffle([...fav, ...rand]).map(publicItem);
      res.json({ success: true, items, personalized: true, topCats });
    } catch (e) {
      console.error('[catalog-personal]', e.message);
      res.status(500).json({ error: 'Server error' });
    }
  });
}
