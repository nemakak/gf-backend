import { atomic, get, list, put } from './store.js';
import { isVisible, productId, wbNumber } from './clothesProducts.js';
import { startTryon, tryonStatus } from './clothesTryon.js';

const monthAgo = () => Date.now() - 30 * 86400000;
const limit = (n, fallback, max) => Math.min(max, Math.max(1, Math.floor(Number(n)) || fallback));
const products = async () => (await list('products',true)).filter(isVisible);
const own = async (table, id) => (await list(table)).filter(p => Number(p.user_id) === id);
const items = rows => ({ success: true, items: rows });
const newest = (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at);
const failed = error => ({ success: false, error });

function card({ id, wb_id, name, price, category, image_url, fallback_url, description, source_url }) {
  return { id, wb_id, name, price, category, image_url, fallback_url, description, source_url };
}

function rankBy(rows, key) {
  const count = new Map();
  for (const row of rows) {
    if (row[key] != null) {
      const k = String(row[key]);
      count.set(k, (count.get(k) || 0) + 1);
    }
  }
  return [...count].sort((a, b) => b[1] - a[1]);
}

function shuffle(rows) {
  for (let i = rows.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rows[i], rows[j]] = [rows[j], rows[i]];
  }
  return rows;
}

// Same seed and product IDs always give the same order across page requests.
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

async function catalogue({ category, limit: n, offset, seed }) {
  const hash = h32(String(seed || '').slice(0, 100));
  const from = Math.max(0, Math.floor(Number(offset)) || 0);
  const rows = (await products()).filter(p => !category || ['all', 'accessory', p.category].includes(category))
    .map(p => ({ p, index: p.is_pinned ? -1 : mix(h32(`${p.category}|${p.id}`), hash) }));
  rows.sort((a, b) => a.index - b.index || Number(a.p.id) - Number(b.p.id));
  return items(rows.slice(from, from + limit(n, 300, 300)).map(row => card(row.p)));
}

async function personal(id, query) {
  const n = limit(query.limit, 40, 50);
  const rows = shuffle(await products());
  const prefs = (await get('users', id))?.personalization || {};
  const views = (await own('product_views', id)).filter(v => Date.parse(v.viewed_at) > monthAgo());
  const top = rankBy(views, 'category').slice(0, 3).map(([cat]) => cat);
  const cats = new Set([prefs.style_cat, ...top, prefs.season_cat].filter(Boolean).map(c => c === 'autumn' ? 'winter' : c));
  const preferred = rows.filter(p => cats.has(p.category)).slice(0, Math.ceil(n * 0.7));
  const selected = new Set(preferred);
  const rest = rows.filter(p => !selected.has(p) && !cats.has(p.category));
  const extra = rows.filter(p => !selected.has(p) && cats.has(p.category));
  const page = shuffle([...preferred, ...rest, ...extra].slice(0, n));
  return { ...items(page.map(card)), personalized: cats.size > 0, topCats: [...cats] };
}

async function search(query) {
  const normalize = s => String(s || '').toLowerCase().replace(/ё/g, 'е');
  const words = normalize(query.q).slice(0, 150).split(/\s+/).filter(w => w.length >= 2).slice(0, 12);
  if (!words.length) return { ...items([]), count: 0 };
  const roots = words.map(w => w.length <= 4 ? w : w.replace(/(иями|ями|ами|ией|иях|иям|ию|ия|ие|ые|ых|ой|ый|ая|ое|ов|ам|ах|ям|ях|ом|ем|у|ю|ы|и|а|я|е|о|й|ь)$/u, ''));
  const scored = [];
  for (const p of await products()) {
    const name = normalize(p.name);
    let score = words.includes(String(p.wb_id)) ? 100 : 0;
    for (let i = 0; i < roots.length; i++) {
      if (name.includes(roots[i])) score++;
      if (name.startsWith(words[i])) score += 2;
    }
    if (score) scored.push({ p, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const result = scored.slice(0, limit(query.limit, 50, 100)).map(r => card(r.p));
  return { ...items(result), count: result.length };
}

async function leaders(path, id) {
  const recent = (await list('tryon_history')).filter(row => Date.parse(row.created_at) > monthAgo());
  if (path === '/api/top-products') {
    const byId = new Map((await products()).map(p => [String(p.id), p]));
    return items(rankBy(recent, 'product_id').filter(([key]) => byId.has(key)).slice(0, 10)
      .map(([key, tryons]) => ({ ...card(byId.get(key)), tryons })));
  }
  const byId = new Map((await list('users')).filter(u => !u.is_admin && !u.is_banned).map(u => [String(u.tg_id), u]));
  const ranks = rankBy(recent, 'user_id').filter(([key]) => byId.has(key));
  if (path === '/api/my-rank') {
    const mine = ranks.find(([key]) => Number(key) === id)?.[1] || 0;
    const rank = mine ? ranks.filter(([, count]) => count > mine).length + 1 : null;
    return { success: true, rank, total: ranks.length, my_count: mine };
  }
  return items(ranks.slice(0, 15).map(([key, tryons]) => {
    const { tg_id, first_name, photo_url } = byId.get(key);
    return { tg_id, first_name, photo_url, tryons };
  }));
}

async function recordView(id, pid) {
  const product = pid && await get('products', pid);
  if (!isVisible(product)) return failed('Товар недоступен');
  const key = `${id}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  await put('product_views', key, {
    id: key, user_id: id, product_id: pid, category: product.category, viewed_at: new Date().toISOString(),
  });
  return { success: true };
}

async function toggle(id, pid) {
  if (!pid) return failed('Товар не найден');
  const key = `${id}:${pid}`;
  return atomic(async tx => {
    if (await tx.get('favorites', key)) {
      await tx.del('favorites', key);
      return { success: true, liked: false };
    }
    if (!isVisible(await tx.get('products', pid))) return failed('Товар недоступен');
    await tx.put('favorites', key, { id: key, user_id: id, product_id: pid, created_at: new Date().toISOString() });
    return { success: true, liked: true };
  });
}

async function favorites(id, category) {
  const favs = await own('favorites', id);
  if (!favs.length) return items([]);
  const byId = new Map((await products()).filter(p => !category || category === 'all' || p.category === category)
    .map(p => [String(p.id), p]));
  return items(favs.sort(newest).map(f => byId.get(String(f.product_id))).filter(Boolean).slice(0, 200).map(card));
}

async function history(id) {
  const rows = await own('tryon_history', id);
  return items(rows.sort(newest).slice(0, 50).map(r => ({
    id: r.id, result_url: r.result_url, is_mock: r.is_mock, created_at: r.created_at, category: r.category,
    product_name: r.product_name || 'Товар', product_wb_id: r.product_wb_id, product_image: r.product_image,
  })));
}

export async function clothes({ path, method, query = {}, body = {}, user }) {
  const id = productId(user?.id);
  if (!id) return;
  if (method === 'GET') {
    switch (path) {
      case '/api/catalog': return catalogue(query);
      case '/api/catalog-personal': return personal(id, query);
      case '/api/search': return search(query);
      case '/api/product-by-wb': {
        const wb = wbNumber(query.wb);
        const row = wb && (await products()).find(p => Number(p.wb_id) === wb);
        return row ? { success: true, item: card(row) } : failed('Товар не найден');
      }
      case '/api/top-products':
      case '/api/leaderboard': return leaders(path, id);
    }
  }
  if (method === 'POST') {
    switch (path) {
      case '/api/view': return recordView(id, productId(body.productId));
      case '/api/favorites/list': return favorites(id, body.category);
      case '/api/favorites/toggle': return toggle(id, productId(body.productId));
      case '/api/history': return history(id);
      case '/api/my-rank': return leaders(path, id);
      case '/api/tryon':
      case '/api/tryon-multi':
      case '/api/tryon-by-link': return startTryon(id, path, body);
      case '/api/tryon-status': return tryonStatus(id, body.jobId);
    }
  }
}
