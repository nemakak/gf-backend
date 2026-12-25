import { api, db } from 'sdk'
import { atomic, get } from './store.js'
import { fail, integer, grantPlan, refundPlan, planList, planTerms, myPlan, managePlans } from './commercePlans.js'
import { rewardPurchase, reverseRewards } from './commerceBonus.js'

const INVOICE_LIFETIME = 60 * 60 * 1000
const SECRET_LOCK = 10 * 60 * 1000
const isSecret = x => x.sub_id && x.duration_days === 0
const stamp = t => new Date(t).toISOString()
const short = value => Array.from(value).slice(0, 32).join('')

async function quote(product, body, buyer) {
  if (typeof product !== 'string') return fail('Укажите товар')
  if (product.startsWith('sub_') && product.length > 4) {
    const plan = await get('subscriptions', product.slice(4))
    const terms = plan?.enabled && planTerms(plan)
    if (!terms || !terms.stars) return fail('Тариф недоступен')
    if (isSecret(terms) && buyer.secret_bought) return fail('Вы уже купили этот набор')
    return {
      ...terms, product, title: short((plan.emoji || '💎') + ' ' + plan.name),
      description: terms.tries + ' примерок' + (terms.duration_days ? ' на ' + terms.duration_days + ' дней' : ''),
    }
  }
  if (product === 'pack10') return { product, stars: 50, tries: 10, title: '10 примерок' }
  const gift = product === 'gift'
  const own = product === 'custom_own_tries'
  if (!gift && !own && product !== 'custom_tries') return fail('Товар не найден')
  const tries = own ? body.ownTries : body.tries
  if (!integer(tries, 1, gift ? 50 : 500)) return fail('Проверьте количество примерок')
  const price = gift || own ? 10 : Number((await get('settings', 'tries_price'))?.value ?? 10)
  if (!integer(price, 1) || !integer(price * tries, 1)) return fail('Цена недоступна')
  return {
    product, tries, stars: price * tries,
    title: (gift ? 'Подарок · ' : '') + tries + (own ? ' своих примерок' : ' примерок'),
  }
}

async function createInvoice(id, body, product) {
  if (body.tgId != null && String(body.tgId) !== String(id)) return fail('Неверный плательщик')
  const buyer = await get('users', id)
  if (!buyer || buyer.is_banned) return fail('Покупки недоступны')
  const order = await quote(product, body, buyer)
  if (order.error) return order

  // Keep the redeemable code separate from the opaque, single-use invoice payload.
  const keys = await db.get('SELECT lower(hex(randomblob(16))) AS token, lower(hex(randomblob(16))) AS gift')
  const payload = 'gf:' + keys.token
  const giftCode = product === 'gift' ? keys.gift : null
  const invoiceLink = await api.createInvoiceLink({
    title: order.title, description: order.description || order.title, provider_token: '',
    payload, currency: 'XTR', prices: [{ label: order.title, amount: order.stars }],
  })
  const now = Date.now()
  await atomic(async tx => {
    if (await tx.get('invoices', payload)) throw Error('Invoice ID conflict')
    await tx.put('invoices', payload, {
      ...order, tg_id: id, invoice_payload: payload, gift_code: giftCode,
      created_at: stamp(now), expires_at: stamp(now + INVOICE_LIFETIME), status: 'open',
    })
  })
  return { success: true, invoiceLink, ...(giftCode ? { giftCode } : {}) }
}

async function notify(id, text) {
  try {
    await api.sendMessage({ chat_id: id, text })
  } catch {
    // A blocked bot must not undo an already committed delivery.
    console.warn('Payment notification unavailable')
  }
}

async function claimGift(id, code) {
  const absent = fail('Подарок не оплачен или уже использован')
  if (typeof code !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(code)) return absent
  const result = await atomic(async tx => {
    const gift = await tx.get('gifts', code)
    if (!gift?.paid_at || !gift.charge_id || gift.claimed || gift.refunded_at) return absent
    if (Number(gift.from_tg_id) === id) return fail('Нельзя активировать свой подарок')
    const paid = await tx.get('payments', gift.charge_id)
    if (!paid || paid.refunded_at || paid.status === 'refunded' || paid.product !== 'gift' ||
        paid.gift_code !== code || Number(paid.tg_id) !== Number(gift.from_tg_id) ||
        Number(paid.stars) !== Number(gift.stars) || !integer(gift.tries, 1, 50) ||
        gift.tries * 10 !== Number(gift.stars)) return absent
    const u = await tx.get('users', id)
    if (!u || u.is_banned) return fail('Подарок недоступен')
    await tx.put('gifts', code, { ...gift, claimed: true, to_tg_id: id, claimed_at: stamp(Date.now()) })
    await tx.put('users', id, { ...u, balance: Number(u.balance || 0) + gift.tries })
    return { success: true, tries: gift.tries, sender: gift.from_tg_id }
  })
  if (!result.success) return result
  await notify(result.sender, '🎁 Ваш подарок активировали!')
  return { success: true, tries: result.tries }
}

export async function commerce({ path, method, user, body = {} }) {
  if (["/api/create-invoice","/api/gift/create","/api/subscription/switch"].includes(path) && (await get("settings","payments_enabled"))?.value !== "true") return fail("Оплата выключена на время проверки")
  if (method === 'GET' && path === '/api/subscriptions') return planList()
  if (method !== 'POST') return undefined
  if (!integer(user?.id, 1)) return fail('Откройте приложение в Telegram')
  if (path === '/api/my-subscription') return myPlan(user.id)
  if (path === '/api/gift/claim') return claimGift(user.id, body.giftCode)
  if (path === '/api/gift/create') return createInvoice(user.id, body, 'gift')
  if (path === '/api/create-invoice') return createInvoice(user.id, body, body.productType)
  if (path === '/api/subscription/switch') {
    // Never grant free credits from an endpoint. Only settlement can switch plans.
    if (typeof body.subId !== 'string' || !body.subId) return fail('Укажите тариф')
    return createInvoice(user.id, body, 'sub_' + body.subId)
  }
  return managePlans({ path, user, body })
}

function matches(order, pay, payer) {
  return order && order.tg_id === payer && order.invoice_payload === pay.invoice_payload &&
    pay.currency === 'XTR' && integer(pay.total_amount, 1) && order.stars === pay.total_amount
}

async function approve(tx, q) {
  const payload = q.invoice_payload
  if (!q.id || !payload || !integer(q.from?.id, 1)) return false
  const order = await tx.get('invoices', payload)
  if (!matches(order, q, q.from.id) || !(Date.parse(order.expires_at) > Date.now())) return false
  if (order.status === 'approved') return order.checkout_id === q.id
  if (order.status !== 'open') return false
  const u = await tx.get('users', order.tg_id)
  if (!u || u.is_banned) return false
  if (order.sub_id) {
    const plan = await tx.get('subscriptions', order.sub_id)
    const terms = plan?.enabled && planTerms(plan)
    if (!terms || Object.keys(terms).some(k => terms[k] !== order[k])) return false
  }
  if (isSecret(order)) {
    if (u.secret_bought || u.secret_pending_until > Date.now()) return false
    await tx.put('users', order.tg_id, { ...u, secret_pending_until: Date.now() + SECRET_LOCK })
  }
  await tx.put('invoices', payload, { ...order, status: 'approved', checkout_id: q.id })
  return true
}

export async function preCheckout(q) {
  let ok = false
  try {
    ok = await atomic(tx => approve(tx, q))
  } catch {
    console.error('Pre-checkout validation failed')
  }
  return api.answerPreCheckoutQuery({
    pre_checkout_query_id: q.id, ok,
    ...(!ok ? { error_message: 'Счёт недоступен. Откройте приложение и создайте новый счёт.' } : {}),
  })
}

async function deliver(tx, order, receipt, now) {
  const id = order.tg_id
  if (order.product === 'gift') {
    if (await tx.get('gifts', order.gift_code)) throw Error('Gift ID conflict')
    await tx.put('gifts', order.gift_code, {
      from_tg_id: id, gift_code: order.gift_code, tries: order.tries, stars: order.stars,
      claimed: false, charge_id: receipt.charge_id, created_at: order.created_at, paid_at: stamp(now),
    })
  } else {
    const u = await tx.get('users', id)
    if (!u) throw Error('Missing buyer')
    if (order.sub_id) {
      // Synchronize with plan deletion, but always deliver the approved terms.
      await tx.get('subscriptions', order.sub_id)
      const next = grantPlan(u, order, now, order.invoice_payload)
      if (isSecret(order)) next.secret_pending_until = null
      else order.sub_group = next.sub_group
      await tx.put('users', id, next)
    } else {
      await tx.put('users', id, { ...u, balance: Number(u.balance || 0) + order.tries })
    }
    await rewardPurchase(tx, receipt, now)
  }
  const key = id + ':first_pay'
  if (!(await tx.get('achievements', key))) {
    await tx.put('achievements', key, { user_id: id, code: 'first_pay', earned_at: stamp(now) })
  }
}

async function revoke(tx, order, charge, now) {
  if (order.product === 'gift') {
    const gift = await tx.get('gifts', order.gift_code)
    if (!gift || gift.charge_id !== charge) throw Error('Unlinked gift')
    await tx.put('gifts', gift.gift_code, { ...gift, refunded_at: stamp(now) })
    if (!gift.claimed) return
    const to = await tx.get('users', gift.to_tg_id)
    if (!to) throw Error('Missing gift recipient')
    await tx.put('users', gift.to_tg_id, { ...to, balance: Math.max(0, to.balance - gift.tries) })
  } else {
    const u = await tx.get('users', order.tg_id)
    if (!u) throw Error('Missing buyer')
    const next = order.sub_id ? refundPlan(u, order, now) : { ...u, balance: Math.max(0, u.balance - order.tries) }
    await tx.put('users', order.tg_id, next)
    await reverseRewards(tx, charge, now)
  }
}

// Imported receipts lack an order snapshot. Reverse only identifiable rights.
async function legacyRefund(tx, paid, pay, id, now) {
  const [product, owner, rawCount, giftCode] = pay.invoice_payload.split(':')
  if (String(id) !== owner || Number(paid.tg_id) !== id || product !== paid.product ||
      pay.currency !== 'XTR' || pay.total_amount !== Number(paid.stars)) return false
  const order = { ...paid, gift_code: giftCode, tries: product === 'pack10' ? 10 : Number(rawCount) }
  let review = false
  if (product === 'gift' && giftCode) {
    const gift = await tx.get('gifts', giftCode)
    if (gift && String(gift.from_tg_id) === owner && Number(gift.stars) === pay.total_amount &&
        gift.tries === order.tries && (!gift.charge_id || gift.charge_id === paid.charge_id)) {
      await tx.put('gifts', giftCode, { ...gift, charge_id: paid.charge_id })
      await revoke(tx, order, paid.charge_id, now)
    } else review = true
  } else if (['custom_tries', 'custom_own_tries', 'pack10'].includes(product) && integer(order.tries, 1, 500)) {
    await revoke(tx, order, paid.charge_id, now)
  } else {
    review = true
    await reverseRewards(tx, paid.charge_id, now)
  }
  await tx.put('payments', paid.charge_id, { ...paid, status: 'refunded', refunded_at: stamp(now), review })
  return true
}

async function settle(tx, pay, id, refund, now) {
  const charge = pay.telegram_payment_charge_id
  const prior = await tx.get('payments', charge)
  if (prior && (!refund || prior.refunded_at || prior.status === 'refunded')) return false
  if (prior && !prior.invoice_payload) return legacyRefund(tx, prior, pay, id, now)
  const order = await tx.get('invoices', pay.invoice_payload)
  if (!matches(order, pay, id)) return false
  if (prior) {
    if (prior.invoice_payload !== pay.invoice_payload || order.charge_id !== charge || order.status !== 'paid') return false
    await revoke(tx, order, charge, now)
  } else if (order.status !== 'approved') return false
  const receipt = prior || {
    charge_id: charge, tg_id: id, product: order.product, stars: order.stars,
    tries: order.tries, gift_code: order.gift_code, invoice_payload: order.invoice_payload, created_at: stamp(now),
  }
  // An early refund is terminal, even when Telegram delivers the success later.
  if (!refund) await deliver(tx, order, receipt, now)
  const state = refund ? { status: 'refunded', refunded_at: stamp(now) } : { status: 'paid' }
  await tx.put('payments', charge, { ...receipt, ...state })
  await tx.put('invoices', pay.invoice_payload, { ...order, ...state, charge_id: charge })
  return true
}

// Only handlers/message.js may pass Telegram payment events here.
export async function payment(message) {
  const refund = !!message.refunded_payment
  const pay = message.refunded_payment || message.successful_payment
  const id = refund && (!message.from || message.from.is_bot) ? message.chat?.id : message.from?.id
  if (!integer(id, 1) || !pay?.telegram_payment_charge_id || typeof pay.invoice_payload !== 'string' ||
      !pay.invoice_payload || pay.currency !== 'XTR' || !integer(pay.total_amount, 1)) return false
  return atomic(tx => settle(tx, pay, id, refund, Date.now()))
}
