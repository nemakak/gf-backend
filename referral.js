// ============================================================
// referral.js — реферальная система Style Room (версия «БОНУСЫ», финальные правила)
// Кладётся рядом с server.js. Подключается в server.js:
//   const referrals = initReferrals({ app, pool, verifyTelegramInitData, sendMessage, logError, giveAchievement, FRONT_URL, BOT_NAME });
//   initWheel({ app, pool, logError, core: referrals.core });      // колесо живёт в wheel.js
//
// Правила:
//  • Бонусы — отдельная внутренняя валюта (users.bonus_balance, целые числа, БЕЗ float). 10 бонусов = 1 примерка.
//    users.balance (примерки) рефералка НЕ трогает — только обмен 10 бонусов → 1 примерка (/api/referral/convert).
//  • Любое изменение bonus_balance идёт ТОЛЬКО вместе с записью в bonus_transactions (одна транзакция БД,
//    idempotency_key UNIQUE → повтор невозможен). Для этого есть всего два входа: addBonus() и spendBonus().
//  • 1–4-й засчитанный друг → 0 бонусов. 5-й → 10 бонусов (1 примерка) сразу. 6-й и дальше → 0.
//    Друг засчитывается после ЛЮБОЙ первой успешной примерки (бесплатной или платной).
//  • За покупку друга: 3 бонуса за каждую купленную им примерку (покупка от 50⭐), холд 14 дней.
//  • Другу за первую покупку: 5 бонусов (один раз за всё время, тоже холд 14 дней).
//  • Бонусы за приглашение доступны сразу. Выигрыш с колеса — холд 24 часа (см. wheel.js).
//  • Лимиты: 5 друзей/сутки, 20 друзей/месяц, 500 бонусов/месяц от друзей и покупок, 5 обменов/сутки.
//  • Самореферал запрещён. Бан → бонусы заморожены (available = 0, обмен и колесо закрыты).
//  • Возврат платежа → списание начисленных за него бонусов (type='refund'), баланс может уйти в минус.
//  • 3+ приглашённых с одного IP за 24 часа → флаг «на проверке»: друзья не засчитываются, пока админ не снимет флаг.
//  • Вывод бонусов в примерки («50 → 5») УДАЛЁН. Остался только обмен 10 → 1.
//  • Бонусы живут 90 дней; крон раз в сутки списывает истёкшие (FIFO).
// ============================================================
import crypto from 'node:crypto';

// ---------- ПРАВИЛА (меняй здесь) ----------
export const REF_CONFIG = {
  BONUSES_PER_TRY: 10,          // 1 примерка = 10 бонусов (1 бонус ≈ 0.4 ₽ себестоимости)
  FIRST_N: 5,                   // подарок — на 5-м засчитанном друге
  FIRST_REWARD_TOTAL: 10,       // ...сразу 10 бонусов (= 1 примерка)
  BONUS_PER_TRY: 3,             // рефереру за каждую примерку, купленную другом
  FRIEND_FIRST_BUY_BONUS: 5,    // другу за его первую покупку (0 = выключить)
  MIN_PURCHASE_STARS: 50,       // бонусы только с покупок от N⭐
  STARS_PER_TRY: 10,            // «розничная» цена примерки в ⭐ (если не знаем, сколько примерок куплено)
  PURCHASE_HOLD_DAYS: 14,       // холд бонусов за покупку (дней)

  CONVERT_BONUSES: 10,          // обмен: 10 бонусов...
  CONVERT_TRIES: 1,             // ...→ 1 примерка

  // ----- антифрод-лимиты -----
  MAX_FRIENDS_PER_DAY: 5,       // засчитанных друзей за 24 часа
  MAX_FRIENDS_PER_MONTH: 20,    // засчитанных друзей за 30 дней
  MAX_BONUSES_PER_MONTH: 500,   // бонусов за 30 дней от приглашений и покупок друзей
  MAX_CONVERTS_PER_DAY: 5,      // обменов за 24 часа
  IP_FLAG_USERS: 3,             // столько новых юзеров с одного IP за IP_FLAG_HOURS → флаг
  IP_FLAG_HOURS: 24,

  BONUS_TTL_DAYS: 90,           // срок жизни бонусов
  STAR_RUB: 1.2,                // сколько ₽ ты получаешь с 1 ⭐ (для отчёта)
  COST_PER_TRY_RUB: 4,          // себестоимость примерки (для отчёта) → 1 бонус ≈ 0.4 ₽
  SUSPICIOUS_PER_DAY: 10,       // ≥ N засчитанных друзей за 24ч — алерт админам (на случай, если лимит MAX_FRIENDS_PER_DAY подняли)
  FIRST_FREE_TRIES: 1,          // бесплатные примерки новому юзеру при первом заходе (0 = выключить)
};

// Сколько бонусов даёт k-й засчитанный друг
export function rewardForPosition(k, C = REF_CONFIG) {
  if (k === C.FIRST_N) return { amount: C.FIRST_REWARD_TOTAL, milestone: false };
  return { amount: 0, milestone: false };
}

// ---------- склонения и тексты ----------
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
  const N = C.FIRST_N;
  if (confirmed < N) return `Позови ${N} друзей — получи 1 примерку. Друг засчитывается после первой примерки. Осталось: ${N - Math.max(0, confirmed)}.`;
  return `Подарок за ${N} друзей получен! Дальше — ${C.BONUS_PER_TRY} бонуса за каждую примерку, которую купит друг.`;
}

// Обмен: 10 доступных бонусов → 1 примерка
export function convertState(available, C = REF_CONFIG) {
  if (available >= C.CONVERT_BONUSES) return { can_convert: true, needed: 0, hint: null };
  const k = C.CONVERT_BONUSES - Math.max(0, available);
  return { can_convert: false, needed: k, hint: `До обмена не хватает ${k} ${bonusWord(k)}` };
}

export function friendText(position, granted, C = REF_CONFIG) {
  const N = C.FIRST_N;
  if (position < N) return { kind: 'friend', text: `🎉 Друг засчитан! Осталось ${N - position} до подарка за ${N} друзей.` };
  if (position === N && granted > 0) {
    const t = Math.floor(granted / C.BONUSES_PER_TRY);
    return { kind: 'gift', text: `🎁 Готово! Ты пригласил ${N} друзей и получил ${granted} ${bonusWord(granted)} = ${t} ${triesWord(t)}. Бонусы уже на счету.` };
  }
  return { kind: 'friend', text: `👥 Друг засчитан! Приглашено: ${position}. За каждую примерку, которую купит друг, — +${C.BONUS_PER_TRY} бонуса.` };
}
export const purchaseText = (name, bonus, days = REF_CONFIG.PURCHASE_HOLD_DAYS) =>
  `💸 ${name} купил(а) примерки — тебе +${bonus} ${bonusWord(bonus)} (разблокируются через ${days} дней).`;
export const friendBonusText = (bonus, days = REF_CONFIG.PURCHASE_HOLD_DAYS) =>
  `🎁 Подарок за первую покупку по приглашению: +${bonus} ${bonusWord(bonus)} (разблокируются через ${days} дней)!`;

// ---------- срок жизни (FIFO) ----------
// lots — все положительные записи ledger по порядку (старые первыми), spent — сумма всех списаний.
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
  earn_friend: 'Подарок за 5 друзей',
  earn_purchase: 'Бонусы за покупку друга',
  friend_bonus: 'Подарок за первую покупку',
  wheel: 'Колесо бонусов',
  earn_wheel: 'Выигрыш на колесе',      // старые записи
  wheel_spin: 'Платный спин колеса',    // старые записи
  convert: 'Обмен на примерку',
  refund: 'Возврат платежа',
  expire: 'Бонусы сгорели',
  manual: 'Корректировка',
  withdraw: 'Вывод в примерки (старый)', // старые записи: функция удалена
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
      await pool.query(`ALTER TABLE referrals ADD COLUMN IF NOT EXISTS ip TEXT`);
      await pool.query(`ALTER TABLE referrals ADD COLUMN IF NOT EXISTS flagged BOOLEAN NOT NULL DEFAULT FALSE`);        // на проверке (3+ юзера с одного IP)
      await pool.query(`ALTER TABLE referrals ADD COLUMN IF NOT EXISTS flag_cleared BOOLEAN NOT NULL DEFAULT FALSE`);   // админ снял флаг — больше не флагаем
      await pool.query(`CREATE INDEX IF NOT EXISTS referrals_referrer_idx ON referrals (referrer_id, status)`);
      await pool.query(`CREATE INDEX IF NOT EXISTS referrals_ip_idx ON referrals (ip, created_at) WHERE ip IS NOT NULL`);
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
      await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS tries INT`).catch(() => {});
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS free_trial_used BOOLEAN NOT NULL DEFAULT TRUE`);
      await pool.query(`ALTER TABLE users ALTER COLUMN free_trial_used SET DEFAULT FALSE`);
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS wheel_friend_spins INT NOT NULL DEFAULT 0`);          // спин колеса за засчитанного друга (из первых 5)

      // 💎 БОНУСЫ: внутренняя валюта + ledger
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_balance INT NOT NULL DEFAULT 0`);
      await pool.query(`CREATE TABLE IF NOT EXISTS bonus_transactions (
        id SERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL,
        amount INT NOT NULL,                          -- + начисление, - списание
        type TEXT NOT NULL,                           -- earn_friend | earn_purchase | friend_bonus | wheel | convert | refund | expire | manual
        ref_id TEXT NULL,                             -- invited_id / charge_id / id спина
        idempotency_key TEXT UNIQUE NOT NULL,
        available_at TIMESTAMPTZ NULL,                -- до этой даты бонусы в холде (NULL = доступны сразу)
        expires_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await pool.query(`ALTER TABLE bonus_transactions ADD COLUMN IF NOT EXISTS available_at TIMESTAMPTZ NULL`);
      // seen — показали ли событие в приложении, meta — ip/устройство, имя покупателя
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
      console.log('[referral] init ok');
    } catch (e) { console.error('[referral] init', e.message); }
  })();

  // ---------- ЯДРО: транзакции и ledger (его же использует wheel.js) ----------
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

  // Единственный способ НАЧИСЛИТЬ бонусы: запись в ledger + кэш в users.bonus_balance (целые числа).
  // Вызывать только внутри транзакции (db — клиент). Возвращает id записи или null, если такой ключ уже был.
  // holdHours — холд в часах (available_at), null = доступно сразу; ttlDays — срок жизни.
  async function addBonus(db, { userId, amount, type, refId = null, key, ttlDays = C.BONUS_TTL_DAYS, holdHours = null, seen = true, meta = null }) {
    if (!Number.isInteger(amount) || amount <= 0) return null;
    if (!key) throw new Error('addBonus: нужен idempotency key');
    const ins = await db.query(
      `INSERT INTO bonus_transactions (user_id, amount, type, ref_id, idempotency_key, available_at, expires_at, seen, meta)
       VALUES ($1,$2,$3,$4,$5,
               CASE WHEN $6::int IS NULL THEN NULL ELSE NOW() + make_interval(hours => $6::int) END,
               CASE WHEN $7::int IS NULL THEN NULL ELSE NOW() + make_interval(days => $7::int) END,
               $8, $9::jsonb)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [userId, amount, type, refId, key, holdHours, ttlDays, seen, meta ? JSON.stringify(meta) : null]);
    if (!ins.rowCount) return null;
    const up = await db.query('UPDATE users SET bonus_balance = bonus_balance + $1 WHERE tg_id = $2', [amount, userId]);
    if (!up.rowCount) throw new Error(`addBonus: нет пользователя ${userId}`);   // откатит всю транзакцию — ledger и баланс не разойдутся
    return ins.rows[0].id;
  }

  // Единственный способ СПИСАТЬ бонусы. amount — положительное число (запишется как минус). null, если ключ уже был.
  // Достаточность ДОСТУПНЫХ бонусов проверяет вызывающий (getBonusState под FOR UPDATE юзера).
  async function spendBonus(db, { userId, amount, type, refId = null, key, meta = null }) {
    if (!Number.isInteger(amount) || amount <= 0) return null;
    if (!key) throw new Error('spendBonus: нужен idempotency key');
    const ins = await db.query(
      `INSERT INTO bonus_transactions (user_id, amount, type, ref_id, idempotency_key, meta)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [userId, -amount, type, refId, key, meta ? JSON.stringify(meta) : null]);
    if (!ins.rowCount) return null;
    const up = await db.query('UPDATE users SET bonus_balance = bonus_balance - $1 WHERE tg_id = $2', [amount, userId]);
    if (!up.rowCount) throw new Error(`spendBonus: нет пользователя ${userId}`);
    return ins.rows[0].id;
  }

  // Состояние бонусов: balance — всего, held — в холде (ещё не разблокированы, не возвращены), available — можно тратить.
  // Бан → available = 0 (заморозка). Отрицательный баланс → available = 0.
  async function getBonusState(db, userId) {
    const r = await db.query(
      `SELECT u.bonus_balance, u.is_banned,
              COALESCE(h.held, 0)::int AS held, h.next_unlock
       FROM users u
       LEFT JOIN LATERAL (
         SELECT SUM(b.amount) AS held, MIN(b.available_at) AS next_unlock
         FROM bonus_transactions b
         WHERE b.user_id = u.tg_id AND b.amount > 0 AND b.available_at > NOW()
           AND NOT EXISTS (SELECT 1 FROM bonus_transactions x WHERE x.idempotency_key = 'refund:' || b.id)   -- возвращённая запись в холде не висит
       ) h ON TRUE
       WHERE u.tg_id = $1`, [userId]);
    const row = r.rows[0];
    if (!row) return { balance: 0, available: 0, held: 0, next_unlock: null, banned: false };
    const balance = Number(row.bonus_balance) || 0;
    const banned = row.is_banned === true;
    const held = Math.min(Number(row.held) || 0, Math.max(0, balance));
    const available = banned ? 0 : Math.max(0, balance - held);
    return { balance, available, held, next_unlock: held > 0 ? row.next_unlock : null, banned };
  }

  const authed = (req, res) => {
    const tgUser = verifyTelegramInitData(req.body?.initData || '');
    if (!tgUser) { res.status(401).json({ error: 'Unauthorized' }); return null; }
    return tgUser;
  };
  const cleanReqId = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : null);
  const clientMeta = (req) => ({ ip: req.ip || null, ua: String(req.headers?.['user-agent'] || '').slice(0, 200) });

  // Сколько бонусов реферер ещё может получить за последние 30 дней от друзей и покупок. Вызывать под FOR UPDATE юзера.
  async function capRoom(db, userId) {
    const r = await db.query(
      `SELECT COALESCE(SUM(amount),0)::int AS s FROM bonus_transactions
       WHERE user_id = $1 AND amount > 0 AND type IN ('earn_friend','earn_purchase') AND created_at > NOW() - INTERVAL '30 days'`, [userId]);
    return Math.max(0, C.MAX_BONUSES_PER_MONTH - r.rows[0].s);
  }

  async function alertAdmins(text) {
    try {
      const admins = await pool.query('SELECT tg_id FROM users WHERE is_admin = TRUE');
      for (const a of admins.rows) sendMessage(a.tg_id, text).catch(() => {});
    } catch {}
  }

  async function validInviter(id, tgId) {
    if (!Number.isSafeInteger(id) || id <= 0 || id === tgId) return null;   // самореферал запрещён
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

  // 3+ новых юзера с одного IP за 24ч → все их ожидающие приглашения получают флаг «на проверке»
  async function flagByIp(ip) {
    if (!ip) return 0;
    const cnt = await pool.query(
      `SELECT COUNT(*)::int AS n FROM referrals WHERE ip = $1 AND created_at > NOW() - make_interval(hours => $2::int)`, [ip, C.IP_FLAG_HOURS]);
    if (cnt.rows[0].n < C.IP_FLAG_USERS) return 0;
    const up = await pool.query(
      `UPDATE referrals SET flagged = TRUE
       WHERE ip = $1 AND created_at > NOW() - make_interval(hours => $2::int) AND status = 'pending' AND flagged = FALSE AND flag_cleared = FALSE`,
      [ip, C.IP_FLAG_HOURS]);
    if (up.rowCount > 0) {
      await alertAdmins(`🚩 <b>Реферальный флаг</b>\n\n${cnt.rows[0].n} новых юзеров с одного IP за ${C.IP_FLAG_HOURS}ч — друзья не засчитываются, пока ты не проверишь.\nСнять флаг: /refunflag ID_приглашённого\nСписок: /refaudit`);
    }
    return up.rowCount;
  }

  async function register(referrerId, invitedId, source = 'app', ip = null) {
    await ready;
    if (!referrerId || !invitedId || Number(referrerId) === Number(invitedId)) return false;
    const cleanIp = ip ? String(ip).slice(0, 64) : null;
    const r = await pool.query(
      `INSERT INTO referrals (invited_id, referrer_id, source, ip) VALUES ($1,$2,$3,$4) ON CONFLICT (invited_id) DO NOTHING RETURNING invited_id`,
      [invitedId, referrerId, source, cleanIp]);
    if (r.rowCount > 0 && cleanIp) await flagByIp(cleanIp).catch((e) => logError('referral-flag', e.message));
    return r.rowCount > 0;
  }

  async function registerFromBotStart(payload, fromId) {
    await ready;
    const inviter = await validInviter(Number(String(payload).slice(4)), fromId);
    if (!inviter) return false;
    const exists = await pool.query('SELECT 1 FROM users WHERE tg_id = $1', [fromId]);
    if (exists.rows.length) return false;
    return register(inviter, fromId, 'bot', null);     // из бота IP не видно
  }

  function triesPhrase(n) {
    return `${n} ${plural(n, 'бесплатная примерка', 'бесплатные примерки', 'бесплатных примерок')}`;
  }
  function notifyFirstVisit(tgId, tries) {
    if (!tries || tries <= 0) return;
    const verb = tries === 1 ? 'доступна' : 'доступны';
    sendMessage(tgId, `🎁 Вам ${verb} ${triesPhrase(tries)}. Попробуйте прямо сейчас!`, openKb).catch(() => {});
  }

  // ---------- ПОДТВЕРЖДЕНИЕ ПРИГЛАШЕНИЯ (после ЛЮБОЙ первой успешной примерки приглашённого) ----------
  // Возвращает null, если ничего не засчитано: не приглашённый / уже засчитан / флаг IP / достигнут лимит (друг остаётся pending
  // и будет засчитан при следующей его примерке, когда лимит освободится).
  async function confirmOnFirstTryon(invitedId) {
    try {
      await ready;
      const p = await pool.query(`SELECT referrer_id, flagged FROM referrals WHERE invited_id = $1 AND status = 'pending'`, [invitedId]);
      if (!p.rows.length) return null;                       // не приглашённый или уже засчитан — идемпотентно
      if (p.rows[0].flagged) return null;                    // на проверке: ждём админа
      const referrerId = Number(p.rows[0].referrer_id);

      const res = await withTx(async (db) => {
        // блокируем реферера: друзья засчитываются строго по очереди, позиция и лимиты без гонок
        const ref = await db.query('SELECT tg_id, is_banned FROM users WHERE tg_id = $1 FOR UPDATE', [referrerId]);
        const cur = await db.query(`SELECT 1 FROM referrals WHERE invited_id = $1 AND status = 'pending' AND flagged = FALSE FOR UPDATE`, [invitedId]);
        if (!cur.rowCount) return null;                       // параллельный вызов уже засчитал
        if (!ref.rows.length || ref.rows[0].is_banned) {
          await db.query(`UPDATE referrals SET status = 'rejected' WHERE invited_id = $1`, [invitedId]);
          return null;
        }
        // лимиты друзей: 5 в сутки, 20 в месяц
        const lim = await db.query(
          `SELECT COUNT(*) FILTER (WHERE confirmed_at > NOW() - INTERVAL '24 hours')::int AS d,
                  COUNT(*) FILTER (WHERE confirmed_at > NOW() - INTERVAL '30 days')::int AS m
           FROM referrals WHERE referrer_id = $1 AND status = 'confirmed'`, [referrerId]);
        if (lim.rows[0].d >= C.MAX_FRIENDS_PER_DAY || lim.rows[0].m >= C.MAX_FRIENDS_PER_MONTH) return null;

        await db.query(`UPDATE referrals SET status = 'confirmed', confirmed_at = NOW() WHERE invited_id = $1`, [invitedId]);
        const cnt = await db.query(`SELECT COUNT(*)::int AS c FROM referrals WHERE referrer_id = $1 AND status = 'confirmed'`, [referrerId]);
        const position = cnt.rows[0].c;                       // текущий уже включён
        const { amount } = rewardForPosition(position);

        let granted = 0;
        if (amount > 0) {
          const give = Math.min(amount, await capRoom(db, referrerId));
          if (give > 0) {
            const id = await addBonus(db, {
              userId: referrerId, amount: give, type: 'earn_friend', refId: String(invitedId),
              key: `friend:${invitedId}`, meta: { invited_id: invitedId, position },   // за приглашение — БЕЗ холда
            });
            if (id) granted = give;
          }
        }
        // каждый из первых 5 друзей даёт рефереру спин колеса в запас (выдаётся до 2 в сутки, см. wheel.js)
        if (position <= C.FIRST_N) await db.query('UPDATE users SET wheel_friend_spins = wheel_friend_spins + 1 WHERE tg_id = $1', [referrerId]);
        await db.query(`UPDATE referrals SET position = $2, reward = $3 WHERE invited_id = $1`, [invitedId, position, granted]);
        await db.query(
          `INSERT INTO referral_rewards (user_id, referrer_id, position, milestone, amount) VALUES ($1,$2,$3,FALSE,$4) ON CONFLICT (user_id) DO NOTHING`,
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

      // мониторинг накрутки (на случай, если лимиты подняли)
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

  // ---------- 💸 ПОКУПКА ПРИГЛАШЁННОГО: бонусы пригласившему (+ бонус другу), холд 14 дней ----------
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

      const r = await pool.query(`SELECT referrer_id, flagged FROM referrals WHERE invited_id = $1 AND status IN ('pending','confirmed')`, [buyerId]);
      if (!r.rows.length) return null;                          // пришёл не по приглашению
      if (r.rows[0].flagged) return null;                       // приглашение на проверке (IP) — бонусов нет
      const referrerId = Number(r.rows[0].referrer_id);
      const bu = await pool.query('SELECT first_name FROM users WHERE tg_id = $1', [buyerId]);
      const buyerName = bu.rows[0]?.first_name || 'Друг';
      const holdHours = C.PURCHASE_HOLD_DAYS * 24;

      const out = await withTx(async (db) => {
        const res = { cashback: 0, friendBonus: 0 };
        // 1) бонусы пригласившему: BONUS_PER_TRY за каждую купленную примерку (целые числа, без float)
        const ref = await db.query('SELECT is_banned FROM users WHERE tg_id = $1 FOR UPDATE', [referrerId]);
        if (C.BONUS_PER_TRY > 0 && ref.rows.length && !ref.rows[0].is_banned) {
          const want = boughtTries * C.BONUS_PER_TRY;
          const give = Math.min(want, await capRoom(db, referrerId));
          if (give > 0) {
            const id = await addBonus(db, {
              userId: referrerId, amount: give, type: 'earn_purchase', refId: String(chargeId), holdHours,
              key: `purchase:${chargeId}`, seen: false, meta: { buyer_id: buyerId, tries: boughtTries, stars },
            });
            if (id) res.cashback = give;
          }
        }
        // 2) другу — за его первую покупку от 50⭐ (один раз за всё время)
        if (C.FRIEND_FIRST_BUY_BONUS > 0) {
          await db.query('SELECT 1 FROM users WHERE tg_id = $1 FOR UPDATE', [buyerId]);
          const had = await db.query(`SELECT 1 FROM bonus_transactions WHERE user_id = $1 AND type = 'friend_bonus' LIMIT 1`, [buyerId]);
          if (!had.rowCount) {
            const id = await addBonus(db, {
              userId: buyerId, amount: C.FRIEND_FIRST_BUY_BONUS, type: 'friend_bonus', refId: String(chargeId), holdHours,
              key: `friend_bonus:${chargeId}`, seen: false, meta: { referrer_id: referrerId, stars },
            });
            if (id) res.friendBonus = C.FRIEND_FIRST_BUY_BONUS;
          }
        }
        return res;
      });

      if (out.cashback > 0) {
        sendMessage(referrerId, purchaseText(`<b>${esc(buyerName)}</b>`, out.cashback), openKb).catch(() => {});
        console.log(`[referral] purchase referrer=${referrerId} buyer=${buyerId} +${out.cashback} бонусов (холд ${C.PURCHASE_HOLD_DAYS} дн)`);
      }
      if (out.friendBonus > 0) sendMessage(buyerId, friendBonusText(out.friendBonus), openKb).catch(() => {});
      return { referrerId, ...out };
    } catch (e) { logError('referral-purchase', e.message); return null; }   // ошибка рефералки не должна ломать оплату
  }

  // ---------- ↩️ ВОЗВРАТ ПЛАТЕЖА: списываем бонусы, начисленные за этот платёж ----------
  // Для каждой начисленной записи — зеркальная запись type='refund' (ключ 'refund:<id исходной записи>' → повтор безопасен).
  // Баланс может уйти в минус — тогда колесо и обмен закрыты, пока юзер не «отработает» долг.
  async function onRefund({ chargeId }) {
    try {
      await ready;
      if (!chargeId) return null;
      const out = await withTx(async (db) => {
        const rows = (await db.query(
          `SELECT id, user_id, amount, meta FROM bonus_transactions
           WHERE ref_id = $1 AND type IN ('earn_purchase','friend_bonus') AND amount > 0 ORDER BY id`, [String(chargeId)])).rows;
        let total = 0, n = 0;
        for (const r of rows) {
          await db.query('SELECT 1 FROM users WHERE tg_id = $1 FOR UPDATE', [r.user_id]);
          const ins = await db.query(
            `INSERT INTO bonus_transactions (user_id, amount, type, ref_id, idempotency_key, meta)
             VALUES ($1,$2,'refund',$3,$4,$5::jsonb) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
            [r.user_id, -Number(r.amount), String(chargeId), `refund:${r.id}`, JSON.stringify({ ...(r.meta || {}), refund_of: r.id })]);
          if (!ins.rowCount) continue;
          await db.query('UPDATE users SET bonus_balance = bonus_balance - $1 WHERE tg_id = $2', [Number(r.amount), r.user_id]);
          total += Number(r.amount); n++;
        }
        return { refunded: n, total };
      });
      if (out?.refunded) console.log(`[referral] refund charge=${chargeId}: списано ${out.total} бонусов (${out.refunded} зап.)`);
      return out;
    } catch (e) { logError('referral-refund', e.message); return null; }
  }

  // Админ: снять флаг «на проверке» с приглашённого (или со всех с этого IP)
  async function unflag({ invitedId = null, ip = null }) {
    await ready;
    if (invitedId) {
      const r = await pool.query(`UPDATE referrals SET flagged = FALSE, flag_cleared = TRUE WHERE invited_id = $1 AND flagged = TRUE`, [invitedId]);
      return r.rowCount;
    }
    if (ip) {
      const r = await pool.query(`UPDATE referrals SET flagged = FALSE, flag_cleared = TRUE WHERE ip = $1 AND flagged = TRUE`, [ip]);
      return r.rowCount;
    }
    return 0;
  }

  // ---------- СВОДКА ДЛЯ ПРИЛОЖЕНИЯ ----------
  function heldText(held, nextUnlock) {
    if (!(held > 0)) return null;
    const ms = nextUnlock ? new Date(nextUnlock).getTime() - Date.now() : 0;
    const when = ms <= 3600000 ? 'через час'
      : ms < 86400000 ? `через ${Math.ceil(ms / 3600000)} ч`
      : `через ${Math.ceil(ms / 86400000)} ${plural(Math.ceil(ms / 86400000), 'день', 'дня', 'дней')}`;
    return `В холде: ${held} (разблокируются ${when})`;
  }

  async function getSummary(tgId) {
    await ready;
    const cnt = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'confirmed')::int AS confirmed,
              COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
              COUNT(*) FILTER (WHERE status = 'pending' AND flagged)::int AS on_review
       FROM referrals WHERE referrer_id = $1`, [tgId]);
    const un = await pool.query(
      `SELECT id, position, milestone, amount FROM referral_rewards WHERE referrer_id = $1 AND seen = FALSE ORDER BY id ASC LIMIT 20`, [tgId]);
    const u = await pool.query('SELECT balance, free_trial_used FROM users WHERE tg_id = $1', [tgId]);
    const led = await pool.query(`SELECT id, amount, type, expires_at, seen, meta FROM bonus_transactions WHERE user_id = $1 ORDER BY created_at, id`, [tgId]);
    const bs = await getBonusState(pool, tgId);
    const cvToday = (await pool.query(
      `SELECT COUNT(*)::int AS c FROM bonus_transactions WHERE user_id = $1 AND type = 'convert' AND created_at > NOW() - INTERVAL '24 hours'`, [tgId])).rows[0].c;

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
    const N = C.FIRST_N;
    const bal = bs.balance;
    const cv = convertState(bs.available);
    const canConvert = cv.can_convert && cvToday < C.MAX_CONVERTS_PER_DAY && !bs.banned;
    const earnedBonuses = earnedFriend + earnedPurchase;
    const expSoon = expiringWithin(lots, spent, new Date(), 7 * 86400000);
    const triesEq = Math.floor(Math.max(0, bal) / C.BONUSES_PER_TRY);
    const hText = heldText(bs.held, bs.next_unlock);
    const heldDays = bs.held > 0 && bs.next_unlock ? Math.max(1, Math.ceil((new Date(bs.next_unlock).getTime() - Date.now()) / 86400000)) : 0;

    return {
      // --- старые поля (контракт сохранён; поля вывода удалены) ---
      referralCount: confirmed,
      pendingReferrals: cnt.rows[0].pending,
      earnedTries: Math.floor(earnedBonuses / C.BONUSES_PER_TRY),
      cashbackEarned: Math.floor(earnedPurchase / C.BONUSES_PER_TRY),
      friendsBought: buyers.size,
      cashbackPercent: 0,
      friendBuyBonus: C.FRIEND_FIRST_BUY_BONUS,
      nextMilestone: N,
      remainingToMilestone: Math.max(0, N - confirmed),
      milestoneReward: 0,
      firstN: N,
      firstReward: 0,
      balance: u.rows[0]?.balance ?? 0,
      freeTrialUsed: !!u.rows[0]?.free_trial_used,
      link: `https://t.me/${BOT_NAME}?start=ref_${tgId}`,
      unseen: un.rows.map((x) => ({ id: x.id, position: x.position, amount: x.amount, ...friendText(x.position, x.amount) })),   // {id, kind:'friend'|'gift', text}
      // --- бонусы ---
      bonus_balance: bal,
      bonus_available: bs.available,
      bonus_held: bs.held,
      bonus_held_next_unlock: bs.next_unlock,
      bonus_held_days: heldDays,
      bonus_in_tries: triesEq,
      bonuses_per_try: C.BONUSES_PER_TRY,
      balance_text: `Доступно: ${bs.available}.${hText ? ` ${hText}` : ''}`,
      held_text: hText,
      // --- прогресс 0/5 ---
      first_n: N,
      first_reward_total: C.FIRST_REWARD_TOTAL,
      confirmed,
      friends_to_fifth: Math.max(0, N - confirmed),
      progress: { done: Math.min(confirmed, N), total: N },
      progress_text: buildProgressText(confirmed),
      onReviewReferrals: cnt.rows[0].on_review,
      // --- тексты и параметры правил ---
      bonus_per_try: C.BONUS_PER_TRY,
      friend_first_buy_bonus: C.FRIEND_FIRST_BUY_BONUS,
      min_purchase_stars: C.MIN_PURCHASE_STARS,
      purchase_hold_days: C.PURCHASE_HOLD_DAYS,
      earned_bonuses: earnedBonuses,
      cashback_bonuses_earned: earnedPurchase,
      // --- обмен 10 → 1 ---
      can_convert: canConvert,
      needed_for_convert: cv.needed,
      convert_hint: canConvert ? null : (cvToday >= C.MAX_CONVERTS_PER_DAY ? `Лимит обменов на сегодня: ${C.MAX_CONVERTS_PER_DAY}` : (cv.hint && bs.held > 0 ? `${cv.hint}. Бонусы в холде пока не тратятся` : cv.hint)),
      convert_bonuses: C.CONVERT_BONUSES,
      convert_tries: C.CONVERT_TRIES,
      converts_left_today: Math.max(0, C.MAX_CONVERTS_PER_DAY - cvToday),
      bonuses_expiring_soon: expSoon,
      bonus_ttl_days: C.BONUS_TTL_DAYS,
      unseen_events: unseenEvents,                                            // [{id, text}] — покупки друзей, ещё не показанные
    };
  }

  // ---------- ЭНДПОИНТЫ ----------
  app.post('/api/referral/info', async (req, res) => {
    const tgUser = authed(req, res); if (!tgUser) return;
    try { res.json({ success: true, ...(await getSummary(tgUser.id)) }); }
    catch (e) { logError('referral-info', e.message); res.status(500).json({ error: 'Server error' }); }
  });

  // Список приглашённых (pending + confirmed): статус, «принёс бонусы» (brought), «на проверке» (on_review)
  app.post('/api/referral/list', async (req, res) => {
    const tgUser = authed(req, res); if (!tgUser) return;
    try {
      await ready;
      const r = await pool.query(
        `SELECT r.invited_id, r.status, r.reward, r.position, r.created_at, r.confirmed_at, r.flagged, u.first_name, u.photo_url,
                COALESCE((SELECT SUM(b.amount) FROM bonus_transactions b
                          WHERE b.user_id = r.referrer_id AND b.type IN ('earn_purchase','refund') AND b.meta->>'buyer_id' = r.invited_id::text), 0)::int AS brought,
                (SELECT b2.amount FROM bonus_transactions b2 WHERE b2.idempotency_key = 'friend:' || r.invited_id::text) AS reward_bonuses
         FROM referrals r
         LEFT JOIN users u ON u.tg_id = r.invited_id
         WHERE r.referrer_id = $1 AND r.status IN ('pending','confirmed')
         ORDER BY r.created_at DESC LIMIT 200`, [tgUser.id]);
      res.json({
        success: true,
        items: r.rows.map((x) => ({
          invited_id: String(x.invited_id), status: x.status, position: x.position,
          created_at: x.created_at, confirmed_at: x.confirmed_at, first_name: x.first_name, photo_url: x.photo_url,
          reward_bonuses: x.reward_bonuses ? Number(x.reward_bonuses) : 0,
          brought: Math.max(0, Number(x.brought) || 0),
          on_review: x.status === 'pending' && x.flagged === true,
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

  // Обмен: 10 доступных бонусов → 1 примерка. Блокируем строку юзера, проверяем лимит/наличие, пишем ledger — всё в одной транзакции.
  app.post('/api/referral/convert', async (req, res) => {
    const tgUser = authed(req, res); if (!tgUser) return;
    try {
      await ready;
      const reqId = cleanReqId(req.body?.requestId);       // защита от двойного нажатия/повтора запроса
      const out = await withTx(async (db) => {
        const u = await db.query('SELECT bonus_balance, is_banned FROM users WHERE tg_id = $1 FOR UPDATE', [tgUser.id]);
        if (!u.rows.length) return { code: 404, body: { success: false, error: 'Пользователь не найден' } };
        if (u.rows[0].is_banned) return { code: 403, body: { success: false, error: 'Недоступно' } };
        const key = reqId ? `convert:${tgUser.id}:${reqId}` : `convert:${tgUser.id}:${Date.now()}:${crypto.randomUUID()}`;
        if (reqId) {
          const dup = await db.query('SELECT 1 FROM bonus_transactions WHERE idempotency_key = $1', [key]);
          if (dup.rowCount) return { code: 200, body: { success: true, duplicate: true, tries_added: 0, bonus_left: u.rows[0].bonus_balance } };
        }
        const today = (await db.query(
          `SELECT COUNT(*)::int AS c FROM bonus_transactions WHERE user_id = $1 AND type = 'convert' AND created_at > NOW() - INTERVAL '24 hours'`, [tgUser.id])).rows[0].c;
        if (today >= C.MAX_CONVERTS_PER_DAY) {
          return { code: 429, body: { success: false, error: `Не больше ${C.MAX_CONVERTS_PER_DAY} обменов в сутки. Попробуй завтра`, reason: 'convert_daily_limit' } };
        }
        const st = await getBonusState(db, tgUser.id);
        const cv = convertState(st.available);
        if (!cv.can_convert) {
          return { code: 400, body: { success: false, error: st.held > 0 ? `${cv.hint}. Бонусы в холде пока не тратятся` : cv.hint, reason: 'not_enough_available', needed: cv.needed } };
        }
        const id = await spendBonus(db, { userId: tgUser.id, amount: C.CONVERT_BONUSES, type: 'convert', refId: reqId, key, meta: { ...clientMeta(req), tries: C.CONVERT_TRIES } });
        if (!id) return { code: 200, body: { success: true, duplicate: true, tries_added: 0, bonus_left: st.balance } };
        const up = await db.query('UPDATE users SET balance = balance + $1 WHERE tg_id = $2 RETURNING bonus_balance, balance', [C.CONVERT_TRIES, tgUser.id]);
        return { code: 200, body: { success: true, tries_added: C.CONVERT_TRIES, bonus_left: up.rows[0].bonus_balance, balance: up.rows[0].balance } };
      });
      const info = out.code === 200 ? await getSummary(tgUser.id).catch(() => null) : null;
      res.status(out.code).json({ ...out.body, ...(info ? { info } : {}) });
    } catch (e) { logError('referral-convert', e.message); res.status(500).json({ success: false, error: 'Server error' }); }
  });

  // История бонусов (последние 20 операций). Путь «withdraw_history» оставлен для совместимости с фронтом.
  const historyHandler = async (req, res) => {
    const tgUser = authed(req, res); if (!tgUser) return;
    try {
      await ready;
      const r = await pool.query(
        `SELECT id, amount, type, created_at, available_at, expires_at FROM bonus_transactions
         WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 20`, [tgUser.id]);
      res.json({ success: true, items: r.rows.map((x) => ({ ...x, amount: Number(x.amount), label: LABELS[x.type] || x.type, held: !!(x.available_at && new Date(x.available_at) > new Date()) })) });
    } catch (e) { logError('referral-history', e.message); res.status(500).json({ error: 'Server error' }); }
  };
  app.post('/api/referral/withdraw_history', historyHandler);
  app.post('/api/referral/history', historyHandler);

  // ----- админ: снять флаг «на проверке» (только users.is_admin) -----
  app.post('/api/admin/referral/unflag', async (req, res) => {
    const tgUser = authed(req, res); if (!tgUser) return;
    try {
      await ready;
      const a = await pool.query('SELECT is_admin FROM users WHERE tg_id = $1', [tgUser.id]);
      if (a.rows[0]?.is_admin !== true) return res.status(403).json({ success: false, error: 'Forbidden' });
      const invitedId = Number(req.body?.invited_id), ip = typeof req.body?.ip === 'string' ? req.body.ip : null;
      const updated = await unflag({ invitedId: Number.isSafeInteger(invitedId) && invitedId > 0 ? invitedId : null, ip });
      res.json({ success: true, updated });
    } catch (e) { logError('referral-unflag', e.message); res.status(500).json({ success: false, error: 'Server error' }); }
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
          const id = await spendBonus(db, { userId: user_id, amount: expired, type: 'expire', key });
          return id ? expired : 0;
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

  // ---------- ОТЧЁТ ДЛЯ АДМИНА (команда /refaudit в боте) ----------
  async function auditText() {
    await ready;
    const BONUS_RUB = C.COST_PER_TRY_RUB / C.BONUSES_PER_TRY;                     // 0.4 ₽ за бонус
    const tot = (await pool.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status='confirmed')::int AS ok, COUNT(*) FILTER (WHERE status='pending')::int AS pend, COUNT(*) FILTER (WHERE flagged)::int AS flagged FROM referrals`)).rows[0];
    const iss = (await pool.query(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE created_at > NOW() - INTERVAL '7 days'),0)::int AS w, COALESCE(SUM(amount),0)::int AS t
       FROM bonus_transactions WHERE amount > 0 AND type IN ('earn_friend','earn_purchase','friend_bonus','wheel','earn_wheel')`)).rows[0];
    const red = (await pool.query(
      `SELECT COALESCE(SUM(-amount) FILTER (WHERE type='convert'),0)::int AS cb,
              COALESCE(SUM(-amount) FILTER (WHERE type='withdraw'),0)::int AS wb,
              COALESCE(SUM(-amount) FILTER (WHERE type='refund'),0)::int AS rb,
              COALESCE(SUM(-amount) FILTER (WHERE type='expire'),0)::int AS eb
       FROM bonus_transactions WHERE amount < 0`)).rows[0];
    const outstanding = (await pool.query(`SELECT COALESCE(SUM(bonus_balance) FILTER (WHERE bonus_balance > 0),0)::int AS s FROM users`)).rows[0].s;
    const triesOut = Math.round(red.cb / C.CONVERT_BONUSES * C.CONVERT_TRIES + red.wb / 50 * 5);   // wb — старые выводы (50 → 5), если были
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
    const fl = await pool.query(`SELECT invited_id, referrer_id, ip FROM referrals WHERE flagged ORDER BY created_at DESC LIMIT 15`);
    const rev = (await pool.query(`SELECT COALESCE(SUM(stars),0)::int AS s, COALESCE(SUM(COALESCE(tries, stars / ${C.STARS_PER_TRY})),0)::int AS tr, COUNT(DISTINCT tg_id)::int AS buyers FROM payments WHERE tg_id IN (SELECT invited_id FROM referrals) AND product <> 'gift'`)).rows[0];

    const revRub = Math.round(rev.s * C.STAR_RUB);
    // Реальные расходы: примерки, выданные обменом + ещё не потраченные бонусы (обязательство) +
    // бесплатные примерки приглашённым + примерки, которые купили сами друзья.
    const costRub = Math.round((triesOut + tot.total * C.FIRST_FREE_TRIES + rev.tr) * C.COST_PER_TRY_RUB + outstanding * BONUS_RUB);
    const profit = revRub - costRub;

    let wh = { n: 0, t: 0, w: 0 };
    try { wh = (await pool.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(credited),0)::int AS t, COALESCE(SUM(credited) FILTER (WHERE created_at > NOW() - INTERVAL '7 days'),0)::int AS w FROM wheel_spins`)).rows[0]; } catch {}
    let m = `👥 <b>Рефералы</b>\n\nВсего приглашений: <b>${tot.total}</b> (засчитано ${tot.ok}, ждут ${tot.pend}, на проверке ${tot.flagged})\n\n`;
    m += `💎 <b>Бонусы</b>\nВыдано: за 7 дней <b>${iss.w}</b>, всего <b>${iss.t}</b> ≈ ${Math.round(iss.t * BONUS_RUB)} ₽ (по ${BONUS_RUB} ₽/бонус)\n`;
    m += `Обменено: <b>${red.cb}</b> бонусов → <b>${triesOut}</b> ${triesWord(triesOut)} ≈ ${triesOut * C.COST_PER_TRY_RUB} ₽ (по ${C.COST_PER_TRY_RUB} ₽/примерка)\n`;
    m += `Сгорело: ${red.eb} · Возвраты платежей: ${red.rb} · Лежит на счетах: ${outstanding} ≈ ${Math.round(outstanding * BONUS_RUB)} ₽\n\n`;
    m += `🎡 <b>Колесо</b>: спинов ${wh.n}, выдано бонусов всего ${wh.t} ≈ ${Math.round(wh.t * BONUS_RUB)} ₽ (за 7 дней: ${wh.w})\n\n`;
    m += `💰 <b>Окупаемость</b>\nПриглашённые купили: <b>${rev.buyers}</b> чел. на <b>${rev.s}⭐</b> ≈ ${revRub} ₽\n`;
    m += `Расходы (обменянные примерки + бонусы на счетах + их бесплатные + купленные ими): ≈ ${costRub} ₽\n`;
    m += `Итог: <b>${profit >= 0 ? '+' : ''}${profit} ₽</b> ${profit >= 0 ? '✅' : '❌ — уменьши награды'}\n\n`;
    m += `<b>Топ за 7 дней:</b>\n` + (top.rows.map((x) => `• ${esc(x.first_name || '—')} <code>${x.referrer_id}</code> — ${x.c} друзей, +${x.earned} ${bonusWord(x.earned)}`).join('\n') || '—');
    m += `\n\n<b>Подозрительные:</b>\n`
      + (sus.rows.map((x) => `⚠️ <code>${x.referrer_id}</code> — ${x.c} друзей за 24ч`).join('\n') || '')
      + (fl.rows.map((x) => `\n🚩 <code>${x.invited_id}</code> (пригласил <code>${x.referrer_id}</code>, IP ${esc(x.ip || '—')}) — снять: /refunflag ${x.invited_id}`).join(''));
    if (!sus.rows.length && !fl.rows.length) m += 'нет ✅';
    return m;
  }

  // «core» — общий слой для wheel.js: транзакции, ledger, состояние бонусов, авторизация
  const core = { ready, withTx, addBonus, spendBonus, getBonusState, authed, cleanReqId, REF_CONFIG: C };

  return {
    ready, core, resolveInviter, register, registerFromBotStart, notifyFirstVisit,
    confirmOnFirstTryon, onPurchase, onRefund, unflag, getSummary, auditText, runExpiry,
    firstFreeTries: () => Math.max(0, Number(C.FIRST_FREE_TRIES) || 0),
  };
}
