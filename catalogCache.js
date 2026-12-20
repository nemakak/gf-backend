// ============================================================
// catalogCache.js — быстрый каталог для Style Room
// Кладётся рядом с server.js (папка gf-backend).
//
// Что делает:
//  1) держит весь каталог товаров в памяти сервера и обновляет его раз в минуту
//     (вместо тяжёлого запроса в базу на КАЖДОЕ открытие каталога);
//  2) добавляет индекс в базе, чтобы запросы были быстрее;
//  3) подменяет два маршрута: /api/catalog и /api/catalog-personal
//     (старые остаются в server.js, но до них очередь уже не доходит).
// Ответы приходят в том же формате, что и раньше — фронт ничего не заметит.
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

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function publicItem(p) {
  return {
    id: p.id, wb_id: p.wb_id, name: p.name, price: p.price, category: p.category,
    image_url: p.image_url, fallback_url: p.fallback_url, description: p.description, source_url: p.source_url,
  };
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
    const rows = r.rows.filter((p) => !isUnderwear(p.name)); // бельё никогда не показываем
    for (const p of rows) {
      if (!byCat.has(p.category)) byCat.set(p.category, []);
      byCat.get(p.category).push(p);
    }
    cache = { at: Date.now(), items: rows, byCat };
  }

  // Первый раз ждём базу, потом отдаём из памяти, а обновляем втихую в фоне
  async function getCache() {
    const fresh = Date.now() - cache.at < TTL_MS;
    if (fresh) return cache;
    if (!loading) loading = reload().catch((e) => console.error('[catalogCache]', e.message)).finally(() => { loading = null; });
    if (cache.at === 0) await loading; // самый первый запуск — дождёмся
    return cache;
  }
  getCache().catch(() => {}); // прогреваем сразу при старте сервера

  // ---------- /api/catalog ----------
  app.get('/api/catalog', async (req, res) => {
    try {
      const { category, limit = 300, offset = 0, seed = '' } = req.query;
      const c = await getCache();
      const cleanSeed = String(seed).replace(/[^a-zA-Z0-9_-]/g, '');
      const isAll = !category || category === 'all' || category === 'accessory';

      const pool_ = isAll ? c.items : (c.byCat.get(String(category)) || []);
      const keyed = pool_.map((p) => ({
        p,
        k: h32(isAll ? `${p.id}|${cleanSeed}` : `${p.category}|${p.id}|${cleanSeed}`),
      }));
      keyed.sort((a, b) => {
        const pa = a.p.is_pinned ? 1 : 0, pb = b.p.is_pinned ? 1 : 0;
        if (pa !== pb) return pb - pa;
        return a.k - b.k;
      });

      const from = Math.max(0, Number(offset) || 0);
      const to = from + Math.max(1, Math.min(300, Number(limit) || 300));
      const items = keyed.slice(from, to).map((x) => publicItem(x.p));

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
      const randomItems = () => shuffle(c.items).slice(0, limit).map(publicItem);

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
      // старое название «autumn» теперь «winter»
      const fix = (x) => (x === 'autumn' ? 'winter' : x);
      if (p.style_cat && !topCats.includes(fix(p.style_cat))) topCats.unshift(fix(p.style_cat));
      if (p.season_cat && !topCats.includes(fix(p.season_cat))) topCats.push(fix(p.season_cat));

      if (!topCats.length) return res.json({ success: true, items: randomItems(), personalized: false });

      const favLimit = Math.ceil(limit * 0.7);
      const favPool = c.items.filter((x) => topCats.includes(x.category));
      const restPool = c.items.filter((x) => !topCats.includes(x.category));

      const fav = shuffle(favPool).slice(0, favLimit);
      const rand = shuffle(restPool).slice(0, limit - fav.length); // если любимых мало — добираем другими

      const items = shuffle([...fav, ...rand]).map(publicItem);
      res.json({ success: true, items, personalized: true, topCats });
    } catch (e) {
      console.error('[catalog-personal]', e.message);
      res.status(500).json({ error: 'Server error' });
    }
  });
}
