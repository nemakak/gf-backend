import { fetch, kv, tasks } from 'sdk';
import { atomic, get, list } from './store.js';
import { confirmReferral } from './rewards.js';
import { garmentPhoto, humanPhoto, isVisible, lookupWb, productId, wbNumber } from './clothesProducts.js';

const FAL = 'https://queue.fal.run/fal-ai/image-apps-v2';
const JOB_TTL = 240;
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{12,64}$/.test(id);
const fail = error => ({ success: false, error });
const unavailable = () => fail('Сервис примерки временно недоступен');
const jobKey = (id, jobId) => id + ':' + jobId;
const pending = jobId => ({ success: true, pending: true, jobId });
const snapshot = p => ({ id: p.id ?? null, name: p.name, category: p.category, wb_id: p.wb_id, image_url: garmentPhoto(p) });

async function garments(path, body) {
  if (path === '/api/tryon-by-link') {
    const wb = wbNumber(body.wbLink);
    if (!wb) return fail('Вставь ссылку Wildberries или артикул');
    const local = (await list('products')).find(p => Number(p.wb_id) === wb);
    if (local && !isVisible(local)) return fail('Товар недоступен');
    const p = local || await lookupWb(wb);
    if (!p || !garmentPhoto(p)) return fail('Не удалось проверить товар. Попробуй другую вещь');
    return [snapshot(p)];
  }
  const input = path === '/api/tryon' ? [{ id: body.itemId }] : body.items;
  if (!Array.isArray(input) || (path === '/api/tryon-multi' && ![2, 3].includes(input.length))) {
    return fail('Нужно 2–3 вещи');
  }
  const result = [];
  for (const item of input) {
    const id = productId(item?.id);
    const p = id && await get('products', id);
    if (!isVisible(p) || !garmentPhoto(p)) return fail('Товар недоступен');
    result.push(snapshot(p));
  }
  const cats = new Set(result.map(p => p.category));
  if (cats.size !== result.length) return fail('Выбери вещи из разных категорий');
  if (cats.has('suit') && (cats.has('top') || cats.has('bottom'))) return fail('Костюм не сочетается с верхом или низом');
  return result;
}

async function reserve(id, jobId, path, products) {
  const key = jobKey(id, jobId);
  return atomic(async tx => {
    if (await tx.get('tryon_jobs', key)) return { existing: true };
    const u = await tx.get('users', id);
    if (!u || u.is_banned) return fail('Примерка недоступна');
    if (await tx.get('active_tryons', id)) return fail('Предыдущая примерка ещё готовится');
    const now = Date.now();
    const sources = [];
    u.balance = Number(u.balance || 0) + Number(u.own_tries || 0);
    u.own_tries = 0;
    for (const p of products) {
      if (p.id) {
        const live = await tx.get('products', p.id);
        if (!isVisible(live) || live.category !== p.category || garmentPhoto(live) !== p.image_url) return fail('Товар изменился');
      }
      if (Date.parse(u.unlimited_until) > now) sources.push('unlimited');
      else if (Date.parse(u.sub_expires_at) > now && u.sub_tries_left > 0) {
        u.sub_tries_left--;
        sources.push('sub');
      } else if (u.balance > 0) {
        u.balance--;
        sources.push('balance');
      } else return fail(products.length > 1 ? 'Нужно ' + products.length + ' попыток' : 'Нет попыток');
    }
    // Reserve all steps on the Moscow start date. A failed POST may still be billed.
    const day = new Date(now + 3 * 3600000).toISOString().slice(0, 10);
    const config = await get('settings', 'fal_daily_limit');
    const limit = config == null ? 100 : Number(config.value);
    const used = (await tx.get('fal_budget', day))?.used ?? 0;
    if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(used) || used < 0) return unavailable();
    if (used + products.length > limit) return fail('Дневной лимит сервиса исчерпан. Попробуй после 00:00 МСК');
    await tx.put('fal_budget', day, { used: used + products.length });
    const job = {
      id, jobId, path, products, sources, urls: [], request: null, subStart: u.sub_started_at,
      expires: now + JOB_TTL * 1000,
    };
    await tx.put('users', id, u);
    await tx.put('active_tryons', id, { jobId, expires: job.expires });
    await tx.put('tryon_jobs', key, job);
    return { job };
  });
}

// Persist successful steps, the refund and the terminal response in one write.
// A delayed poll or a repeated recovery task cannot settle the same job twice.
async function settle(id, jobId) {
  const key = jobKey(id, jobId);
  const successful = await atomic(async tx => {
    const job = await tx.get('tryon_jobs', key);
    if (!job || job.done) return false;
    const u = await tx.get('users', id);
    const created_at = new Date().toISOString();
    const results = [];
    for (const [i, p] of job.products.entries()) {
      const url = job.urls[i] || null;
      const rowId = key + ':' + i;
      results.push({ itemId: p.id, name: p.name, url });
      if (url) {
        await tx.put('tryon_history', rowId, {
          id: rowId, user_id: id, product_id: p.id, product_wb_id: p.wb_id, product_name: p.name,
          product_image: p.image_url, result_url: url, category: p.category, is_mock: false, created_at,
        });
      } else if (job.sources[i] === 'sub' && u.sub_started_at === job.subStart && Date.parse(u.sub_expires_at) > Date.now()) {
        u.sub_tries_left = Number(u.sub_tries_left || 0) + 1;
      } else if (job.sources[i] !== 'unlimited') {
        u.balance = Number(u.balance || 0) + 1;
      }
      if (i < job.urls.length || i === job.urls.length) {
        await tx.put('generations', rowId, {
          id: rowId, tg_id: id, item_id: p.id, model: 'image-apps-v2', cost_usd: url ? 0.04 : 0, success: !!url, created_at,
        });
      }
    }
    const charged = results.filter(r => r.url).length;
    let response = fail('Не удалось создать примерку. Попробуй другое фото или товар');
    if (charged) {
      response = job.path === '/api/tryon-multi'
        ? { success: true, results, charged }
        : { success: true, resultUrl: results[0].url, model: 'image-apps-v2', productName: results[0].name, charged };
      const count = (await list('tryon_history')).filter(r => Number(r.user_id) === id).length + charged;
      const milestones = [[1, 'first_tryon'], [10, 'ten_tryons'], [50, 'fifty_tryons'], [100, 'hundred']];
      if (job.path === '/api/tryon-multi') milestones.push([1, 'multi_tryon']);
      if (job.path === '/api/tryon-by-link') milestones.push([1, 'own_product']);
      for (const [min, code] of milestones) {
        const k = id + ':' + code;
        if (count >= min && !await tx.get('achievements', k)) {
          await tx.put('achievements', k, { id: k, user_id: id, code, earned_at: created_at });
        }
      }
    }
    await tx.put('users', id, u);
    await tx.put('tryon_jobs', key, { done: true, response });
    await tx.del('active_tryons', id);
    return charged > 0;
  });
  if (successful) await confirmReferral(id).catch(() => console.warn('Referral confirmation postponed'));
}

async function submit(job, image, token) {
  const { id, jobId, products, urls } = job;
  const key = jobKey(id, jobId);
  try {
    const r = await fetch(FAL + '/virtual-try-on', {
      method: 'POST',
      headers: { Authorization: 'Key ' + token, 'Content-Type': 'application/json', 'X-Fal-Store-IO': '0' },
      body: JSON.stringify({
        person_image_url: image, clothing_image_url: products[urls.length].image_url,
        preserve_pose: true, enable_safety_checker: true,
      }),
    });
    const request = r.ok && (await r.json()).request_id;
    if (typeof request !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(request)) return settle(id, jobId);
    const added = await atomic(async tx => {
      const current = await tx.get('tryon_jobs', key);
      if (!current || current.done || current.request || current.urls.length !== urls.length) return false;
      await tx.put('tryon_jobs', key, { ...current, request });
      return true;
    });
    if (added) await tasks.enqueue('tryon', { id, jobId, request }, { delay: 3 });
  } catch {
    // POST may have reached fal. Never blindly resubmit a billable request.
    return settle(id, jobId);
  }
}

export async function tryonStatus(id, jobId) {
  if (!validId(jobId)) return fail('Примерка не найдена');
  const key = jobKey(id, jobId);
  let job = await get('tryon_jobs', key);
  if (!job) return fail('Примерка не найдена');
  if (!job.done && job.expires <= Date.now()) {
    await settle(id, jobId);
    job = await get('tryon_jobs', key);
  }
  if (!job.done) return pending(jobId);
  const u = await get('users', id);
  return { ...job.response, balance: u.balance, sub_tries_left: u.sub_tries_left || 0, unlimited_until: u.unlimited_until || null };
}

export async function startTryon(id, path, body) {
  const jobId = body.requestId;
  if (!validId(jobId)) return fail('Неверный номер запроса');
  if (await get('tryon_jobs', jobKey(id, jobId))) return tryonStatus(id, jobId);
  if (body.humanImg?.length > 500000) return fail('Фото слишком большое. Загрузи его заново');
  if (!humanPhoto(body.humanImg)) return fail('Загрузи фото в формате JPEG, PNG или WebP');
  const token = await kv.get('FAL_KEY');
  if (!token || typeof token !== 'string') return unavailable();
  const active = await get('active_tryons', id);
  if (active && active.expires <= Date.now()) await settle(id, active.jobId);
  if (active && active.expires > Date.now()) return active.jobId === jobId ? pending(jobId) : fail('Предыдущая примерка ещё готовится');
  const starts = await kv.incr('starts:' + id + ':' + Math.floor(Date.now() / 60000), 1, { ttl: 120 });
  if (!Number.isSafeInteger(starts) || starts > 8) return fail('Слишком много примерок. Подожди минуту');
  const products = await garments(path, body);
  if (!Array.isArray(products)) return products;
  if (await kv.incr('tryon:hour:' + id, products.length, { ttl: 3600 }) > 100) return fail('Лимит примерок за час исчерпан');
  // Arm recovery before committing the debit. No photo or credential goes into a task.
  try { await tasks.enqueue('tryon', { id, jobId }, { delay: JOB_TTL + 5 }); }
  catch { return unavailable(); }
  const result = await reserve(id, jobId, path, products);
  if (result.existing) return tryonStatus(id, jobId);
  if (!result.job) return result;
  await submit(result.job, body.humanImg, token);
  return tryonStatus(id, jobId);
}

// Repeated GETs are safe. Only the transaction consuming this exact request
// can advance a multi-item job to its next paid submission.
export async function pollTryon({ id, jobId, request }) {
  const key = jobKey(id, jobId);
  const job = await get('tryon_jobs', key);
  if (!job || job.done) return;
  if (job.expires <= Date.now()) return settle(id, jobId);
  if (!request || job.request !== request) return;
  const token = await kv.get('FAL_KEY');
  if (!token) return settle(id, jobId);
  const again = () => tasks.enqueue('tryon', { id, jobId, request }, { delay: 4 });
  const url = FAL + '/requests/' + request;
  const headers = { Authorization: 'Key ' + token };
  let output;
  try {
    const r = await fetch(url + '/status', { headers });
    if (!r.ok) return again();
    const status = await r.json();
    if (status.status !== 'COMPLETED') return again();
    if (!status.error && !status.error_type) {
      const result = await fetch(url, { headers });
      if (result.status >= 500 || result.status === 429) return again();
      if (result.ok) output = (await result.json()).images?.[0]?.url;
    }
  } catch { return again(); }
  const image = typeof output === 'string' && /^https:\/\/(?:[a-z0-9-]+\.)*fal\.media\/[^\s]+$/i.test(output) ? output : null;
  const next = await atomic(async tx => {
    const current = await tx.get('tryon_jobs', key);
    if (!current || current.done || current.request !== request) return null;
    current.urls.push(image);
    current.request = null;
    await tx.put('tryon_jobs', key, current);
    return current;
  });
  if (!next) return;
  const prev = next.urls.filter(Boolean).pop();
  if (!prev || next.urls.length >= next.products.length || Date.now() >= next.expires) return settle(id, jobId);
  await submit(next, prev, token);
}
