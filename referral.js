// ============================================================
// referral.js — реферальная система Style Room (версия «БОНУСЫ»)
// Кладётся рядом с server.js (папка gf-backend). Подключается одной
// строкой в server.js: initReferrals({...}) — её менять не нужно.
//
// Механика:
//  • 1 примерка = 10 бонусов. Бонусы — отдельный счёт users.bonus_balance.
//  • 5-й засчитанный друг → рефереру сразу 10 бонусов (1 примерка). Друзья 1–4 и 6+ → 0.
//  • За каждую примерку, купленную другом (покупка от 50⭐) → рефереру 3 бонуса.
//  • Другу за первую покупку → 5 бонусов.
//  • Вывод: 50 бонусов → 5 примерок, только при балансе ≥ 51 (остаток ≥ 1).
//  • Обмен: 10 бонусов → 1 примерка, в любой момент.
//  • Любое изменение bonus_balance идёт ТОЛЬКО вместе с записью в bonus_transactions
//    (одна транзакция БД, idempotency_key UNIQUE).
//  • Бонусы живут 90 дней; крон раз в сутки списывает истёкшие (FIFO).
// users.balance (примерки) меняется только при выводе/обмене.
// ============================================================
import crypto from 'node:crypto';

// ---------- ПРАВИЛА (меняй здесь) ----------
export const REF_CONFIG = {
  BONUSES_PER_TRY: 10,          // 1 примерка = 10 бонусов
  FIRST_N: 5,                   // подарок — на 5-м засчитанном друге
  FIRST_REWARD_TOTAL: 10,       // ...сразу 10 бонусов (= 1 примерка)
  BONUS_PER_TRY: 3,             // рефереру за каждую примерку, купленную другом
  FRIEND_FIRST_BUY_BONUS: 5,    // другу за его первую покупку (0 = выключить)
  MIN_PURCHASE_STARS: 50,       // кэшбэк и бонус только с покупок от N⭐
  STARS_PER_TRY: 10,            // «розничная» цена примерки в ⭐ (если не знаем, сколько примерок куплено)

  MIN_WITHDRAW_BONUSES: 50,     // порог вывода
  WITHDRAW_BONUSES: 50,         // списываем при выводе
  WITHDRAW_TRIES: 5,            // начисляем при выводе
  MIN_REMAINDER_BONUSES: 1,     // после вывода должно остаться ≥ 1 → вывод от 51
  CONVERT_BONUSES: 10,          // мелкий обмен
  CONVERT_TRIES: 1,

  BONUS_TTL_DAYS: 90,           // срок жизни бонусов
  MONTHLY_EARN_CAP: 500,        // максимум бонусов за 30 дней, которые реферер может получить от приглашений/покупок друзей
  WITHDRAW_ALERT_PER_DAY: 3,    // алерт админам, если выводов за сутки больше N

  STAR_RUB: 1.2,                // сколько ₽ ты получаешь с 1 ⭐ (для отчёта)
  COST_PER_TRY_RUB: 4,          // себестоимость примерки (для отчёта) → 1 бонус ≈ 0.4 ₽
  SUSPICIOUS_PER_DAY: 10,       // ≥ N засчитанных друзей за 24ч — алерт админам
  FIRST_FREE_TRIES: 1,          // бесплатные примерки новому юзеру при первом заходе (0 = выключить)

  MILESTONE_STEP: 10,           // оставлено для совместимости, рубежи выключены
  MILESTONE_REWARD: 0,
};

// 🎡 Колесо бонусов (меняй здесь)
export const WHEEL_CONFIG = {
  // w — «вес» приза, сумма весов = 10000 → шанс = w / 100 %. Сейчас среднее ≈ 1.25 бонуса за спин (≈ 0.5 ₽).
  PRIZES: [
    { amount: 0,  w: 5200 },
    { amount: 1,  w: 3000 },
    { amount: 2,  w: 1000 },
    { amount: 5,  w: 500 },
    { amount: 10, w: 250 },
    { amount: 50, w: 50 },     // джекпот, шанс 0.5%
  ],
  MAX_SPINS_PER_DAY: 5,        // всего спинов в сутки (бесплатный + за друзей + платные)
  MONTHLY_CAP: 100,            // максимум бонусов с колеса на человека за 30 дней
  PAID_ENABLED: false,         // платные спины (за 1 примерку / 10 бонусов). По умолчанию ВЫКЛ — включай осознанно
  PAID_BONUSES: 10,            // цена платного спина в бонусах
  ALMOST_CHANCE: 40,           // % «почти джекпот» (только анимация) при выпадении 0 или 1
};

// Сколько бонусов даёт k-й засчитанный друг
export function rewardForPosition(k, C = REF_CONFIG) {
  if (k === C.FIRST_N) return { amount: C.FIRST_REWARD_TOTAL, milestone: false };
  return { amount: 0, milestone: false };
}

// ---------- склонения и тексты (чистые функции — их же использует фронт через ответ API) ----------
function plural(n, one, few, many) {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}
export const bonusWord = (n) => plural(n, 'бонус', 'бонуса', 'бонусов');
export const triesWord = (n) => plural(n, 'примерка', 'примерки', 'примерок');
export const friendsWord = (n) => plural(n, 'друг', 'друга', 'друзей');
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function buildProgressText(confirmed, C = REF_CONFIG) {
  const N = C.FIRST_N, G = C.FIRST_REWARD_TOTAL;
  if (confirmed <= 0) return `Позови первого друга. За ${N} друзей — 1 примерка (${G} бонусов).`;
  if (confirmed < N) return `Засчитано ${confirmed} из ${N}. Осталось ${N - confirmed} — и ${G} бонусов (1 примерка) твои.`;
  if (confirmed === N) return `Готово! Ты получил 1 примерку за ${N} друзей. Дальше — только кэшбэк ${C.BONUS_PER_TRY} бонуса за покупки друзей.`;
  return `Приглашено ${confirmed} ${friendsWord(confirmed)}. Подарок за ${N} друзей уже получен. Дальше — кэшбэк ${C.BONUS_PER_TRY} бонуса с каждой покупки друга.`;
}

// Вывод: 50 → 5 примерок, только при балансе ≥ 51
export function withdrawState(bal, C = REF_CONFIG) {
  const need = C.WITHDRAW_BONUSES + C.MIN_REMAINDER_BONUSES;
  if (bal >= need) return { can_withdraw: true, reason: null, needed: 0, hint: null };
  const needed = need - bal;
  if (bal >= C.MIN_WITHDRAW_BONUSES) {
    return { can_withdraw: false, reason: 'need_remainder', needed, hint: `Нужен ещё ${needed} ${bonusWord(needed)}, чтобы после вывода остался остаток` };
  }
  return { can_withdraw: false, reason: 'below_threshold', needed, hint: `До вывода не хватает ${needed} ${bonusWord(needed)}` };
}

// Обмен: 10 → 1
export function convertState(bal, C = REF_CONFIG) {
  if (bal >= C.CONVERT_BONUSES) return { can_convert: true, hint: null };
  const k = C.CONVERT_BONUSES - bal;
  return { can_convert: false, hint: `До обмена не хватает ${k} ${bonusWord(k)}` };
}

export function friendText(position, granted, C = REF_CONFIG) {
  const N = C.FIRST_N;
  if (position < N) return { kind: 'friend', text: `🎉 Друг засчитан! Осталось ${N - position} до подарка за ${N} друзей.` };
  if (position === N && granted > 0) {
    const t = Math.floor(granted / C.BONUSES_PER_TRY);
    return { kind: 'gift', text: `🎁 Готово! Ты пригласил ${N} друзей и получил ${granted} ${bonusWord(granted)} = ${t} ${triesWord(t)}. Бонусы уже на счету.` };
  }
  return { kind: 'friend', text: `👥 Друг засчитан! Приглашено: ${position}. Дальше — кэшбэк ${C.BONUS_PER_TRY} бонуса с покупок друзей.` };
}
export const purchaseText = (name, bonus) => `💸 ${name} купил(а) примерки — тебе +${bonus} ${bonusWord(bonus)} кэшбэка.`;
export const friendBonusText = (bonus) => `🎁 Подарок за первую покупку по приглашению: +${bonus} ${bonusWord(bonus)}!`;

// ---------- срок жизни (FIFO) ----------
// lots — все положительные записи ledger по порядку (старые первыми), spent — сумма всех списаний.
// Считаем, что списывается всегда «самое старое» — так сгорает ровно то, что реально осталось от старых начислений.
export function remainingLots(lots, spent) {
  let left = Number(spent) || 0;
  const out = [];
  for (const l of lots) {
    let a = Number(l.amount);
    if (left > 0) { const t = Math.min(a, left); a -= t; left -= t; }
    if (a > 0) out.push({ amount: a, expires_at: l.expires_at ? new Date(l.expires_at) : null });
  }
  return out;
}
export function expiringWithin(lots, spent, now = new Date(), withinMs = 0) {
  const limit = now.getTime() + withinMs;
  return remainingLots(lots, spent)
    .filter((l) => l.expires_at && l.expires_at.getTime() <= limit)
    .reduce((s, l) => s + l.amount, 0);
}

const LABELS = {
  earn_wheel: 'Выигрыш на колесе',
  wheel_spin: 'Платный спин колеса',
  earn_friend: 'Подарок за 5 друзей',
  earn_purchase: 'Кэшбэк с покупки друга',
  friend_bonus: 'Подарок за первую покупку',
  withdraw: 'Вывод в примерки',
  convert: 'Обмен на примерку',
  expire: 'Бонусы сгорели',
  manual: 'Корректировка',
};

export function initReferrals({ app, pool, verifyTelegramInitData, sendMessage, logError, giveAchievement, FRONT_URL, BOT_NAME, scheduleExpiry = true }) {
  const C = REF_CONFIG;
  const openKb = { inline_keyboard: [[{ text: '🛍 Открыть Style Room', web_app: { url: FRONT_URL } }]] };

  // ---------- МИГРАЦИИ (идемпотентные, выполняются при старте) ----------
  const ready = (async () => {
    try {
      await pool.query(`CREATE TABLE IF NOT EXISTS referrals (
        invited_id BIGINT PRIMARY KEY,
        referrer_id BIGINT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',       -- pending | confirmed | rejected
        position INT,
        reward INT NOT NULL DEFAULT 0,                -- у новых записей — бонусы, у legacy — примерки
        source TEXT NOT NULL DEFAULT 'app',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        confirmed_at TIMESTAMPTZ
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS referrals_referrer_idx ON referrals (referrer_id, status)`);
      await pool.query(`CREATE TABLE IF NOT EXISTS referral_rewards (
        id SERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL,
        referrer_id BIGINT NOT NULL,
        position INT NOT NULL,
        milestone BOOLEAN NOT NULL DEFAULT FALSE,
        amount INT NOT NULL,                          -- у новых записей — бонусы, у legacy — примерки
        seen BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id)
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS referral_rewards_ref_idx ON referral_rewards (referrer_id, created_at DESC)`);
      // старая таблица кэшбэка (в примерках) — НЕ удаляем и больше не пишем, чтобы не мешать единицы
      await pool.query(`CREATE TABLE IF NOT EXISTS referral_cashback (
        id SERIAL PRIMARY KEY,
        kind TEXT NOT NULL,
        charge_id TEXT NOT NULL,
        referrer_id BIGINT NOT NULL,
        buyer_id BIGINT NOT NULL,
        stars INT NOT NULL DEFAULT 0,
        amount INT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (charge_id, kind)
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS referral_cashback_ref_idx ON referral_cashback (referrer_id)`);
      await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS tries INT`).catch(() => {});
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS free_trial_used BOOLEAN NOT NULL DEFAULT TRUE`);
      await pool.query(`ALTER TABLE users ALTER COLUMN free_trial_used SET DEFAULT FALSE`);

      // 💎 БОНУСЫ
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_balance INT NOT NULL DEFAULT 0`);
      await pool.query(`CREATE TABLE IF NOT EXISTS bonus_transactions (
        id SERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL,
        amount INT NOT NULL,                          -- + начисление, - списание
        type TEXT NOT NULL,                           -- earn_friend | earn_purchase | friend_bonus | withdraw | convert | expire | manual
        ref_id TEXT NULL,                             -- invited_id / charge_id / id вывода
        idempotency_key TEXT UNIQUE NOT NULL,
        expires_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      // два вспомогательных поля: seen — показали ли событие в приложении, meta — ip/устройство, имя покупателя
      await pool.query(`ALTER TABLE bonus_transactions ADD COLUMN IF NOT EXISTS seen BOOLEAN NOT NULL DEFAULT TRUE`);
      await pool.query(`ALTER TABLE bonus_transactions ADD COLUMN IF NOT EXISTS meta JSONB`);
      await pool.query(`CREATE INDEX IF NOT EXISTS bonus_tx_user_idx ON bonus_transactions (user_id, created_at DESC)`);
      await pool.query(`CREATE INDEX IF NOT EXISTS bonus_tx_expires_idx ON bonus_transactions (expires_at) WHERE expires_at IS NOT NULL`);

      // перенос старых рефералов (users.ref_by / ref_rewarded), чтобы счётчики не обнулились
      await pool.query(`INSERT INTO referrals (invited_id, referrer_id, status, position, reward, source, created_at, confirmed_at)
        SELECT tg_id, ref_by,
               CASE WHEN ref_rewarded THEN 'confirmed' ELSE 'pending' END,
               CASE WHEN ref_rewarded THEN ROW_NUMBER() OVER (PARTITION BY ref_by ORDER BY created_at) END,
               CASE WHEN ref_rewarded THEN 1 ELSE 0 END,
               'legacy', COALESCE(created_at, NOW()), CASE WHEN ref_rewarded THEN created_at END
        FROM users WHERE ref_by IS NOT NULL AND ref_by <> tg_id
        ON CONFLICT (invited_id) DO NOTHING`);
      await pool.query(`INSERT INTO referral_rewards (user_id, referrer_id, position, milestone, amount, seen)
        SELECT invited_id, referrer_id, position, FALSE, 1, TRUE FROM referrals
        WHERE source = 'legacy' AND status = 'confirmed' ON CONFLICT (user_id) DO NOTHING`);
      // 🎡 колесо
      await pool.query(`CREATE TABLE IF NOT EXISTS wheel_spins (
        id SERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL,
        spin_type TEXT NOT NULL,                      -- daily | friend | paid_try | paid_bonus
        prize INT NOT NULL,
        credited INT NOT NULL DEFAULT 0,              -- сколько реально начислено (с учётом месячного лимита)
        is_jackpot BOOLEAN NOT NULL DEFAULT FALSE,
        is_almost BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS wheel_spins_user_idx ON wheel_spins (user_id, created_at DESC)`);
      console.log('[referral] init ok');
    } catch (e) { console.error('[referral] init', e.message); }
  })();

  // ---------- ХЕЛПЕРЫ ----------
  async function withTx(fn) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const r = await fn(db);
      await db.query('COMMIT');
      return r;
    } catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; }
    finally { db.release(); }
  }

  // Единственный способ НАЧИСЛИТЬ бонусы: запись в ledger + кэш в users.bonus_balance.
  // Вызывать только внутри транзакции (db — клиент). Возвращает id записи или null, если такой ключ уже был.
  async function addBonus(db, { userId, amount, type, refId = null, key, ttlDays = C.BONUS_TTL_DAYS, seen = true, meta = null }) {
    if (!Number.isInteger(amount) || amount <= 0) return null;
    const ins = await db.query(
      `INSERT INTO bonus_transactions (user_id, amount, type, ref_id, idempotency_key, expires_at, seen, meta)
       VALUES ($1,$2,$3,$4,$5, CASE WHEN $6::int IS NULL THEN NULL ELSE NOW() + make_interval(days => $6::int) END, $7, $8::jsonb)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [userId, amount, type, refId, key, ttlDays, seen, meta ? JSON.stringify(meta) : null]);
    if (!ins.rowCount) return null;
    await db.query('UPDATE users SET bonus_balance = bonus_balance + $1 WHERE tg_id = $2', [amount, userId]);
    return ins.rows[0].id;
  }

  // Сколько бонусов реферер ещё может получить за последние 30 дней (антифрод-лимит). Вызывать под FOR UPDATE юзера.
  async function capRoom(db, userId) {
    const r = await db.query(
      `SELECT COALESCE(SUM(amount),0)::int AS s FROM bonus_transactions
       WHERE user_id = $1 AND type IN ('earn_friend','earn_purchase') AND created_at > NOW() - INTERVAL '30 days'`, [userId]);
    return Math.max(0, C.MONTHLY_EARN_CAP - r.rows[0].s);
  }

  async function alertAdmins(text) {
    try {
      const admins = await pool.query('SELECT tg_id FROM users WHERE is_admin = TRUE');
      for (const a of admins.rows) sendMessage(a.tg_id, text).catch(() => {});
    } catch {}
  }

  async function validInviter(id, tgId) {
    if (!Number.isSafeInteger(id) || id <= 0 || id === tgId) return null;   // нельзя пригласить себя
    const r = await pool.query('SELECT is_banned FROM users WHERE tg_id = $1', [id]);
    if (!r.rows.length || r.rows[0].is_banned) return null;
    return id;
  }

  async function resolveInviter(tgId, refCode) {
    await ready;
    const pre = await pool.query('SELECT referrer_id FROM referrals WHERE invited_id = $1', [tgId]);
    if (pre.rows.length) return validInviter(Number(pre.rows[0].referrer_id), tgId);
    if (typeof refCode === 'string' && refCode.startsWith('ref_')) return validInviter(Number(refCode.slice(4).split('_')[0]), tgId);
    return null;
  }

  async function register(referrerId, invitedId, source = 'app') {
    await ready;
    if (!referrerId || !invitedId || Number(referrerId) === Number(invitedId)) return false;
    const r = await pool.query(
      `INSERT INTO referrals (invited_id, referrer_id, source) VALUES ($1,$2,$3) ON CONFLICT (invited_id) DO NOTHING RETURNING invited_id`,
      [invitedId, referrerId, source]);
    return r.rowCount > 0;
  }

  async function registerFromBotStart(payload, fromId) {
    await ready;
    const inviter = await validInviter(Number(String(payload).slice(4)), fromId);
    if (!inviter) return false;
    const exists = await pool.query('SELECT 1 FROM users WHERE tg_id = $1', [fromId]);
    if (exists.rows.length) return false;
    return register(inviter, fromId, 'bot');
  }

  function triesPhrase(n) {
    return `${n} ${plural(n, 'бесплатная примерка', 'бесплатные примерки', 'бесплатных примерок')}`;
  }
  function notifyFirstVisit(tgId, tries) {
    if (!tries || tries <= 0) return;
    const verb = tries === 1 ? 'доступна' : 'доступны';
    sendMessage(tgId, `🎁 Вам ${verb} ${triesPhrase(tries)}. Попробуйте прямо сейчас!`, openKb).catch(() => {});
  }

  // ---------- ПОДТВЕРЖДЕНИЕ ПРИГЛАШЕНИЯ (после первой успешной примерки приглашённого) ----------
  async function confirmOnFirstTryon(invitedId) {
    try {
      await ready;
      const p = await pool.query(`SELECT referrer_id FROM referrals WHERE invited_id = $1 AND status = 'pending'`, [invitedId]);
      if (!p.rows.length) return null;                       // не приглашённый или уже засчитан — идемпотентно
      const referrerId = Number(p.rows[0].referrer_id);

      const res = await withTx(async (db) => {
        // блокируем реферера: друзья засчитываются строго по очереди, позиция без гонок
        const ref = await db.query('SELECT tg_id, is_banned FROM users WHERE tg_id = $1 FOR UPDATE', [referrerId]);
        const claim = await db.query(
          `UPDATE referrals SET status = 'confirmed', confirmed_at = NOW() WHERE invited_id = $1 AND status = 'pending' RETURNING invited_id`, [invitedId]);
        if (!claim.rowCount) return null;                     // параллельный вызов уже засчитал
        if (!ref.rows.length || ref.rows[0].is_banned) {
          await db.query(`UPDATE referrals SET status = 'rejected' WHERE invited_id = $1`, [invitedId]);
          return null;
        }
        const cnt = await db.query(`SELECT COUNT(*)::int AS c FROM referrals WHERE referrer_id = $1 AND status = 'confirmed'`, [referrerId]);
        const position = cnt.rows[0].c;                       // текущий уже включён
        const { amount } = rewardForPosition(position);

        let granted = 0;
        if (amount > 0) {
          const give = Math.min(amount, await capRoom(db, referrerId));
          if (give > 0) {
            const id = await addBonus(db, {
              userId: referrerId, amount: give, type: 'earn_friend', refId: String(invitedId),
              key: `friend:${invitedId}`, meta: { invited_id: invitedId, position },
            });
            if (id) granted = give;
          }
        }
        await db.query(`UPDATE referrals SET position = $2, reward = $3 WHERE invited_id = $1`, [invitedId, position, granted]);
        await db.query(
          `INSERT INTO referral_rewards (user_id, referrer_id, position, milestone, amount) VALUES ($1,$2,$3,FALSE,$4)`,
          [invitedId, referrerId, position, granted]);
        await db.query('UPDATE users SET ref_rewarded = TRUE WHERE tg_id = $1', [invitedId]);
        return { position, granted };
      });
      if (!res) return null;
      const { position, granted } = res;
      console.log(`[referral] confirmed referrer=${referrerId} invited=${invitedId} pos=${position} +${granted} бонусов`);

      sendMessage(referrerId, friendText(position, granted).text, openKb).catch(() => {});
      giveAchievement?.(referrerId, 'first_ref');
      if (position >= 3) giveAchievement?.(referrerId, 'three_refs');

      // мониторинг накрутки
      const day = await pool.query(
        `SELECT COUNT(*)::int AS c FROM referrals WHERE referrer_id = $1 AND status = 'confirmed' AND confirmed_at > NOW() - INTERVAL '24 hours'`, [referrerId]);
      if (day.rows[0].c === C.SUSPICIOUS_PER_DAY) {
        await alertAdmins(`⚠️ <b>Реферальный алерт</b>\n\nЮзер <code>${referrerId}</code>: ${C.SUSPICIOUS_PER_DAY} засчитанных друзей за 24ч.\nПроверь: /refaudit`);
      }
      return { referrerId, position, amount: granted, milestone: false };
    } catch (e) {
      logError('referral-confirm', e.message);
      return null;                                           // ошибка рефералки не должна ломать примерку
    }
  }

  // ---------- 💸 ПОКУПКА ПРИГЛАШЁННОГО: бонусы пригласившему (+ бонус другу) ----------
  // Вызывается из server.js после успешной оплаты. Безопасно вызывать повторно (ключи 'purchase:'/'friend_bonus:' + charge_id).
  async function onPurchase({ buyerId, chargeId, stars, productType, tries = 0 }) {
    try {
      await ready;
      if (!buyerId || !chargeId || !(stars > 0) || productType === 'gift') return null;
      // сколько примерок куплено
      let boughtTries = Number(tries) || 0;
      if (!boughtTries && String(productType).startsWith('sub_')) {
        const sr = await pool.query('SELECT tries FROM subscriptions WHERE id = $1', [String(productType).replace('sub_', '')]).catch(() => null);
        boughtTries = Number(sr?.rows?.[0]?.tries) || 0;
      }
      if (boughtTries > 0) await pool.query('UPDATE payments SET tries = $1 WHERE charge_id = $2', [boughtTries, chargeId]).catch(() => {});
      if (stars < C.MIN_PURCHASE_STARS) return null;             // слишком маленькая покупка — без бонусов
      if (!boughtTries) boughtTries = Math.floor(stars / C.STARS_PER_TRY);

      const r = await pool.query(`SELECT referrer_id FROM referrals WHERE invited_id = $1 AND status IN ('pending','confirmed')`, [buyerId]);
      if (!r.rows.length) return null;                          // пришёл не по приглашению
      const referrerId = Number(r.rows[0].referrer_id);
      const bu = await pool.query('SELECT first_name FROM users WHERE tg_id = $1', [buyerId]);
      const buyerName = bu.rows[0]?.first_name || 'Друг';

      const out = await withTx(async (db) => {
        const res = { cashback: 0, friendBonus: 0 };
        // 1) бонусы пригласившему: BONUS_PER_TRY за каждую купленную примерку
        const ref = await db.query('SELECT is_banned FROM users WHERE tg_id = $1 FOR UPDATE', [referrerId]);
        if (C.BONUS_PER_TRY > 0 && ref.rows.length && !ref.rows[0].is_banned) {
          const want = boughtTries * C.BONUS_PER_TRY;
          const give = Math.min(want, await capRoom(db, referrerId));
          if (give > 0) {
            const id = await addBonus(db, {
              userId: referrerId, amount: give, type: 'earn_purchase', refId: String(chargeId),
              key: `purchase:${chargeId}`, seen: false, meta: { buyer_id: buyerId, tries: boughtTries, stars },
            });
            if (id) res.cashback = give;
          }
        }
        // 2) другу — за его самую первую покупку (один раз за всё время)
        if (C.FRIEND_FIRST_BUY_BONUS > 0) {
          const cnt = await db.query('SELECT COUNT(*)::int AS c FROM payments WHERE tg_id = $1', [buyerId]);
          const had = await db.query(`SELECT 1 FROM bonus_transactions WHERE user_id = $1 AND type = 'friend_bonus' LIMIT 1`, [buyerId]);
          if (cnt.rows[0].c === 1 && !had.rowCount) {
            await db.query('SELECT 1 FROM users WHERE tg_id = $1 FOR UPDATE', [buyerId]);
            const id = await addBonus(db, {
              userId: buyerId, amount: C.FRIEND_FIRST_BUY_BONUS, type: 'friend_bonus', refId: String(chargeId),
              key: `friend_bonus:${chargeId}`, seen: false, meta: { referrer_id: referrerId, stars },
            });
            if (id) res.friendBonus = C.FRIEND_FIRST_BUY_BONUS;
          }
        }
        return res;
      });

      if (out.cashback > 0) {
        sendMessage(referrerId, purchaseText(`<b>${esc(buyerName)}</b>`, out.cashback), openKb).catch(() => {});
        console.log(`[referral] purchase referrer=${referrerId} buyer=${buyerId} +${out.cashback} бонусов`);
      }
      if (out.friendBonus > 0) sendMessage(buyerId, friendBonusText(out.friendBonus), openKb).catch(() => {});
      return { referrerId, ...out };
    } catch (e) { logError('referral-purchase', e.message); return null; }   // ошибка рефералки не должна ломать оплату
  }

  // ---------- СВОДКА ДЛЯ ПРИЛОЖЕНИЯ ----------
  async function getSummary(tgId) {
    await ready;
    const cnt = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'confirmed')::int AS confirmed,
              COUNT(*) FILTER (WHERE status = 'pending')::int AS pending
       FROM referrals WHERE referrer_id = $1`, [tgId]);
    const un = await pool.query(
      `SELECT id, position, milestone, amount FROM referral_rewards WHERE referrer_id = $1 AND seen = FALSE ORDER BY id ASC LIMIT 20`, [tgId]);
    const u = await pool.query('SELECT balance, bonus_balance, free_trial_used FROM users WHERE tg_id = $1', [tgId]);
    const led = await pool.query(`SELECT id, amount, type, expires_at, seen, meta FROM bonus_transactions WHERE user_id = $1 ORDER BY created_at, id`, [tgId]);

    let earnedFriend = 0, earnedPurchase = 0, spent = 0;
    const lots = [], buyers = new Set(), evRows = [];
    for (const r of led.rows) {
      const a = Number(r.amount);
      if (a > 0) {
        lots.push({ amount: a, expires_at: r.expires_at });
        if (r.type === 'earn_friend') earnedFriend += a;
        if (r.type === 'earn_purchase') { earnedPurchase += a; if (r.meta?.buyer_id) buyers.add(String(r.meta.buyer_id)); }
        if (!r.seen) evRows.push(r);
      } else spent += -a;
    }
    // события покупок, которые ещё не показывали в приложении (текст — готовый)
    let unseenEvents = [];
    if (evRows.length) {
      const ids = [...new Set(evRows.map((r) => r.meta?.buyer_id).filter(Boolean).map(Number))];
      const names = ids.length ? (await pool.query('SELECT tg_id, first_name FROM users WHERE tg_id = ANY($1::bigint[])', [ids])).rows : [];
      const nameOf = new Map(names.map((x) => [Number(x.tg_id), x.first_name]));
      unseenEvents = evRows.slice(0, 20).map((r) => ({
        id: r.id, type: r.type, amount: Number(r.amount),
        text: r.type === 'earn_purchase' ? purchaseText(nameOf.get(Number(r.meta?.buyer_id)) || 'Друг', Number(r.amount)) : friendBonusText(Number(r.amount)),
      }));
    }

    const confirmed = cnt.rows[0].confirmed;
    const bal = u.rows[0]?.bonus_balance ?? 0;
    const w = withdrawState(bal), cv = convertState(bal);
    const earnedBonuses = earnedFriend + earnedPurchase;
    const expSoon = expiringWithin(lots, spent, new Date(), 7 * 86400000);
    const triesEq = Math.floor(bal / C.BONUSES_PER_TRY);

    return {
      // --- старые поля (контракт сохранён) ---
      referralCount: confirmed,
      pendingReferrals: cnt.rows[0].pending,
      earnedTries: Math.floor(earnedBonuses / C.BONUSES_PER_TRY),
      cashbackEarned: Math.floor(earnedPurchase / C.BONUSES_PER_TRY),
      friendsBought: buyers.size,
      cashbackPercent: 0,                                   // кэшбэк в % больше не используется
      friendBuyBonus: C.FRIEND_FIRST_BUY_BONUS,
      nextMilestone: C.FIRST_N,
      remainingToMilestone: Math.max(0, C.FIRST_N - confirmed),
      milestoneReward: 0,
      firstN: C.FIRST_N,
      firstReward: 0,
      balance: u.rows[0]?.balance ?? 0,
      freeTrialUsed: !!u.rows[0]?.free_trial_used,
      link: `https://t.me/${BOT_NAME}?start=ref_${tgId}`,
      unseen: un.rows.map((x) => ({ ...x, ...friendText(x.position, x.amount) })),   // + kind ('friend'|'gift') и готовый text
      // --- новые поля ---
      bonus_balance: bal,
      bonus_in_tries: triesEq,
      bonuses_per_try: C.BONUSES_PER_TRY,
      first_n: C.FIRST_N,
      first_reward_total: C.FIRST_REWARD_TOTAL,
      bonus_per_try: C.BONUS_PER_TRY,
      friend_first_buy_bonus: C.FRIEND_FIRST_BUY_BONUS,
      min_purchase_stars: C.MIN_PURCHASE_STARS,
      confirmed,
      friends_to_fifth: Math.max(0, C.FIRST_N - confirmed),
      progress_text: buildProgressText(confirmed),
      balance_text: `У тебя ${bal} ${bonusWord(bal)} = ${triesEq} ${triesWord(triesEq)} (${C.BONUSES_PER_TRY} бонусов = 1 примерка)`,
      earned_bonuses: earnedBonuses,
      cashback_bonuses_earned: earnedPurchase,
      can_withdraw: w.can_withdraw,
      reason_cannot_withdraw: w.reason,
      withdraw_hint: w.hint,
      needed_for_withdraw: Math.max(0, C.WITHDRAW_BONUSES + C.MIN_REMAINDER_BONUSES - bal),
      withdraw_bonuses: C.WITHDRAW_BONUSES,
      withdraw_tries: C.WITHDRAW_TRIES,
      can_convert: cv.can_convert,
      convert_hint: cv.hint,
      convert_bonuses: C.CONVERT_BONUSES,
      convert_tries: C.CONVERT_TRIES,
      bonuses_expiring_soon: expSoon,
      bonus_ttl_days: C.BONUS_TTL_DAYS,
      unseen_events: unseenEvents,
    };
  }

  // ---------- ЭНДПОИНТЫ ----------
  const authed = (req, res) => {
    const tgUser = verifyTelegramInitData(req.body?.initData || '');
    if (!tgUser) { res.status(401).json({ error: 'Unauthorized' }); return null; }
    return tgUser;
  };
  const cleanReqId = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : null);
  const clientMeta = (req) => ({ ip: req.ip || null, ua: String(req.headers?.['user-agent'] || '').slice(0, 200) });

  app.post('/api/referral/info', async (req, res) => {
    const tgUser = authed(req, res); if (!tgUser) return;
    try { res.json({ success: true, ...(await getSummary(tgUser.id)) }); }
    catch (e) { logError('referral-info', e.message); res.status(500).json({ error: 'Server error' }); }
  });

  // Список приглашённых (pending + confirmed); will_reward = засчитан в прогресс до подарка
  app.post('/api/referral/list', async (req, res) => {
    const tgUser = authed(req, res); if (!tgUser) return;
    try {
      await ready;
      const r = await pool.query(
        `SELECT r.invited_id, r.status, r.reward, r.position, r.created_at, r.confirmed_at, u.first_name, u.photo_url,
                b.amount AS reward_bonuses
         FROM referrals r
         LEFT JOIN users u ON u.tg_id = r.invited_id
         LEFT JOIN bonus_transactions b ON b.idempotency_key = 'friend:' || r.invited_id::text
         WHERE r.referrer_id = $1 AND r.status IN ('pending','confirmed')
         ORDER BY r.created_at DESC LIMIT 200`, [tgUser.id]);
      res.json({
        success: true,
        items: r.rows.map((x) => ({
          ...x,
          invited_id: String(x.invited_id),
          reward_bonuses: x.reward_bonuses ? Number(x.reward_bonuses) : 0,
          will_reward: x.status === 'confirmed' && x.position != null && x.position <= C.FIRST_N,
        })),
      });
    } catch (e) { logError('referral-list', e.message); res.status(500).json({ error: 'Server error' }); }
  });

  // Отметить показанным: ids — награды за друзей, event_ids — события покупок
  app.post('/api/referral/seen', async (req, res) => {
    const tgUser = authed(req, res); if (!tgUser) return;
    const toInts = (v) => (Array.isArray(v) ? v : []).map(Number).filter(Number.isInteger).slice(0, 50);
    const ids = toInts(req.body?.ids), eventIds = toInts(req.body?.event_ids);
    try {
      if (ids.length) await pool.query('UPDATE referral_rewards SET seen = TRUE WHERE referrer_id = $1 AND id = ANY($2)', [tgUser.id, ids]);
      if (eventIds.length) await pool.query('UPDATE bonus_transactions SET seen = TRUE WHERE user_id = $1 AND id = ANY($2)', [tgUser.id, eventIds]);
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'Server error' }); }
  });

  // Общий код вывода/обмена: блокируем строку юзера, проверяем, списываем бонусы, начисляем примерки, пишем ledger
  async function redeem(req, res, { type, bonuses, tries, stateOf }) {
    const tgUser = authed(req, res); if (!tgUser) return;
    try {
      await ready;
      const reqId = cleanReqId(req.body?.requestId);       // защита от двойного нажатия/повтора запроса
      const out = await withTx(async (db) => {
        const u = await db.query('SELECT bonus_balance, is_banned FROM users WHERE tg_id = $1 FOR UPDATE', [tgUser.id]);
        if (!u.rows.length) return { code: 404, body: { success: false, error: 'Пользователь не найден' } };
        if (u.rows[0].is_banned) return { code: 403, body: { success: false, error: 'Недоступно' } };
        const bal = u.rows[0].bonus_balance;
        const key = reqId ? `${type}:${tgUser.id}:${reqId}` : `${type}:${tgUser.id}:${Date.now()}:${crypto.randomUUID()}`;
        if (reqId) {
          const dup = await db.query('SELECT 1 FROM bonus_transactions WHERE idempotency_key = $1', [key]);
          if (dup.rowCount) return { code: 200, body: { success: true, duplicate: true, tries_added: 0, bonus_left: bal } };
        }
        const st = stateOf(bal);
        if (!(st.can_withdraw ?? st.can_convert)) {
          return { code: 400, body: { success: false, error: st.hint, reason: st.reason ?? 'below_threshold', needed: st.needed ?? undefined } };
        }
        await db.query(
          `INSERT INTO bonus_transactions (user_id, amount, type, ref_id, idempotency_key, meta) VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
          [tgUser.id, -bonuses, type, key, key, JSON.stringify({ ...clientMeta(req), tries })]);
        const up = await db.query(
          `UPDATE users SET bonus_balance = bonus_balance - $1, balance = balance + $2 WHERE tg_id = $3 RETURNING bonus_balance, balance`,
          [bonuses, tries, tgUser.id]);
        return { code: 200, done: true, body: { success: true, tries_added: tries, bonus_left: up.rows[0].bonus_balance, balance: up.rows[0].balance } };
      });

      if (out.done && type === 'withdraw') {
        const c = (await pool.query(
          `SELECT COUNT(*)::int AS c FROM bonus_transactions WHERE user_id = $1 AND type = 'withdraw' AND created_at > NOW() - INTERVAL '24 hours'`, [tgUser.id])).rows[0].c;
        if (c === C.WITHDRAW_ALERT_PER_DAY + 1) {
          await alertAdmins(`⚠️ <b>Много выводов бонусов</b>\n\nЮзер <code>${tgUser.id}</code>: ${c} вывода за 24ч.\nПроверь: /refaudit`);
        }
      }
      const info = out.code === 200 ? await getSummary(tgUser.id).catch(() => null) : null;
      res.status(out.code).json({ ...out.body, ...(info ? { info } : {}) });
    } catch (e) { logError(`referral-${type}`, e.message); res.status(500).json({ success: false, error: 'Server error' }); }
  }

  // Вывод: 50 бонусов → 5 примерок, только при балансе ≥ 51
  app.post('/api/referral/withdraw', (req, res) =>
    redeem(req, res, { type: 'withdraw', bonuses: C.WITHDRAW_BONUSES, tries: C.WITHDRAW_TRIES, stateOf: (b) => withdrawState(b) }));

  // Обмен: 10 бонусов → 1 примерка, в любой момент
  app.post('/api/referral/convert', (req, res) =>
    redeem(req, res, { type: 'convert', bonuses: C.CONVERT_BONUSES, tries: C.CONVERT_TRIES, stateOf: (b) => convertState(b) }));

  // История бонусов (последние 20 операций)
  app.post('/api/referral/withdraw_history', async (req, res) => {
    const tgUser = authed(req, res); if (!tgUser) return;
    try {
      await ready;
      const r = await pool.query(
        `SELECT id, amount, type, created_at, expires_at FROM bonus_transactions
         WHERE user_id = $1 AND type IN ('earn_friend','earn_purchase','friend_bonus','earn_wheel','wheel_spin','withdraw','convert','expire')
         ORDER BY created_at DESC, id DESC LIMIT 20`, [tgUser.id]);
      res.json({ success: true, items: r.rows.map((x) => ({ ...x, amount: Number(x.amount), label: LABELS[x.type] || x.type })) });
    } catch (e) { logError('referral-history', e.message); res.status(500).json({ error: 'Server error' }); }
  });

  // ---------- СГОРАНИЕ БОНУСОВ (крон раз в сутки, FIFO) ----------
  async function runExpiry() {
    await ready;
    const cand = await pool.query(`SELECT DISTINCT user_id FROM bonus_transactions WHERE amount > 0 AND expires_at IS NOT NULL AND expires_at <= NOW()`);
    let users = 0, total = 0;
    for (const { user_id } of cand.rows) {
      try {
        const n = await withTx(async (db) => {
          const u = await db.query('SELECT bonus_balance FROM users WHERE tg_id = $1 FOR UPDATE', [user_id]);
          if (!u.rows.length) return 0;
          const lots = (await db.query(`SELECT amount, expires_at FROM bonus_transactions WHERE user_id = $1 AND amount > 0 ORDER BY created_at, id`, [user_id])).rows;
          const spent = (await db.query(`SELECT COALESCE(-SUM(amount),0)::int AS s FROM bonus_transactions WHERE user_id = $1 AND amount < 0`, [user_id])).rows[0].s;
          const expired = Math.min(expiringWithin(lots, spent, new Date(), 0), u.rows[0].bonus_balance);
          if (expired <= 0) return 0;
          const key = `expire:${user_id}:${new Date().toISOString().slice(0, 10)}:${spent}`;
          const ins = await db.query(
            `INSERT INTO bonus_transactions (user_id, amount, type, idempotency_key) VALUES ($1,$2,'expire',$3) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
            [user_id, -expired, key]);
          if (!ins.rowCount) return 0;
          await db.query('UPDATE users SET bonus_balance = bonus_balance - $1 WHERE tg_id = $2', [expired, user_id]);
          return expired;
        });
        if (n > 0) { users++; total += n; }
      } catch (e) { logError('referral-expire', e.message); }
    }
    if (total) console.log(`[referral] expired ${total} бонусов у ${users} юзеров`);
    return { users, total };
  }

  if (scheduleExpiry) {
    import('node-cron').then(({ default: cron }) => {
      cron.schedule('15 3 * * *', () => runExpiry().catch((e) => logError('referral-expire', e.message)));
    }).catch((e) => console.error('[referral] cron не запущен:', e.message));
  }

  // ============================================================
  // 🎡 КОЛЕСО БОНУСОВ
  // Приз выбирает ТОЛЬКО сервер (crypto.randomInt), анимация на фронте от него не зависит.
  // Выигрыш идёт в тот же счёт бонусов (type earn_wheel, живёт 90 дней), 10 бонусов = 1 примерка.
  // Сутки считаются по Москве. Один пользователь не может крутить параллельно (блокировка строки).
  // ============================================================
  const W = WHEEL_CONFIG;
  const W_TOTAL = W.PRIZES.reduce((s, p) => s + p.w, 0);
  const W_EV = W.PRIZES.reduce((s, p) => s + p.amount * p.w, 0) / W_TOTAL;
  const DAY0 = `(date_trunc('day', NOW() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow')`;
  const pickPrize = () => {
    let x = crypto.randomInt(0, W_TOTAL);
    for (const p of W.PRIZES) { if (x < p.w) return p.amount; x -= p.w; }
    return 0;
  };
  const prizeList = () => W.PRIZES.map((p) => ({ amount: p.amount, chance: p.w / 100 })).sort((a, b) => a.amount - b.amount);

  async function wheelInfo(tgId, db = pool) {
    await ready;
    const u = (await db.query('SELECT balance, bonus_balance, is_admin FROM users WHERE tg_id = $1', [tgId])).rows[0] || {};
    const t = (await db.query(`SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE spin_type = 'daily')::int AS daily FROM wheel_spins WHERE user_id = $1 AND created_at >= ${DAY0}`, [tgId])).rows[0];
    const nr = (await db.query(`SELECT ${DAY0} + INTERVAL '1 day' AS nr`)).rows[0].nr;
    const f = (await db.query(`SELECT (SELECT COUNT(*) FROM referrals WHERE referrer_id = $1 AND status = 'confirmed')::int AS conf, (SELECT COUNT(*) FROM wheel_spins WHERE user_id = $1 AND spin_type = 'friend')::int AS used`, [tgId])).rows[0];
    const m = (await db.query(`SELECT COALESCE(SUM(credited) FILTER (WHERE created_at > NOW() - INTERVAL '30 days'),0)::int AS month, COALESCE(SUM(credited),0)::int AS total FROM wheel_spins WHERE user_id = $1`, [tgId])).rows[0];
    const days = new Set((await db.query(`SELECT DISTINCT to_char(created_at AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD') AS d FROM wheel_spins WHERE user_id = $1 AND created_at > NOW() - INTERVAL '40 days'`, [tgId])).rows.map((x) => x.d));
    const today = (await db.query(`SELECT to_char(NOW() AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD') AS d`)).rows[0].d;
    let cur = new Date(`${today}T00:00:00Z`), streak = 0;
    if (!days.has(today)) cur = new Date(cur.getTime() - 86400000);
    while (days.has(cur.toISOString().slice(0, 10))) { streak++; cur = new Date(cur.getTime() - 86400000); }
    const soc = (await db.query(`SELECT COUNT(DISTINCT user_id)::int AS c, COALESCE(SUM(credited),0)::int AS s FROM wheel_spins WHERE created_at >= ${DAY0}`)).rows[0];
    const jp = (await db.query(`SELECT EXTRACT(DAY FROM NOW() - MAX(created_at))::int AS d FROM wheel_spins WHERE is_jackpot`)).rows[0].d;
    const feed = (await db.query(`SELECT credited AS amount, EXTRACT(EPOCH FROM NOW() - created_at)::int AS ago_sec FROM wheel_spins WHERE created_at > NOW() - INTERVAL '24 hours' AND credited >= 2 ORDER BY id DESC LIMIT 8`)).rows;

    const spinsLeft = Math.max(0, W.MAX_SPINS_PER_DAY - t.n);
    const friendAvail = Math.max(0, f.conf - f.used);
    return {
      success: true,
      is_admin: u.is_admin === true,
      spins_today: t.n, max_spins_today: W.MAX_SPINS_PER_DAY, spins_left: spinsLeft,
      free_available: t.daily === 0 && spinsLeft > 0,
      friend_available: friendAvail,
      friends_to_next_spin: 1,
      paid_enabled: W.PAID_ENABLED,
      can_buy_tries: W.PAID_ENABLED && (u.balance || 0) >= 1,
      can_buy_bonuses: W.PAID_ENABLED && (u.bonus_balance || 0) >= W.PAID_BONUSES,
      bonus_balance: u.bonus_balance || 0,
      total_won_all_time: m.total, monthly_won: m.month, monthly_limit: W.MONTHLY_CAP,
      streak, next_reset: nr,
      prizes: prizeList(),
      today_winners_count: soc.c, today_won_total: soc.s,
      last_jackpot_days_ago: jp,
      feed: feed.map((x) => ({ amount: Number(x.amount), ago_sec: Number(x.ago_sec) })),
    };
  }

  app.post('/api/wheel/info', async (req, res) => {
    const tgUser = authed(req, res); if (!tgUser) return;
    try { res.json(await wheelInfo(tgUser.id)); }
    catch (e) { logError('wheel-info', e.message); res.status(500).json({ success: false, error: 'Server error' }); }
  });

  app.post('/api/wheel/spin', async (req, res) => {
    const tgUser = authed(req, res); if (!tgUser) return;
    const payWith = String(req.body?.pay_with || 'free');
    try {
      await ready;
      const fail = (code, error) => ({ code, body: { success: false, error } });
      const out = await withTx(async (db) => {
        const u = await db.query('SELECT is_banned FROM users WHERE tg_id = $1 FOR UPDATE', [tgUser.id]);   // блокировка: параллельные спины встают в очередь
        if (!u.rows.length) return fail(404, 'Пользователь не найден');
        if (u.rows[0].is_banned) return fail(403, 'Недоступно');
        const info = await wheelInfo(tgUser.id, db);
        if (info.spins_left <= 0) return fail(400, 'На сегодня всё. Завтра — новый бесплатный спин!');

        let spinType;
        if (payWith === 'free') {
          if (!info.free_available) return fail(400, 'Бесплатный спин на сегодня уже использован');
          spinType = 'daily';
        } else if (payWith === 'friend') {
          if (!(info.friend_available > 0)) return fail(400, 'Нет спинов за друзей');
          spinType = 'friend';
        } else if (payWith === 'tries') {
          if (!info.can_buy_tries) return fail(400, 'Недоступно');
          await db.query('UPDATE users SET balance = balance - 1 WHERE tg_id = $1', [tgUser.id]);
          spinType = 'paid_try';
        } else if (payWith === 'bonuses') {
          if (!info.can_buy_bonuses) return fail(400, 'Недостаточно бонусов');
          const key = `wheel_spin:${tgUser.id}:${crypto.randomUUID()}`;
          await db.query(`INSERT INTO bonus_transactions (user_id, amount, type, idempotency_key) VALUES ($1,$2,'wheel_spin',$3)`, [tgUser.id, -W.PAID_BONUSES, key]);
          await db.query('UPDATE users SET bonus_balance = bonus_balance - $1 WHERE tg_id = $2', [W.PAID_BONUSES, tgUser.id]);
          spinType = 'paid_bonus';
        } else return fail(400, 'Неизвестный способ оплаты');

        const prize = pickPrize();
        const almost = prize <= 1 && crypto.randomInt(0, 100) < W.ALMOST_CHANCE;
        const credited = Math.min(prize, Math.max(0, W.MONTHLY_CAP - info.monthly_won));
        const ins = await db.query(
          `INSERT INTO wheel_spins (user_id, spin_type, prize, credited, is_jackpot, is_almost) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [tgUser.id, spinType, prize, credited, prize === 50, almost]);
        if (credited > 0) await addBonus(db, { userId: tgUser.id, amount: credited, type: 'earn_wheel', refId: String(ins.rows[0].id), key: `wheel:${ins.rows[0].id}` });
        const bal = (await db.query('SELECT balance FROM users WHERE tg_id = $1', [tgUser.id])).rows[0].balance;
        return { code: 200, body: { success: true, prize, credited, capped: credited < prize, is_jackpot: prize === 50, is_almost: almost, balance: bal } };
      });
      const info = out.code === 200 ? await wheelInfo(tgUser.id).catch(() => null) : null;
      res.status(out.code).json({ ...out.body, ...(info ? { info } : {}) });
    } catch (e) { logError('wheel-spin', e.message); res.status(500).json({ success: false, error: 'Server error' }); }
  });

  app.post('/api/wheel/history', async (req, res) => {
    const tgUser = authed(req, res); if (!tgUser) return;
    try {
      await ready;
      const r = await pool.query(`SELECT id, created_at, spin_type, credited FROM wheel_spins WHERE user_id = $1 ORDER BY id DESC LIMIT 20`, [tgUser.id]);
      res.json({ success: true, items: r.rows });
    } catch (e) { logError('wheel-history', e.message); res.status(500).json({ success: false, error: 'Server error' }); }
  });

  // ----- админ: тест колеса (только users.is_admin) -----
  async function wheelAdmin(req, res) {
    const tgUser = authed(req, res); if (!tgUser) return null;
    const a = await pool.query('SELECT is_admin FROM users WHERE tg_id = $1', [tgUser.id]);
    if (a.rows[0]?.is_admin !== true) { res.status(403).json({ success: false, error: 'Forbidden' }); return null; }
    return tgUser;
  }
  app.post('/api/admin/wheel/simulate', async (req, res) => {
    if (!(await wheelAdmin(req, res))) return;
    const n = Math.max(1, Math.min(10000, Number(req.body?.spins) || 1000));
    const cnt = new Map(W.PRIZES.map((p) => [p.amount, 0])); let sum = 0;
    for (let i = 0; i < n; i++) { const p = pickPrize(); cnt.set(p, cnt.get(p) + 1); sum += p; }
    res.json({
      success: true, spins: n, avg: +(sum / n).toFixed(3), expected_avg: +W_EV.toFixed(3),
      distribution: W.PRIZES.map((p) => ({ amount: p.amount, count: cnt.get(p.amount), fact_pct: +(cnt.get(p.amount) / n * 100).toFixed(2), expected_pct: +(p.w / 100).toFixed(2) })),
    });
  });
  app.post('/api/admin/wheel/reset-limits', async (req, res) => {
    const tg = await wheelAdmin(req, res); if (!tg) return;
    try {
      await pool.query(`UPDATE wheel_spins SET created_at = created_at - INTERVAL '1 day' WHERE user_id = $1 AND created_at >= ${DAY0}`, [tg.id]);
      res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: 'Server error' }); }
  });
  app.post('/api/admin/wheel/force-spin', async (req, res) => {
    if (!(await wheelAdmin(req, res))) return;
    const prize = Number(req.body?.prize);
    if (!W.PRIZES.some((p) => p.amount === prize)) return res.status(400).json({ success: false, error: 'Нет такого приза' });
    res.json({ success: true, test: true, prize, credited: 0, is_jackpot: prize === 50, is_almost: prize <= 1 && crypto.randomInt(0, 100) < W.ALMOST_CHANCE });
  });

  // ---------- ОТЧЁТ ДЛЯ АДМИНА (команда /refaudit в боте) ----------
  async function auditText() {
    await ready;
    const BONUS_RUB = C.COST_PER_TRY_RUB / C.BONUSES_PER_TRY;                     // 0.4 ₽ за бонус
    const tot = (await pool.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status='confirmed')::int AS ok, COUNT(*) FILTER (WHERE status='pending')::int AS pend FROM referrals`)).rows[0];
    const iss = (await pool.query(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE created_at > NOW() - INTERVAL '7 days'),0)::int AS w, COALESCE(SUM(amount),0)::int AS t
       FROM bonus_transactions WHERE amount > 0 AND type IN ('earn_friend','earn_purchase','friend_bonus','earn_wheel')`)).rows[0];
    const red = (await pool.query(
      `SELECT COALESCE(SUM(-amount) FILTER (WHERE type='withdraw'),0)::int AS wb,
              COALESCE(SUM(-amount) FILTER (WHERE type='convert'),0)::int AS cb,
              COALESCE(SUM(-amount) FILTER (WHERE type='expire'),0)::int AS eb
       FROM bonus_transactions WHERE amount < 0`)).rows[0];
    const outstanding = (await pool.query(`SELECT COALESCE(SUM(bonus_balance),0)::int AS s FROM users`)).rows[0].s;
    const triesOut = Math.round(red.wb / C.WITHDRAW_BONUSES * C.WITHDRAW_TRIES + red.cb / C.CONVERT_BONUSES * C.CONVERT_TRIES);
    const top = await pool.query(
      `SELECT r.referrer_id, u.first_name, COUNT(*)::int AS c,
              COALESCE((SELECT SUM(b.amount) FROM bonus_transactions b WHERE b.user_id = r.referrer_id AND b.amount > 0
                        AND b.type IN ('earn_friend','earn_purchase') AND b.created_at > NOW() - INTERVAL '7 days'),0)::int AS earned
       FROM referrals r LEFT JOIN users u ON u.tg_id = r.referrer_id
       WHERE r.status = 'confirmed' AND r.confirmed_at > NOW() - INTERVAL '7 days'
       GROUP BY r.referrer_id, u.first_name ORDER BY c DESC LIMIT 10`);
    const sus = await pool.query(
      `SELECT referrer_id, COUNT(*)::int AS c FROM referrals WHERE status='confirmed' AND confirmed_at > NOW() - INTERVAL '24 hours'
       GROUP BY referrer_id HAVING COUNT(*) >= $1 ORDER BY c DESC LIMIT 10`, [C.SUSPICIOUS_PER_DAY]);
    const susW = await pool.query(
      `SELECT user_id, COUNT(*)::int AS c FROM bonus_transactions WHERE type='withdraw' AND created_at > NOW() - INTERVAL '24 hours'
       GROUP BY user_id HAVING COUNT(*) > $1 ORDER BY c DESC LIMIT 10`, [C.WITHDRAW_ALERT_PER_DAY]);
    const rev = (await pool.query(`SELECT COALESCE(SUM(stars),0)::int AS s, COALESCE(SUM(COALESCE(tries, stars / ${C.STARS_PER_TRY})),0)::int AS tr, COUNT(DISTINCT tg_id)::int AS buyers FROM payments WHERE tg_id IN (SELECT invited_id FROM referrals) AND product <> 'gift'`)).rows[0];

    const revRub = Math.round(rev.s * C.STAR_RUB);
    // Реальные расходы: примерки, выданные через вывод/обмен + ещё не потраченные бонусы (обязательство) +
    // бесплатные примерки приглашённым + примерки, которые купили сами друзья.
    // (Бонусы «выдано × 0.4 ₽» и «выведено × 4 ₽» складывать нельзя — это одни и те же деньги, посчитанные дважды.)
    const costRub = Math.round((triesOut + tot.total * C.FIRST_FREE_TRIES + rev.tr) * C.COST_PER_TRY_RUB + outstanding * BONUS_RUB);
    const profit = revRub - costRub;

    const wh = (await pool.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(credited),0)::int AS t, COALESCE(SUM(credited) FILTER (WHERE created_at > NOW() - INTERVAL '7 days'),0)::int AS w FROM wheel_spins`)).rows[0];
    let m = `👥 <b>Рефералы</b>\n\nВсего приглашений: <b>${tot.total}</b> (засчитано ${tot.ok}, ждут ${tot.pend})\n\n`;
    m += `💎 <b>Бонусы</b>\nВыдано: за 7 дней <b>${iss.w}</b>, всего <b>${iss.t}</b> ≈ ${Math.round(iss.t * BONUS_RUB)} ₽ (по ${BONUS_RUB} ₽/бонус)\n`;
    m += `Выведено: <b>${red.wb + red.cb}</b> бонусов → <b>${triesOut}</b> ${triesWord(triesOut)} ≈ ${triesOut * C.COST_PER_TRY_RUB} ₽ (по ${C.COST_PER_TRY_RUB} ₽/примерка)\n`;
    m += `Сгорело: ${red.eb} · Лежит на счетах: ${outstanding} ≈ ${Math.round(outstanding * BONUS_RUB)} ₽\n\n`;
    m += `🎡 <b>Колесо</b>: спинов ${wh.n}, выдано бонусов всего ${wh.t} ≈ ${Math.round(wh.t * BONUS_RUB)} ₽ (за 7 дней: ${wh.w})\n\n`;
    m += `💰 <b>Окупаемость</b>\nПриглашённые купили: <b>${rev.buyers}</b> чел. на <b>${rev.s}⭐</b> ≈ ${revRub} ₽\n`;
    m += `Расходы (выведенные примерки + бонусы на счетах + их бесплатные + купленные ими): ≈ ${costRub} ₽\n`;
    m += `Итог: <b>${profit >= 0 ? '+' : ''}${profit} ₽</b> ${profit >= 0 ? '✅' : '❌ — уменьши награды'}\n\n`;
    m += `<b>Топ за 7 дней:</b>\n` + (top.rows.map((x) => `• ${esc(x.first_name || '—')} <code>${x.referrer_id}</code> — ${x.c} друзей, +${x.earned} ${bonusWord(x.earned)}`).join('\n') || '—');
    m += `\n\n<b>Подозрительные:</b>\n`
      + (sus.rows.map((x) => `⚠️ <code>${x.referrer_id}</code> — ${x.c} друзей за 24ч`).join('\n') || '')
      + (susW.rows.map((x) => `\n⚠️ <code>${x.user_id}</code> — ${x.c} выводов за 24ч`).join(''));
    if (!sus.rows.length && !susW.rows.length) m += 'нет ✅';
    return m;
  }

  return {
    ready, resolveInviter, register, registerFromBotStart, notifyFirstVisit,
    confirmOnFirstTryon, onPurchase, getSummary, auditText, runExpiry,
    firstFreeTries: () => Math.max(0, Number(C.FIRST_FREE_TRIES) || 0),
  };
}
