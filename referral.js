// ============================================================
// referral.js — реферальная система Style Room
// Кладётся рядом с server.js (папка gf-backend). Подключается одной
// строкой в server.js: initReferrals({...}). Все эндпоинты — POST с initData,
// как и остальной API проекта.
// ============================================================

// ---------- ПРАВИЛА (меняй здесь) ----------
export const REF_CONFIG = {
  FIRST_N: 3,               // за первых N засчитанных друзей даём бесплатную награду (каждая стоит тебе ~4 ₽)
  FIRST_REWARD: 1,          // ...по столько примерок за каждого
  MILESTONE_STEP: 10,       // рубеж: каждый 10-й друг (10, 20, 30…)
  MILESTONE_REWARD: 0,      // 0 = рубежи выключены (раньше +5 бесплатных примерок = 20 ₽ убытка)

  // 💸 ГЛАВНОЕ: награда, которая оплачивается деньгами друзей
  CASHBACK_PERCENT: 20,     // с каждой покупки приглашённого пригласившему возвращается N% примерками
  STARS_PER_TRY: 10,        // «розничная» цена примерки в ⭐ (для расчёта кэшбэка)
  FRIEND_FIRST_BUY_BONUS: 2,// другу, пришедшему по приглашению: +N примерок к его ПЕРВОЙ покупке (0 = выключить)
  MIN_PURCHASE_STARS: 50,   // кэшбэк и бонус только с покупок от N⭐ (покупка 1 примерки за 10⭐ иначе уходит в минус)
  STAR_RUB: 1.2,            // сколько ₽ ты получаешь с 1 ⭐ после вывода (для отчёта)
  FIRST_FREE_TRIES: 1,      // бесплатные примерки новому юзеру при первом заходе (0 = выключить)
  SUSPICIOUS_PER_DAY: 10,   // если у одного реферера ≥ N засчитанных за 24ч — алерт админам
  COST_PER_TRY_RUB: 4,      // для отчёта /refaudit (себестоимость 3–5 ₽)
};

// Сколько примерок даёт k-й засчитанный друг
export function rewardForPosition(k) {
  const c = REF_CONFIG;
  if (k <= c.FIRST_N) return { amount: c.FIRST_REWARD, milestone: false };
  if (c.MILESTONE_REWARD > 0 && k % c.MILESTONE_STEP === 0) return { amount: c.MILESTONE_REWARD, milestone: true };
  return { amount: 0, milestone: false };
}

// ---------- склонения ----------
function plural(n, one, few, many) {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}
const peopleWord = (n) => (n % 10 >= 1 && n % 10 <= 4 && !(n % 100 >= 11 && n % 100 <= 14)) ? 'человека' : 'человек';
const triesWord = (n) => plural(n, 'примерка', 'примерки', 'примерок');
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function initReferrals({ app, pool, verifyTelegramInitData, sendMessage, logError, giveAchievement, FRONT_URL, BOT_NAME }) {
  const C = REF_CONFIG;
  const openKb = { inline_keyboard: [[{ text: '🛍 Открыть Style Room', web_app: { url: FRONT_URL } }]] };

  // ---------- МИГРАЦИИ (идемпотентные, выполняются при старте) ----------
  const ready = (async () => {
    try {
      await pool.query(`CREATE TABLE IF NOT EXISTS referrals (
        invited_id BIGINT PRIMARY KEY,                -- один приглашённый = один реферер
        referrer_id BIGINT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',       -- pending | confirmed | rejected
        position INT,                                 -- какой по счёту засчитанный друг
        reward INT NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'app',           -- app (startapp) | bot (/start)
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        confirmed_at TIMESTAMPTZ
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS referrals_referrer_idx ON referrals (referrer_id, status)`);
      // журнал начислений для аудита: { user_id, referrer_id, milestone, amount, created_at }
      await pool.query(`CREATE TABLE IF NOT EXISTS referral_rewards (
        id SERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL,                      -- приглашённый, чья примерка засчитала приглашение
        referrer_id BIGINT NOT NULL,
        position INT NOT NULL,
        milestone BOOLEAN NOT NULL DEFAULT FALSE,
        amount INT NOT NULL,
        seen BOOLEAN NOT NULL DEFAULT FALSE,          -- показали ли уведомление внутри приложения
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id)                              -- вторая защита от двойного начисления
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS referral_rewards_ref_idx ON referral_rewards (referrer_id, created_at DESC)`);
      // журнал кэшбэка с покупок друзей и бонусов друзьям за первую покупку
      await pool.query(`CREATE TABLE IF NOT EXISTS referral_cashback (
        id SERIAL PRIMARY KEY,
        kind TEXT NOT NULL,                           -- cashback (пригласившему) | friend_bonus (другу)
        charge_id TEXT NOT NULL,                      -- платёж, за который начислено
        referrer_id BIGINT NOT NULL,
        buyer_id BIGINT NOT NULL,
        stars INT NOT NULL DEFAULT 0,
        amount INT NOT NULL,                          -- сколько примерок начислено
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (charge_id, kind)                      -- один платёж = одно начисление
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS referral_cashback_ref_idx ON referral_cashback (referrer_id)`);
      await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS tries INT`).catch(() => {}); // сколько примерок куплено (для честного отчёта)
      // флаг «бесплатная примерка при первом заходе уже выдана»; старым юзерам = TRUE (им не выдаём)
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS free_trial_used BOOLEAN NOT NULL DEFAULT TRUE`);
      await pool.query(`ALTER TABLE users ALTER COLUMN free_trial_used SET DEFAULT FALSE`);
      // перенос старых рефералов (старая схема: users.ref_by / ref_rewarded), чтобы счётчики не обнулились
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

  // ---------- ХЕЛПЕРЫ ----------
  async function validInviter(id, tgId) {
    if (!Number.isSafeInteger(id) || id <= 0 || id === tgId) return null;   // нельзя пригласить себя
    const r = await pool.query('SELECT is_banned FROM users WHERE tg_id = $1', [id]);
    if (!r.rows.length || r.rows[0].is_banned) return null;                 // реферер должен существовать
    return id;
  }

  // Определить реферера для НОВОГО юзера (вызывается из /api/auth только при создании записи)
  async function resolveInviter(tgId, refCode) {
    await ready;
    const pre = await pool.query('SELECT referrer_id FROM referrals WHERE invited_id = $1', [tgId]);
    if (pre.rows.length) return validInviter(Number(pre.rows[0].referrer_id), tgId); // пришёл через /start ref_
    if (typeof refCode === 'string' && refCode.startsWith('ref_')) return validInviter(Number(refCode.slice(4).split('_')[0]), tgId); // ref_123 или ref_123_p456_ssh
    return null;
  }

  // Создать pending-приглашение. Повтор/смена реферера невозможны (PRIMARY KEY).
  async function register(referrerId, invitedId, source = 'app') {
    await ready;
    if (!referrerId || !invitedId || Number(referrerId) === Number(invitedId)) return false;
    const r = await pool.query(
      `INSERT INTO referrals (invited_id, referrer_id, source) VALUES ($1,$2,$3) ON CONFLICT (invited_id) DO NOTHING RETURNING invited_id`,
      [invitedId, referrerId, source]);
    return r.rowCount > 0;
  }

  // Переход по t.me/bot?start=ref_123 — регистрируем, только если человека ещё нет в базе
  async function registerFromBotStart(payload, fromId) {
    await ready;
    const inviter = await validInviter(Number(String(payload).slice(4)), fromId);
    if (!inviter) return false;
    const exists = await pool.query('SELECT 1 FROM users WHERE tg_id = $1', [fromId]);
    if (exists.rows.length) return false;      // уже заходил — приглашение не засчитывается
    return register(inviter, fromId, 'bot');
  }

  function triesPhrase(n) {
    return `${n} ${plural(n, 'бесплатная примерка', 'бесплатные примерки', 'бесплатных примерок')}`;
  }

  // Чат-сообщение новому юзеру о бесплатной примерке
  function notifyFirstVisit(tgId, tries) {
    if (!tries || tries <= 0) return;
    const verb = tries === 1 ? 'доступна' : 'доступны';
    sendMessage(tgId, `🎁 Вам ${verb} ${triesPhrase(tries)}. Попробуйте прямо сейчас!`, openKb).catch(() => {});
  }

  // ---------- ПОДТВЕРЖДЕНИЕ ПРИГЛАШЕНИЯ (после первой успешной примерки приглашённого) ----------
  async function confirmOnFirstTryon(invitedId) {
    let db;
    try {
      await ready;
      const p = await pool.query(`SELECT referrer_id FROM referrals WHERE invited_id = $1 AND status = 'pending'`, [invitedId]);
      if (!p.rows.length) return null;                       // не приглашённый или уже засчитан — идемпотентно
      const referrerId = Number(p.rows[0].referrer_id);

      db = await pool.connect();
      await db.query('BEGIN');
      // блокируем реферера: его друзья засчитываются строго по очереди, позиция считается без гонок
      const ref = await db.query('SELECT tg_id, is_banned FROM users WHERE tg_id = $1 FOR UPDATE', [referrerId]);
      const claim = await db.query(
        `UPDATE referrals SET status = 'confirmed', confirmed_at = NOW() WHERE invited_id = $1 AND status = 'pending' RETURNING invited_id`,
        [invitedId]);
      if (!claim.rowCount) { await db.query('ROLLBACK'); return null; }   // параллельный вызов уже засчитал
      if (!ref.rows.length || ref.rows[0].is_banned) {
        await db.query(`UPDATE referrals SET status = 'rejected' WHERE invited_id = $1`, [invitedId]);
        await db.query('COMMIT'); return null;
      }
      const cnt = await db.query(`SELECT COUNT(*)::int AS c FROM referrals WHERE referrer_id = $1 AND status = 'confirmed'`, [referrerId]);
      const position = cnt.rows[0].c;                        // текущий уже включён
      const { amount, milestone } = rewardForPosition(position);
      await db.query(`UPDATE referrals SET position = $2, reward = $3 WHERE invited_id = $1`, [invitedId, position, amount]);
      await db.query(
        `INSERT INTO referral_rewards (user_id, referrer_id, position, milestone, amount) VALUES ($1,$2,$3,$4,$5)`,
        [invitedId, referrerId, position, milestone, amount]);
      if (amount > 0) await db.query('UPDATE users SET balance = balance + $1 WHERE tg_id = $2', [amount, referrerId]);
      await db.query('UPDATE users SET ref_rewarded = TRUE WHERE tg_id = $1', [invitedId]);
      await db.query('COMMIT');
      db.release(); db = null;   // освобождаем соединение ДО уведомлений, иначе при параллельных вызовах пул встаёт
      console.log(`[referral] reward referrer=${referrerId} invited=${invitedId} pos=${position} +${amount}${milestone ? ' MILESTONE' : ''}`);

      // --- уведомления в чат бота ---
      const next = (Math.floor(position / C.MILESTONE_STEP) + 1) * C.MILESTONE_STEP;
      const cashTail = `\n\n💸 Когда друг купит примерки, тебе вернётся ${C.CASHBACK_PERCENT}% примерками.`;
      let text;
      if (milestone) {
        text = `🎉 Ты пригласил ${position} друзей! +${amount} ${triesWord(amount)} зачислено. Следующая награда — на ${position + C.MILESTONE_STEP} приглашённых`;
      } else if (amount > 0) {
        text = `🎉 +${amount} ${triesWord(amount)} за приглашение! Ты пригласил ${position} ${peopleWord(position)}` + cashTail;
      } else {
        text = `👥 Друг сделал первую примерку и засчитан! Приглашено: ${position}` + cashTail;
      }
      sendMessage(referrerId, text, openKb).catch(() => {});

      giveAchievement?.(referrerId, 'first_ref');
      if (position >= 3) giveAchievement?.(referrerId, 'three_refs');

      // --- мониторинг накрутки ---
      const day = await pool.query(
        `SELECT COUNT(*)::int AS c FROM referrals WHERE referrer_id = $1 AND status = 'confirmed' AND confirmed_at > NOW() - INTERVAL '24 hours'`,
        [referrerId]);
      if (day.rows[0].c === C.SUSPICIOUS_PER_DAY) {
        const admins = await pool.query('SELECT tg_id FROM users WHERE is_admin = TRUE');
        for (const a of admins.rows) {
          sendMessage(a.tg_id, `⚠️ <b>Реферальный алерт</b>\n\nЮзер <code>${referrerId}</code>: ${C.SUSPICIOUS_PER_DAY} засчитанных друзей за 24ч.\nПроверь: /refaudit`).catch(() => {});
        }
      }
      return { referrerId, position, amount, milestone };
    } catch (e) {
      await db?.query('ROLLBACK').catch(() => {});
      logError('referral-confirm', e.message);
      return null;                                           // ошибка рефералки не должна ломать примерку
    } finally { db?.release(); }
  }

  // ---------- 💸 ПОКУПКА ПРИГЛАШЁННОГО: кэшбэк пригласившему + бонус другу ----------
  // Вызывается из server.js после успешной оплаты. Безопасно вызывать повторно (UNIQUE по charge_id).
  async function onPurchase({ buyerId, chargeId, stars, productType, tries = 0 }) {
    try {
      await ready;
      if (!buyerId || !chargeId || !(stars > 0) || productType === 'gift') return null;
      // запоминаем, сколько примерок куплено (для подсчёта прибыли в /refaudit)
      let boughtTries = Number(tries) || 0;
      if (!boughtTries && String(productType).startsWith('sub_')) {
        const sr = await pool.query('SELECT tries FROM subscriptions WHERE id = $1', [String(productType).replace('sub_', '')]).catch(() => null);
        boughtTries = Number(sr?.rows?.[0]?.tries) || 0;
      }
      if (boughtTries > 0) await pool.query('UPDATE payments SET tries = $1 WHERE charge_id = $2', [boughtTries, chargeId]).catch(() => {});
      if (stars < C.MIN_PURCHASE_STARS) return null;             // слишком маленькая покупка — без кэшбэка и бонуса
      const r = await pool.query(`SELECT referrer_id FROM referrals WHERE invited_id = $1 AND status IN ('pending','confirmed')`, [buyerId]);
      if (!r.rows.length) return null;                          // человек пришёл не по приглашению
      const referrerId = Number(r.rows[0].referrer_id);
      const bu = await pool.query('SELECT first_name FROM users WHERE tg_id = $1', [buyerId]);
      const buyerName = esc(bu.rows[0]?.first_name || 'Друг');

      // 1) кэшбэк пригласившему: N% от стоимости покупки, переведённых в примерки (минимум 1)
      const ref = await pool.query('SELECT is_banned FROM users WHERE tg_id = $1', [referrerId]);
      if (C.CASHBACK_PERCENT > 0 && ref.rows.length && !ref.rows[0].is_banned) {
        const amount = Math.max(1, Math.floor(stars * C.CASHBACK_PERCENT / 100 / C.STARS_PER_TRY));
        const ins = await pool.query(
          `INSERT INTO referral_cashback (kind, charge_id, referrer_id, buyer_id, stars, amount) VALUES ('cashback',$1,$2,$3,$4,$5) ON CONFLICT (charge_id, kind) DO NOTHING RETURNING id`,
          [chargeId, referrerId, buyerId, stars, amount]);
        if (ins.rowCount) {
          await pool.query('UPDATE users SET balance = balance + $1 WHERE tg_id = $2', [amount, referrerId]);
          sendMessage(referrerId, `💸 <b>${buyerName}</b> купил(а) примерки — тебе кэшбэк <b>+${amount} ${triesWord(amount)}</b>!\n\nС каждой покупки друзей тебе возвращается ${C.CASHBACK_PERCENT}%.`, openKb).catch(() => {});
          console.log(`[referral] cashback referrer=${referrerId} buyer=${buyerId} +${amount}`);
        }
      }

      // 2) бонус другу за первую покупку (чтобы он решился купить)
      if (C.FRIEND_FIRST_BUY_BONUS > 0) {
        const cnt = await pool.query('SELECT COUNT(*)::int AS c FROM payments WHERE tg_id = $1', [buyerId]);
        if (cnt.rows[0].c === 1) {
          const b = C.FRIEND_FIRST_BUY_BONUS;
          const ins2 = await pool.query(
            `INSERT INTO referral_cashback (kind, charge_id, referrer_id, buyer_id, stars, amount) VALUES ('friend_bonus',$1,$2,$3,$4,$5) ON CONFLICT (charge_id, kind) DO NOTHING RETURNING id`,
            [chargeId, referrerId, buyerId, stars, b]);
          if (ins2.rowCount) {
            await pool.query('UPDATE users SET balance = balance + $1 WHERE tg_id = $2', [b, buyerId]);
            sendMessage(buyerId, `🎁 Подарок за первую покупку по приглашению: <b>+${b} ${triesWord(b)}</b>!`, openKb).catch(() => {});
          }
        }
      }
      return { referrerId };
    } catch (e) { logError('referral-purchase', e.message); return null; }   // ошибка рефералки не должна ломать оплату
  }

  // ---------- СВОДКА ДЛЯ ПРИЛОЖЕНИЯ ----------
  async function getSummary(tgId) {
    await ready;
    const cnt = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'confirmed')::int AS confirmed,
              COUNT(*) FILTER (WHERE status = 'pending')::int AS pending
       FROM referrals WHERE referrer_id = $1`, [tgId]);
    const earned = await pool.query('SELECT COALESCE(SUM(amount),0)::int AS s FROM referral_rewards WHERE referrer_id = $1', [tgId]);
    const cb = await pool.query(`SELECT COALESCE(SUM(amount),0)::int AS s, COUNT(DISTINCT buyer_id)::int AS buyers FROM referral_cashback WHERE referrer_id = $1 AND kind = 'cashback'`, [tgId]);
    const un = await pool.query(
      `SELECT id, position, milestone, amount FROM referral_rewards WHERE referrer_id = $1 AND seen = FALSE ORDER BY id ASC LIMIT 20`, [tgId]);
    const u = await pool.query('SELECT balance, free_trial_used FROM users WHERE tg_id = $1', [tgId]);
    const confirmed = cnt.rows[0].confirmed;
    const next = (Math.floor(confirmed / C.MILESTONE_STEP) + 1) * C.MILESTONE_STEP;
    return {
      referralCount: confirmed,
      pendingReferrals: cnt.rows[0].pending,
      earnedTries: earned.rows[0].s + cb.rows[0].s,
      cashbackEarned: cb.rows[0].s,
      friendsBought: cb.rows[0].buyers,
      cashbackPercent: C.CASHBACK_PERCENT,
      friendBuyBonus: C.FRIEND_FIRST_BUY_BONUS,
      nextMilestone: next,
      remainingToMilestone: next - confirmed,
      milestoneReward: C.MILESTONE_REWARD,
      firstN: C.FIRST_N,
      firstReward: C.FIRST_REWARD,
      balance: u.rows[0]?.balance ?? 0,
      freeTrialUsed: !!u.rows[0]?.free_trial_used,
      link: `https://t.me/${BOT_NAME}?start=ref_${tgId}`,
      unseen: un.rows,
    };
  }

  // ---------- ЭНДПОИНТЫ ----------
  const authed = (req, res) => {
    const tgUser = verifyTelegramInitData(req.body?.initData || '');
    if (!tgUser) { res.status(401).json({ error: 'Unauthorized' }); return null; }   // гость без initData
    return tgUser;
  };

  // Сводка: счётчики, прогресс, баланс, непоказанные награды
  app.post('/api/referral/info', async (req, res) => {
    const tgUser = authed(req, res); if (!tgUser) return;
    try { res.json({ success: true, ...(await getSummary(tgUser.id)) }); }
    catch (e) { logError('referral-info', e.message); res.status(500).json({ error: 'Server error' }); }
  });

  // Список приглашённых для раздела «Мои приглашения»
  app.post('/api/referral/list', async (req, res) => {
    const tgUser = authed(req, res); if (!tgUser) return;
    try {
      await ready;
      const r = await pool.query(
        `SELECT r.invited_id, r.status, r.reward, r.position, r.created_at, r.confirmed_at, u.first_name, u.photo_url
         FROM referrals r LEFT JOIN users u ON u.tg_id = r.invited_id
         WHERE r.referrer_id = $1 AND r.status IN ('pending','confirmed')
         ORDER BY r.created_at DESC LIMIT 200`, [tgUser.id]);
      res.json({ success: true, items: r.rows.map(x => ({ ...x, invited_id: String(x.invited_id) })) });
    } catch (e) { logError('referral-list', e.message); res.status(500).json({ error: 'Server error' }); }
  });

  // Отметить награды показанными (чтобы модалка/toast не повторялись)
  app.post('/api/referral/seen', async (req, res) => {
    const tgUser = authed(req, res); if (!tgUser) return;
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 50);
    try {
      if (ids.length) await pool.query('UPDATE referral_rewards SET seen = TRUE WHERE referrer_id = $1 AND id = ANY($2)', [tgUser.id, ids]);
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'Server error' }); }
  });

  // ---------- ОТЧЁТ ДЛЯ АДМИНА (команда /refaudit в боте) ----------
  async function auditText() {
    await ready;
    const tot = (await pool.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status='confirmed')::int AS ok, COUNT(*) FILTER (WHERE status='pending')::int AS pend FROM referrals`)).rows[0];
    const paid = (await pool.query(`SELECT COALESCE(SUM(amount) FILTER (WHERE created_at > NOW() - INTERVAL '7 days'),0)::int AS w, COALESCE(SUM(amount),0)::int AS t FROM referral_rewards`)).rows[0];
    const top = await pool.query(
      `SELECT r.referrer_id, u.first_name, COUNT(*)::int AS c, COALESCE(SUM(r.reward),0)::int AS earned
       FROM referrals r LEFT JOIN users u ON u.tg_id = r.referrer_id
       WHERE r.status = 'confirmed' AND r.confirmed_at > NOW() - INTERVAL '7 days'
       GROUP BY r.referrer_id, u.first_name ORDER BY c DESC LIMIT 10`);
    const sus = await pool.query(
      `SELECT referrer_id, COUNT(*)::int AS c FROM referrals WHERE status='confirmed' AND confirmed_at > NOW() - INTERVAL '24 hours'
       GROUP BY referrer_id HAVING COUNT(*) >= $1 ORDER BY c DESC LIMIT 10`, [C.SUSPICIOUS_PER_DAY]);
    const rev = (await pool.query(`SELECT COALESCE(SUM(stars),0)::int AS s, COALESCE(SUM(COALESCE(tries, stars / ${C.STARS_PER_TRY})),0)::int AS tr, COUNT(DISTINCT tg_id)::int AS buyers FROM payments WHERE tg_id IN (SELECT invited_id FROM referrals) AND product <> 'gift'`)).rows[0];
    const cbk = (await pool.query(`SELECT COALESCE(SUM(amount),0)::int AS a FROM referral_cashback`)).rows[0];
    const revRub = Math.round(rev.s * C.STAR_RUB);
    const costRub = (paid.t + cbk.a + tot.total * C.FIRST_FREE_TRIES + rev.tr) * C.COST_PER_TRY_RUB; // + примерки, которые купили сами друзья
    let m = `👥 <b>Рефералы</b>\n\nВсего приглашений: <b>${tot.total}</b> (засчитано ${tot.ok}, ждут ${tot.pend})\n`;
    m += `Выдано примерок: за 7 дней <b>${paid.w}</b>, всего <b>${paid.t}</b>\n≈ расход: <b>${paid.t * C.COST_PER_TRY_RUB} ₽</b> (по ${C.COST_PER_TRY_RUB} ₽/примерка)\n\n`;
    m += `💰 <b>Окупаемость</b>\nПриглашённые купили: <b>${rev.buyers}</b> чел. на <b>${rev.s}⭐</b> ≈ ${revRub} ₽\nКэшбэк и бонусы выданы: ${cbk.a} ${triesWord(cbk.a)}\nРасходы на примерки (купленные друзьями + награды + их бесплатные): ≈ ${costRub} ₽\nИтог: <b>${revRub - costRub >= 0 ? '+' : ''}${revRub - costRub} ₽</b> ${revRub - costRub >= 0 ? '✅' : '❌ — уменьши FIRST_N или награды'}\n\n`;
    m += `<b>Топ за 7 дней:</b>\n` + (top.rows.map(x => `• ${esc(x.first_name || '—')} <code>${x.referrer_id}</code> — ${x.c} друзей, +${x.earned}`).join('\n') || '—');
    m += `\n\n<b>Подозрительные (≥${C.SUSPICIOUS_PER_DAY} за 24ч):</b>\n` + (sus.rows.map(x => `⚠️ <code>${x.referrer_id}</code> — ${x.c}`).join('\n') || 'нет ✅');
    return m;
  }

  return {
    ready, resolveInviter, register, registerFromBotStart, notifyFirstVisit,
    confirmOnFirstTryon, onPurchase, getSummary, auditText,
    firstFreeTries: () => Math.max(0, Number(C.FIRST_FREE_TRIES) || 0),
  };
}
