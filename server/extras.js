// Reminders (web push + optional email), share images, admin metrics and moderation, cleanup.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const webpush = require('web-push');
const db = require('./db');
const config = require('./config');
const U = require('./util');
const { award, httpError } = require('./game');

/* ---------- keys and secrets ---------- */
// On Vercel these must come from environment variables (run `npm run keys` to make them).
// On your own computer they're generated once into data/ if not set.
function secretFile(name, make) {
  if (config.SERVERLESS) return null;
  const f = path.join(config.DATA_DIR, name);
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const v = make(); fs.writeFileSync(f, JSON.stringify(v), { mode: 0o600 }); return v;
}
const vapid = config.VAPID_PUBLIC && config.VAPID_PRIVATE
  ? { publicKey: config.VAPID_PUBLIC, privateKey: config.VAPID_PRIVATE }
  : secretFile('vapid.json', () => webpush.generateVAPIDKeys());
if (vapid) webpush.setVapidDetails(config.VAPID_SUBJECT, vapid.publicKey, vapid.privateKey);
else console.warn('Push reminders are off: set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY (npm run keys)');
const ADMIN_TOKEN = config.ADMIN_TOKEN || secretFile('admin_token.json', () => crypto.randomBytes(18).toString('base64url'));

let mailer = null;
if (config.SMTP_URL) { try { mailer = require('nodemailer').createTransport(config.SMTP_URL); } catch (e) { console.warn('Email disabled:', e.message); } }

/* ---------- reminders ---------- */
// Senders are swappable (tests, or a different push/email provider).
const senders = { push: (sub, payload) => (vapid ? webpush.sendNotification(sub, payload) : Promise.reject(new Error('push not configured'))) };
async function setReminders(player, { enabled, subscription, email, tz, hour, riskAlerts }) {
  const sets = [], args = [];
  if (hour !== undefined) {
    if (hour === 'auto' || hour === null) { sets.push('remind_auto = 1'); }
    else {
      const h = Number(hour);
      if (!Number.isInteger(h) || h < 0 || h > 23) throw httpError(400, 'Pick an hour between 0 and 23');
      sets.push('remind_auto = 0', 'remind_hour = ?'); args.push(h);
    }
  }
  if (riskAlerts !== undefined) { sets.push('risk_alerts = ?'); args.push(riskAlerts ? 1 : 0); }
  if (tz) { sets.push('tz = ?'); args.push(U.safeTz(tz)); }
  if (subscription !== undefined) { sets.push('push_sub = ?'); args.push(subscription ? JSON.stringify(subscription) : null); }
  if (email !== undefined) {
    const e = String(email || '').trim();
    if (e && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw httpError(400, 'That email doesn’t look right');
    sets.push('email = ?'); args.push(e || null);
  }
  if (enabled !== undefined) { sets.push('remind = ?'); args.push(enabled ? 1 : 0); }
  if (!player.unsub_token) { sets.push('unsub_token = ?'); args.push(U.id(9)); }
  if (sets.length) await db.prepare(`UPDATE players SET ${sets.join(', ')} WHERE id = ?`).run(...args, player.id);
  if (enabled) await db.prepare('INSERT INTO events (player_id, type, date, ts) VALUES (?, ?, ?, ?)').run(player.id, 'remind_on', U.today(), Date.now());
  return { ok: true };
}

async function notify(p, title, body, kind) {
  const url = config.PUBLIC_URL + '/?utm_source=' + kind;
  let sent = false;
  if (p.push_sub) {
    try { await senders.push(JSON.parse(p.push_sub), JSON.stringify({ title, body, url })); sent = true; }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await db.prepare('UPDATE players SET push_sub = NULL WHERE id = ?').run(p.id); }
  }
  if (!sent && mailer && p.email) {
    const unsub = `${config.PUBLIC_URL}/api/unsubscribe?u=${p.unsub_token}`;
    try {
      await mailer.sendMail({ from: config.MAIL_FROM, to: p.email, subject: title,
        text: `${body}\n\nPlay: ${url}\n\nStop these emails: ${unsub}`,
        html: `<p style="font-size:16px">${body}</p><p><a href="${url}" style="background:#ff6b3d;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:bold">Play today’s MELCRABS</a></p><p style="color:#888;font-size:12px"><a href="${unsub}">Stop these emails</a></p>`,
        headers: { 'List-Unsubscribe': `<${unsub}>` } });
      sent = true;
    } catch (e) { console.warn('mail failed', e.message); }
  }
  if (sent) await db.prepare('INSERT INTO events (player_id, type, date, ts, meta) VALUES (?, ?, ?, ?, ?)').run(p.id, 'reminder_sent', U.today(), Date.now(), JSON.stringify({ kind }));
  return sent;
}

let running = false;
async function reminderTick() {
  if (running) return; running = true;
  try {
    const today = U.today();
    const hoursLeft = U.secondsToNextPuzzle() / 3600;
    const theme = config.THEMES[U.weekday(today)].name;
    const players = await db.prepare(`SELECT * FROM players WHERE remind = 1 AND (push_sub IS NOT NULL OR email IS NOT NULL)
      AND (last_daily IS NULL OR last_daily != ?)`).all(today);
    for (const p of players) {
      const hour = U.localHour(p.tz);
      const lastSent = (await db.prepare("SELECT MAX(ts) t FROM events WHERE player_id = ? AND type = 'reminder_sent'").get(p.id)).t || 0;
      if (Date.now() - lastSent < 3 * 3600000) continue; // at most one nudge every 3 hours
      const target = p.remind_hour ?? config.DEFAULT_REMIND_HOUR;
      if (p.last_reminded !== today && hour === target) {
        const streakAlive = p.last_daily === U.addDays(today, -1);
        const body = streakAlive && p.streak > 1 ? `Keep your 🔥${p.streak}-day streak going. It’s ${theme}!` : `Today’s scramble is ready. It’s ${theme}!`;
        if (await notify(p, 'MELCRABS 🦀 #' + U.gameNumber(today), body, 'daily')) await db.prepare('UPDATE players SET last_reminded = ? WHERE id = ?').run(today, p.id);
      } else if (p.risk_alerts && hoursLeft <= config.RISK_REMINDER_HOURS_LEFT && p.last_risk_reminded !== today && p.streak >= 3 && p.last_daily === U.addDays(today, -1)) {
        const h = Math.max(1, Math.floor(hoursLeft));
        const body = p.freezes ? `Your 🔥${p.streak}-day streak needs a game (or it will use a freeze). ${h}h left.` : `Your 🔥${p.streak}-day streak ends in about ${h}h. Three minutes saves it!`;
        if (await notify(p, 'Streak at risk 🦀', body, 'risk')) await db.prepare('UPDATE players SET last_risk_reminded = ? WHERE id = ?').run(today, p.id);
      }
    }
  } finally { running = false; }
}

async function unsubscribe(token) {
  return (await db.prepare('UPDATE players SET remind = 0, email = NULL WHERE unsub_token = ?').run(String(token || ''))).changes > 0;
}

/* ---------- share preview image ---------- */
let Resvg = null; try { Resvg = require('@resvg/resvg-js').Resvg; } catch { /* falls back to SVG */ }
const ogCache = new Map();
function shareSvg(sh) {
  const W = 1200, H = 630;
  const cells = (sh.grid || '').split('');
  const size = 64, gap = 12, rowW = cells.length * size + (cells.length - 1) * gap;
  const x0 = (W - rowW) / 2;
  const colors = { S: '#3ccf7a', G: '#ffc04d', M: '#2b4366', U: '#1a2b44', B: '#c77dff', b: '#2b4366' };
  const sq = cells.map((c, i) => `<rect x="${x0 + i * (size + gap)}" y="360" width="${size}" height="${size}" rx="12" fill="${colors[c]}"/>`).join('');
  const title = sh.no ? `MELCRABS #${sh.no}` : 'MELCRABS Practice';
  const t = Math.round((sh.time_ms || 0) / 1000);
  const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
    <rect width="${W}" height="${H}" fill="#0f1b2d"/>
    <text x="600" y="120" text-anchor="middle" font-family="DejaVu Sans" font-size="64" font-weight="bold" fill="#f4f1ea" letter-spacing="8">${title}</text>
    <text x="600" y="270" text-anchor="middle" font-family="DejaVu Sans" font-size="150" font-weight="bold" fill="#ff6b3d">${sh.points.toLocaleString('en-US')}</text>
    <text x="600" y="330" text-anchor="middle" font-family="DejaVu Sans" font-size="34" fill="#9fb0c8">${esc(sh.nickname)} · ${sh.solved}/${sh.total} words · ${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}</text>
    ${sq}
    <text x="600" y="540" text-anchor="middle" font-family="DejaVu Sans" font-size="40" font-weight="bold" fill="#f4f1ea">Can you beat it? melcrabs.com</text>
  </svg>`;
}
function shareImage(sh) {
  if (ogCache.has(sh.id)) return ogCache.get(sh.id);
  const svg = shareSvg(sh);
  let out = { type: 'image/svg+xml', body: Buffer.from(svg) };
  // Fonts are bundled because servers like Vercel have none installed.
  const fonts = [path.join(__dirname, '..', 'assets', 'fonts', 'DejaVuSans.ttf'), path.join(__dirname, '..', 'assets', 'fonts', 'DejaVuSans-Bold.ttf')];
  if (Resvg) { try { out = { type: 'image/png', body: new Resvg(svg, { font: { fontFiles: fonts, loadSystemFonts: false, defaultFontFamily: 'DejaVu Sans' } }).render().asPng() }; } catch (e) { console.warn('og render', e.message); } }
  if (ogCache.size > 500) ogCache.clear();
  ogCache.set(sh.id, out);
  return out;
}

/* ---------- admin ---------- */
function checkAdmin(req) {
  if (!ADMIN_TOKEN) throw httpError(503, 'Admin is off: set the ADMIN_TOKEN environment variable');
  const t = req.get('x-admin-token') || '';
  const a = Buffer.from(t), b = Buffer.from(ADMIN_TOKEN);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw httpError(401, 'Admin token required');
}

// A few grouped queries (rather than one per day) so the dashboard stays quick over a network database.
async function metrics(days = 14) {
  const today = U.today(), from = U.addDays(today, -(days - 1));
  const byDate = async (sql, ...args) => new Map((await db.prepare(sql).all(...args)).map(r => [r.d, r]));
  const visits = await byDate("SELECT date d, COUNT(DISTINCT player_id) n FROM events WHERE type = 'visit' AND date >= ? GROUP BY date", from);
  const starts = await byDate(`SELECT date d, COUNT(*) n FROM events WHERE type = 'start' AND meta LIKE '%"daily"%' AND date >= ? GROUP BY date`, from);
  const fin = await byDate('SELECT date d, COUNT(*) n, ROUND(AVG(points)) p, ROUND(AVG(solved), 1) s FROM results WHERE date >= ? GROUP BY date', from);
  const shares = await byDate("SELECT date d, COUNT(DISTINCT player_id) n FROM events WHERE type = 'share' AND date >= ? GROUP BY date", from);
  const fresh = await byDate('SELECT created_date d, COUNT(*) n FROM players WHERE created_date >= ? GROUP BY created_date', from);
  const back = new Map((await db.prepare(`SELECT p.created_date c, e.date d, COUNT(DISTINCT e.player_id) n FROM players p
    JOIN events e ON e.player_id = p.id AND e.type IN ('visit', 'start') WHERE p.created_date >= ? GROUP BY p.created_date, e.date`).all(from)).map(r => [r.c + '|' + r.d, r.n]));
  const rows = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = U.addDays(today, -i);
    const n = (m) => m.get(d)?.n || 0;
    const cohort = n(fresh);
    const ret = k => { const dd = U.addDays(d, k); return dd > today || !cohort ? null : Math.round(100 * (back.get(d + '|' + dd) || 0) / cohort); };
    rows.push({ date: d, dau: n(visits), newPlayers: cohort, dailyStarts: n(starts), dailyFinishes: n(fin),
      finishRate: n(starts) ? Math.round(100 * n(fin) / n(starts)) : null, shareRate: n(fin) ? Math.round(100 * n(shares) / n(fin)) : null,
      d1: ret(1), d7: ret(7), avgPoints: fin.get(d)?.p ?? null, avgSolved: fin.get(d)?.s ?? null });
  }
  const totals = await db.prepare(`SELECT
      (SELECT COUNT(*) FROM players) players,
      (SELECT COUNT(*) FROM clues WHERE active = 1) words,
      (SELECT COUNT(*) FROM suggestions WHERE status = 'pending') pendingSuggestions,
      (SELECT COUNT(*) FROM players WHERE remind = 1) remindersOn,
      (SELECT COUNT(*) FROM leagues) leagues,
      (SELECT COUNT(*) FROM players WHERE streak >= 7 AND last_daily >= ?) activeStreaks7`).get(U.addDays(today, -1));
  return { totals, days: rows };
}

async function wordStats(sort = 'hard', limit = 50) {
  const order = sort === 'easy' ? 'rate DESC' : sort === 'slow' ? 'avg_ms DESC' : 'rate ASC';
  return await db.prepare(`SELECT category, word, difficulty, shown, solved, ROUND(solved * 1.0 / shown, 2) rate, total_solve_ms / MAX(solved,1) avg_ms
    FROM clues WHERE shown >= 5 ORDER BY ${order} LIMIT ?`).all(limit);
}

async function pendingSuggestions() {
  return await db.prepare(`SELECT s.id, s.word, s.category, s.created_at, p.nickname FROM suggestions s JOIN players p ON p.id = s.player_id
    WHERE s.status = 'pending' ORDER BY s.created_at LIMIT 200`).all();
}
async function moderate(id, action, { category, difficulty, note } = {}) {
  const s = await db.prepare('SELECT * FROM suggestions WHERE id = ?').get(id);
  if (!s || s.status !== 'pending') throw httpError(404, 'Suggestion not found');
  if (action === 'approve') {
    const cat = String(category || s.category).toUpperCase();
    await db.prepare("INSERT OR IGNORE INTO clues (category, word, difficulty, submitted_by, added_at, source) VALUES (?, ?, ?, ?, ?, 'community')").run(cat, s.word, +difficulty || 2, s.player_id, Date.now());
    await db.prepare("UPDATE suggestions SET status = 'approved', category = ? WHERE id = ?").run(cat, id);
    await award(s.player_id, 'contributor');
  } else {
    await db.prepare("UPDATE suggestions SET status = 'rejected', note = ? WHERE id = ?").run(note || null, id);
  }
  return { ok: true };
}
async function setWordActive(word, active) {
  return { changed: (await db.prepare('UPDATE clues SET active = ? WHERE word = ?').run(active ? 1 : 0, String(word).toUpperCase())).changes };
}

/* ---------- housekeeping ---------- */
async function cleanup() {
  const now = Date.now();
  await db.prepare("DELETE FROM sessions WHERE mode = 'practice' AND started_at < ?").run(now - 3 * 86400000);
  await db.prepare("DELETE FROM sessions WHERE mode != 'practice' AND started_at < ? AND id NOT IN (SELECT session_id FROM results)").run(now - 40 * 86400000);
  await db.prepare('DELETE FROM events WHERE ts < ?').run(now - 180 * 86400000);
}

module.exports = { senders, vapidPublicKey: vapid ? vapid.publicKey : null, ADMIN_TOKEN, setReminders, reminderTick, unsubscribe, shareImage, checkAdmin, metrics, wordStats, pendingSuggestions, moderate, setWordActive, cleanup, mailEnabled: () => !!mailer };
