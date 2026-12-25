import { atomic, list } from './store.js'

export const DAY = 86400000
export const fail = error => ({ success: false, error })
export const integer = (n, min, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(n) && n >= min && n <= max

const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,30}$/.test(id)
const text = (value, limit) => Array.from(String(value ?? '').trim()).slice(0, limit).join('')
const active = (u, now) => u.sub_id && Date.parse(u.sub_expires_at) > now && u.sub_tries_left > 0
const cleared = {
  sub_id: null, sub_group: null, sub_active: false, sub_started_at: null,
  sub_expires_at: null, sub_tries_total: 0, sub_tries_left: 0,
}

function normalize(sub) {
  if (!validId(sub?.id) || !text(sub.name, 50)) return null
  const p = {
    id: sub.id, name: text(sub.name, 50), subtitle: text(sub.subtitle, 100),
    emoji: text(sub.emoji || '💎', 10), price: sub.price, price_old: sub.price_old ?? 0,
    tries: sub.tries ?? 0, own_tries: sub.own_tries ?? 0, duration_days: sub.duration_days ?? 30,
    features: Array.isArray(sub.features) ? sub.features.slice(0, 40).map(f => ({
      icon: text(f?.icon, 10), text: text(f?.text ?? f, 200),
    })) : [],
    accent: text(sub.accent || '#D4B595', 20), image_url: text(sub.image_url, 500),
    bg_from: text(sub.bg_from || '#1A1412', 20), bg_to: text(sub.bg_to || '#2A1F1A', 20),
    sort_order: sub.sort_order ?? 0, enabled: sub.enabled !== false,
  }
  if (!integer(p.price, p.enabled ? 1 : 0) || !integer(p.price_old, 0) ||
      !integer(p.tries, 0, 1e6) || !integer(p.own_tries, 0, 1e6) || p.tries + p.own_tries === 0 ||
      !integer(p.duration_days, 0, 36500) || !integer(p.sort_order, -1e6, 1e6)) return null
  return p
}

export async function planList(admin = false) {
  const items = (await list('subscriptions'))
    .filter(p => admin || p.enabled)
    .sort((a, b) => a.sort_order - b.sort_order || a.price - b.price)
  return { success: true, items }
}

// Snapshot all purchased rights. A subsequent price change cannot alter an approved invoice.
export function planTerms(plan) {
  const s = normalize(plan)
  if (!s) return null
  return { sub_id: s.id, duration_days: s.duration_days, tries: s.tries + s.own_tries, stars: s.price }
}

export function grantPlan(u, terms, now, invoice = null) {
  if (!terms.duration_days) {
    return {
      ...u, balance: Number(u.balance || 0) + terms.tries,
      ...(invoice ? { secret_bought: true, secret_invoice: invoice } : {}),
    }
  }
  const renew = invoice && u.sub_id === terms.sub_id && active(u, now)
  const start = renew ? Date.parse(u.sub_expires_at) : now
  return {
    ...u, sub_id: terms.sub_id, sub_active: true,
    sub_group: (renew && u.sub_group) || invoice,
    sub_started_at: new Date(now).toISOString(),
    sub_expires_at: new Date(start + terms.duration_days * DAY).toISOString(),
    sub_tries_total: (renew ? Number(u.sub_tries_total || 0) : 0) + terms.tries,
    sub_tries_left: (renew ? Number(u.sub_tries_left) : 0) + terms.tries,
  }
}

// Old receipts must never cancel a plan the buyer switched to or an admin granted later.
export function refundPlan(u, invoice, now) {
  if (!invoice.duration_days) {
    return {
      ...u, balance: Math.max(0, u.balance - invoice.tries),
      ...(u.secret_invoice === invoice.invoice_payload ? { secret_bought: false, secret_invoice: null } : {}),
    }
  }
  if (!u.sub_group || u.sub_group !== invoice.sub_group || u.sub_id !== invoice.sub_id) return u
  const expires = Date.parse(u.sub_expires_at) - invoice.duration_days * DAY
  if (!(expires > now) || u.sub_tries_left <= invoice.tries) return { ...u, ...cleared }
  return {
    ...u, sub_expires_at: new Date(expires).toISOString(),
    sub_tries_left: u.sub_tries_left - invoice.tries, sub_tries_total: u.sub_tries_total - invoice.tries,
  }
}

export async function myPlan(id) {
  return atomic(async tx => {
    const u = await tx.get('users', id)
    if (!u?.sub_id) return { success: true, subscription: null }
    const now = Date.now()
    const expires = Date.parse(u.sub_expires_at)
    if (!active(u, now)) {
      await tx.put('users', id, { ...u, ...cleared })
      return { success: true, subscription: null, ...(expires > now ? { depleted: true } : { expired: true }) }
    }
    const s = await tx.get('subscriptions', u.sub_id)
    return {
      success: true,
      subscription: {
        id: u.sub_id, name: s?.name || u.sub_id, emoji: s?.emoji || '💎', accent: s?.accent || '#D4B595',
        started_at: u.sub_started_at, expires_at: u.sub_expires_at, days_left: Math.ceil((expires - now) / DAY),
        tries_total: u.sub_tries_total, tries_left: u.sub_tries_left,
      },
    }
  })
}

async function editPlan(tx, operation, body) {
  if (operation === 'list') return planList(true)
  if (operation === 'update') {
    const sub = normalize(body.sub)
    if (!sub) return fail('Проверьте название, цену, срок и количество примерок')
    await tx.put('subscriptions', sub.id, { ...sub, updated_at: new Date().toISOString() })
  } else if (operation === 'delete') {
    if (!validId(body.id)) return fail('Укажите тариф')
    await tx.get('subscriptions', body.id)
    if ((await tx.list('users')).some(u => u.sub_id === body.id && active(u, Date.now()))) {
      return fail('Тариф нельзя удалить, пока есть активные подписки')
    }
    await tx.del('subscriptions', body.id)
  } else if (operation === 'reorder') {
    if (!Array.isArray(body.orders) || body.orders.some(o =>
      !validId(o?.id) || !integer(o.sort_order, -1e6, 1e6))) return fail('Некорректный порядок')
    for (const { id, sort_order } of body.orders) {
      const row = await tx.get('subscriptions', id)
      if (row && row.sort_order !== sort_order) await tx.put('subscriptions', id, { ...row, sort_order })
    }
  } else return undefined
  return { success: true }
}

async function editUser(tx, operation, body) {
  const id = String(body.tgId)
  if (!/^\d+$/.test(id)) return fail('Укажите ID пользователя')
  const u = await tx.get('users', id)
  if (operation === 'get') {
    const { sub_id, sub_started_at, sub_expires_at, sub_tries_total, sub_tries_left } = u || {}
    return { success: true, sub: u ? { sub_id, sub_started_at, sub_expires_at, sub_tries_total, sub_tries_left } : null }
  }
  if (!u) return fail('Пользователь не найден')
  let updated
  if (operation === 'grant') {
    const terms = validId(body.subId) && planTerms(await tx.get('subscriptions', body.subId))
    if (!terms) return fail('Тариф не найден')
    updated = grantPlan(u, terms, Date.now())
  } else if (operation === 'revoke') {
    updated = { ...u, ...cleared }
  } else if (operation === 'add-tries' || operation === 'set-tries') {
    if (!u.sub_id || !(Date.parse(u.sub_expires_at) > Date.now())) return fail('Нет активной подписки')
    let { tries_left, tries_total } = body
    if (operation === 'add-tries') {
      if (!integer(body.count, -1e6, 1e6) || !body.count) return fail('Некорректное количество примерок')
      tries_left = Math.max(0, Number(u.sub_tries_left || 0) + body.count)
      tries_total = Math.max(0, Number(u.sub_tries_total || 0) + body.count)
    }
    if (!integer(tries_total, 0) || !integer(tries_left, 0, tries_total)) return fail('Проверьте остаток примерок')
    updated = { ...u, sub_tries_total: tries_total, sub_tries_left: tries_left, sub_active: tries_left > 0 }
  } else return undefined
  await tx.put('users', id, updated)
  return { success: true }
}

export async function managePlans({ path, user, body }) {
  const match = /^\/api\/admin\/(subscriptions|user-sub)\/([a-z-]+)$/.exec(path)
  if (!match) return undefined
  return atomic(async tx => {
    const admin = await tx.get('users', String(user.id))
    if (admin?.is_admin !== true || admin.is_banned) return fail('Нет прав администратора')
    return match[1] === 'subscriptions'
      ? editPlan(tx, match[2], body)
      : editUser(tx, match[2], body)
  })
}
