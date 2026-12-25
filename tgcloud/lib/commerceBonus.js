import { DAY } from './commercePlans.js'

const MIN_STARS = 50
const BONUS_PER_TRY = 3
const FIRST_BUY = 5
const MONTHLY_CAP = 500
const HOLD_DAYS = 14
const TTL_DAYS = 90

// This always runs inside the payment's transaction, including balance changes.
async function record(tx, entry) {
  const id = entry.idempotency_key
  if (await tx.get('bonus_transactions', id)) return
  const key = String(entry.user_id)
  const u = await tx.get('users', key)
  if (!u) throw Error('Missing bonus account')
  await tx.put('bonus_transactions', id, { ...entry, id })
  await tx.put('users', key, { ...u, bonus_balance: Number(u.bonus_balance || 0) + entry.amount })
}

export async function rewardPurchase(tx, receipt, now) {
  const { tg_id, stars, tries, charge_id, product } = receipt
  if (product === 'gift' || stars < MIN_STARS) return
  const ref = await tx.get('referrals', String(tg_id))
  if (!ref || ref.flagged || !['pending', 'confirmed'].includes(ref.status)) return
  const inviter = Number(ref.referrer_id)
  if (!Number.isSafeInteger(inviter) || inviter <= 0 || inviter === Number(tg_id)) return

  // Read both owners before the ledger scan so concurrent purchases compete on
  // their revisions. A retry rechecks the cap and the first-purchase condition.
  const owner = await tx.get('users', String(inviter))
  const buyer = await tx.get('users', String(tg_id))
  if (!buyer || buyer.is_banned) return
  const ledger = await tx.list('bonus_transactions')
  const common = {
    created_at: new Date(now).toISOString(),
    available_at: new Date(now + HOLD_DAYS * DAY).toISOString(),
    expires_at: new Date(now + TTL_DAYS * DAY).toISOString(),
    ref_id: charge_id, seen: false,
  }
  if (owner && !owner.is_banned) {
    const earned = ledger.filter(r =>
      Number(r.user_id) === inviter && r.type === 'earn_purchase' && r.amount > 0 &&
      Date.parse(r.created_at) > now - 30 * DAY
    ).reduce((sum, r) => sum + Number(r.amount), 0)
    const amount = Math.min(tries * BONUS_PER_TRY, MONTHLY_CAP - earned)
    if (amount > 0) await record(tx, {
      ...common, user_id: inviter, amount, type: 'earn_purchase', idempotency_key: 'purchase:' + charge_id,
      meta: { buyer_id: tg_id, tries, stars },
    })
  }
  if (!ledger.some(r => Number(r.user_id) === Number(tg_id) && r.type === 'friend_bonus')) {
    await record(tx, {
      ...common, user_id: tg_id, amount: FIRST_BUY, type: 'friend_bonus',
      idempotency_key: 'friend_bonus:' + charge_id, meta: { referrer_id: inviter, stars },
    })
  }
}

export async function reverseRewards(tx, charge, now) {
  for (const prefix of ['purchase:', 'friend_bonus:']) {
    const source = await tx.get('bonus_transactions', prefix + charge)
    if (!source || !(source.amount > 0)) continue
    await record(tx, {
      user_id: source.user_id, amount: -source.amount, type: 'refund',
      ref_id: charge, idempotency_key: 'refund:' + source.id, seen: true,
      created_at: new Date(now).toISOString(), meta: { ...source.meta, refund_of: source.id },
    })
  }
}
