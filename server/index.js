// MELCRABS server: node server/index.js
const path = require('path');
const express = require('express');
const config = require('./config');
const db = require('./db');
const U = require('./util');
const puzzle = require('./puzzle');
const game = require('./game');
const social = require('./social');
const extras = require('./extras');
const bank = require('./bank');

// The database is set up on the first request (serverless) or at startup (your own server).
// Words are loaded from data/*.csv automatically when the bank is empty; on your own server they're
// re-synced on every start, and on Vercel use the admin page's "Reload clues.csv" after changing the CSVs.
let seeded = null;
function ensureReady() {
  return seeded || (seeded = (async () => {
    await db.init();
    const n = (await db.prepare('SELECT COUNT(*) n FROM clues').get()).n;
    if (!n || !config.SERVERLESS) {
      const loaded = await puzzle.loadBank();
      const reserved = await bank.loadReserve();
      console.log(`Clue bank: ${loaded.total} active words (${loaded.added} new), ${reserved.added} new reserve words`);
    }
  })().catch(e => { seeded = null; throw e; }));
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));
app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); next(); });
// On your own server Express serves public/; on Vercel the CDN does (and ignores this line).
if (!config.SERVERLESS) app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'], setHeaders: (res, f) => { if (f.endsWith('sw.js')) res.set('Cache-Control', 'no-cache'); } }));
// The app shell, in case the CDN hands "/" to the function. Works even when the database is down,
// so the page can show what's wrong.
const fs = require('fs');
const sendPublic = file => (req, res) => res.type('html').send(fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8'));
app.get('/', sendPublic('index.html'));
app.get('/admin.html', sendPublic('admin.html'));
// Setup check: which settings are present (never their values) and whether the database answers.
app.get('/api/health', async (req, res) => {
  const checks = {
    database: db.kind === 'turso' ? `Turso (${db.envNames.url})` : db.kind === 'file' ? 'local file' : 'MISSING',
    databaseWorks: false,
    ADMIN_TOKEN: !!config.ADMIN_TOKEN || !config.SERVERLESS,
    CRON_SECRET: !!config.CRON_SECRET,
    VAPID_KEYS: !!extras.vapidPublicKey,
    PUBLIC_URL: config.PUBLIC_URL,
    node: process.version,
    onVercel: config.SERVERLESS
  };
  let problem = db.setupError();
  if (!problem) {
    try { await ensureReady(); await db.prepare('SELECT 1 x').get(); checks.databaseWorks = true; }
    catch (e) { problem = /401|unauthor/i.test(e.message) ? 'Turso rejected the auth token: reconnect Turso in Vercel Storage (or create a new token) and redeploy.' : 'Database error: ' + e.message; }
  }
  if (!problem && config.SERVERLESS && !config.ADMIN_TOKEN) problem = 'ADMIN_TOKEN is not set (the game works, but the admin page is off). Run npm run keys and add it.';
  res.status(checks.databaseWorks ? 200 : 503).json({ ok: checks.databaseWorks && !problem, problem, checks });
});
app.use(async (req, res, next) => {
  try { await ensureReady(); next(); }
  catch (e) {
    console.error('database not ready:', e.message);
    res.status(503).json({ error: e.setup ? e.message : 'The game can’t reach its database right now. Check /api/health for details.' });
  }
});

/* ---------- auth: anonymous accounts with a recovery code ---------- */
async function auth(req, res, next) {
  try {
    const t = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const p = t && await db.prepare('SELECT * FROM players WHERE token = ?').get(t);
    if (!p) return res.status(401).json({ error: 'Not signed in' });
    req.player = p; next();
  } catch (e) { next(e); }
}
const hits = new Map();
function limit(max, windowMs = 60000) {
  return (req, res, next) => {
    const k = req.path.split('/').slice(0, 4).join('/') + ':' + (req.player?.id || req.ip);
    const now = Date.now(); const h = hits.get(k) || { n: 0, t: now };
    if (now - h.t > windowMs) { h.n = 0; h.t = now; }
    h.n++; hits.set(k, h);
    if (h.n > max) return res.status(429).json({ error: 'Slow down a little' });
    next();
  };
}
setInterval(() => hits.clear(), 10 * 60000).unref();
const wrap = fn => async (req, res) => { try { res.json(await fn(req, res)); } catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : 'Server error' }); if (!e.status) console.error(e); } };

async function profile(p) {
  p = await db.prepare('SELECT * FROM players WHERE id = ?').get(p.id);
  const today = U.today();
  const gap = p.last_daily ? U.keyToDays(today) - U.keyToDays(p.last_daily) : null;
  const alive = gap !== null && gap - 1 <= p.freezes;            // played yesterday, or freezes cover the gap
  const todaySession = await db.prepare("SELECT id, finished_at FROM sessions WHERE player_id = ? AND puzzle_date = ? AND mode = 'daily'").get(p.id, today);
  return {
    id: p.id, nickname: p.nickname, recoveryCode: p.token, tz: p.tz,
    streak: gap === 0 || alive ? p.streak : 0, bestStreak: p.best_streak, freezes: p.freezes, freezesUsed: p.freezes_used,
    streakAtRisk: !!(alive && gap >= 1 && p.streak > 0), willUseFreeze: gap > 1 && alive,
    played: p.played, totalPoints: p.total_points, goldenCount: p.golden_count, bossCount: p.boss_count, challengeWins: p.challenge_wins,
    reminders: { enabled: !!p.remind, push: !!p.push_sub, email: p.email || '', hour: p.remind_hour ?? config.DEFAULT_REMIND_HOUR, auto: p.remind_auto !== 0, riskAlerts: p.risk_alerts !== 0, emailAvailable: extras.mailEnabled() },
    today: todaySession ? { sessionId: todaySession.id, done: !!todaySession.finished_at } : null,
    badges: await game.badgesOf(p.id)
  };
}

app.post('/api/auth/anon', limit(20), wrap(async req => {
  const id = U.id(8), token = U.id(18);
  const nick = 'Crab' + (1000 + Math.floor(Math.random() * 9000));
  await db.prepare('INSERT INTO players (id, token, nickname, created_at, created_date, tz, unsub_token) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, token, nick, Date.now(), U.today(), U.safeTz(req.body?.tz || config.PUZZLE_TZ), U.id(9));
  return { token, player: await profile({ id }) };
}));
app.post('/api/auth/restore', limit(10), wrap(async req => {
  const p = await db.prepare('SELECT * FROM players WHERE token = ?').get(String(req.body?.code || '').trim());
  if (!p) throw game.httpError(404, 'No player with that recovery code');
  return { token: p.token, player: await profile(p) };
}));

app.get('/api/me', auth, wrap(req => profile(req.player)));
app.patch('/api/me', auth, wrap(async req => {
  const { nickname, tz } = req.body || {};
  if (nickname !== undefined) {
    const n = String(nickname).trim();
    if (!/^[A-Za-z0-9_]{3,16}$/.test(n)) throw game.httpError(400, 'Nicknames are 3–16 letters, numbers or _');
    if (!social.clean(n)) throw game.httpError(400, 'Pick a different nickname');
    if (await db.prepare('SELECT 1 FROM players WHERE lower(nickname) = lower(?) AND id != ?').get(n, req.player.id)) throw game.httpError(400, 'That nickname is taken');
    await db.prepare('UPDATE players SET nickname = ? WHERE id = ?').run(n, req.player.id);
  }
  if (tz) await db.prepare('UPDATE players SET tz = ? WHERE id = ?').run(U.safeTz(tz), req.player.id);
  return profile(req.player);
}));
app.get('/api/me/history', auth, wrap(req => social.history(req.player.id)));
app.get('/api/me/recap', auth, wrap(req => social.recap(req.player.id, req.query.period === 'month' ? 'month' : 'week')));
app.post('/api/event', auth, limit(60), wrap(async req => {
  const type = String(req.body?.type || '');
  if (!['visit', 'install', 'share_click', 'recap_share'].includes(type)) throw game.httpError(400, 'Unknown event');
  if (type === 'visit' && await db.prepare("SELECT 1 FROM events WHERE player_id = ? AND type = 'visit' AND date = ?").get(req.player.id, U.today())) return { ok: true };
  await game.logEvent(req.player.id, type, req.body?.meta || null);
  return { ok: true };
}));

/* ---------- today ---------- */
app.get('/api/today', wrap(async () => {
  const d = U.today(); const p = await puzzle.getDaily(d);
  return { date: d, no: U.gameNumber(d), theme: p.theme, total: p.clue_ids.length, timeLimit: config.TIME_LIMIT_MS, hintCost: config.HINT_COST_MS, maxLen: config.MAX_LEN, minLen: config.MIN_LEN,
    nextPuzzleIn: U.secondsToNextPuzzle(), players: (await db.prepare('SELECT COUNT(*) n FROM results WHERE date = ?').get(d)).n,
    themes: Object.fromEntries(Object.entries(config.THEMES).map(([k, v]) => [k, v.name])), weekday: U.weekday(d) };
}));
app.get('/api/categories', wrap(() => puzzle.categories()));

/* ---------- game ---------- */
app.post('/api/game/start', auth, limit(30), wrap(req => game.start(req.player, req.body || {})));
app.get('/api/game/:id', auth, wrap(req => game.state(req.params.id, req.player)));
app.post('/api/game/:id/guess', auth, limit(240), wrap(req => game.guess(req.params.id, req.player, req.body?.guess)));
app.post('/api/game/:id/pass', auth, limit(120), wrap(req => game.pass(req.params.id, req.player)));
app.post('/api/game/:id/hint', auth, limit(60), wrap(req => game.hint(req.params.id, req.player)));
app.post('/api/game/:id/finish', auth, wrap(req => game.finish(req.params.id, req.player)));
app.get('/api/archive', auth, wrap(req => social.archive(req.player.id)));

/* ---------- social ---------- */
app.get('/api/leaderboard', auth, wrap(req => social.leaderboard(req.player.id, { date: /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : U.today(), league: req.query.league ? +req.query.league : null, period: req.query.period === 'week' ? 'week' : 'day' })));
app.get('/api/leagues', auth, wrap(req => social.myLeagues(req.player.id)));
app.post('/api/leagues', auth, limit(10), wrap(req => social.createLeague(req.player.id, req.body?.name)));
app.post('/api/leagues/join', auth, limit(20), wrap(req => social.joinLeague(req.player.id, req.body?.code)));
app.post('/api/leagues/:id/leave', auth, wrap(req => social.leaveLeague(req.player.id, +req.params.id)));
app.post('/api/challenge', auth, limit(20), wrap(req => social.createChallenge(req.player.id, req.body?.sessionId)));
app.get('/api/challenge/:code', auth, wrap(req => social.getChallenge(req.player.id, req.params.code)));
app.post('/api/share', auth, limit(20), wrap(req => social.createShare(req.player.id, req.body?.sessionId)));
app.post('/api/suggest', auth, limit(20), wrap(req => social.suggest(req.player.id, req.body?.word, req.body?.category)));
app.get('/api/suggest', auth, wrap(req => social.mySuggestions(req.player.id)));

/* ---------- reminders ---------- */
app.get('/api/push/key', wrap(() => ({ key: extras.vapidPublicKey })));
app.post('/api/reminders', auth, limit(20), wrap(async req => { await extras.setReminders(req.player, req.body || {}); return profile(req.player); }));
app.get('/api/unsubscribe', async (req, res) => {
  const ok = await extras.unsubscribe(req.query.u);
  res.send(`<!doctype html><meta name="viewport" content="width=device-width"><body style="font-family:system-ui;background:#0f1b2d;color:#f4f1ea;text-align:center;padding:60px">
    <h2>${ok ? 'You’re unsubscribed' : 'Link not recognised'}</h2><p>${ok ? 'No more MELCRABS reminder emails.' : ''}</p><a style="color:#ff6b3d" href="/">Back to the game</a>`);
});

/* ---------- share + challenge landing pages (rich link previews) ---------- */
const escHtml = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function landing(res, { title, desc, image, redirect }) {
  res.send(`<!doctype html><html><head><meta charset="utf-8"><title>${escHtml(title)}</title>
  <meta property="og:title" content="${escHtml(title)}"><meta property="og:description" content="${escHtml(desc)}">
  <meta property="og:image" content="${escHtml(image)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image"><meta name="viewport" content="width=device-width">
  <meta http-equiv="refresh" content="0;url=${escHtml(redirect)}"></head>
  <body style="background:#0f1b2d;color:#fff;font-family:system-ui"><a style="color:#ff6b3d" href="${escHtml(redirect)}">Play MELCRABS</a></body></html>`);
}
app.get('/s/:id', async (req, res) => {
  const sh = await social.getShare(req.params.id);
  if (!sh) return res.redirect('/');
  landing(res, { title: `${sh.nickname} scored ${sh.points} on MELCRABS${sh.no ? ' #' + sh.no : ''} 🦀`, desc: `${sh.solved}/${sh.total} words unscrambled. Can you beat it?`,
    image: `${config.PUBLIC_URL}/og/${sh.id}.png`, redirect: '/?ref=share' });
});
app.get('/og/:id.png', async (req, res) => {
  const sh = await social.getShare(req.params.id);
  if (!sh) return res.status(404).end();
  const img = extras.shareImage(sh);
  res.set('Content-Type', img.type).set('Cache-Control', 'public, max-age=86400').send(img.body);
});
app.get('/c/:code', async (req, res) => {
  const c = await db.prepare('SELECT c.*, p.nickname FROM challenges c JOIN players p ON p.id = c.player_id WHERE code = ?').get(String(req.params.code).toUpperCase());
  if (!c) return res.redirect('/');
  const share = await db.prepare('SELECT id FROM shares WHERE player_id = ? AND date = ? ORDER BY created_at DESC LIMIT 1').get(c.player_id, c.date);
  landing(res, { title: `⚔️ ${c.nickname} challenges you on MELCRABS #${U.gameNumber(c.date)}`, desc: `Beat ${c.points} points (${c.solved}/${c.total} words) in 3 minutes.`,
    image: share ? `${config.PUBLIC_URL}/og/${share.id}.png` : `${config.PUBLIC_URL}/icon-512.png`, redirect: `/?challenge=${c.code}` });
});

/* ---------- admin ---------- */
const admin = fn => wrap(req => { extras.checkAdmin(req); return fn(req); });
app.get('/api/admin/metrics', admin(req => extras.metrics(Math.min(60, +req.query.days || 14))));
app.get('/api/admin/words', admin(req => extras.wordStats(req.query.sort)));
app.get('/api/admin/suggestions', admin(() => extras.pendingSuggestions()));
app.post('/api/admin/suggestions/:id', admin(req => extras.moderate(+req.params.id, req.body?.action, req.body || {})));
// CSV upload: body is the raw CSV text. ?mode=reserve|active  ?dryRun=1 to only check the file.
app.post('/api/admin/words/upload', express.text({ type: () => true, limit: '5mb' }), admin(req =>
  bank.importWords(req.body, { mode: req.query.mode === 'active' ? 'active' : 'reserve', dryRun: req.query.dryRun === '1' })));
app.post('/api/admin/words/:word', admin(req => extras.setWordActive(req.params.word, !!req.body?.active)));
app.post('/api/admin/retier', admin(async () => ({ changed: await puzzle.retier() })));
app.post('/api/admin/reload-bank', admin(async () => ({ ...(await puzzle.loadBank()), reserveAdded: (await bank.loadReserve()).added })));
app.get('/api/admin/bank', admin(() => bank.stats()));
app.post('/api/admin/bank/topup', admin(() => bank.topUp(U.addDays(U.today(), 1), { force: true })));
app.get('/api/admin/words.csv', async (req, res) => {
  try { extras.checkAdmin(req); } catch (e) { return res.status(e.status || 401).json({ error: e.message }); }
  const which = ['active', 'reserve', 'retired'].includes(req.query.which) ? req.query.which : 'all';
  res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="melcrabs-words-${which}-${U.today()}.csv"`).send(await bank.exportCsv(which));
});

/* ---------- scheduled jobs ---------- */
// Vercel calls these from the schedules in vercel.json and sends `Authorization: Bearer <CRON_SECRET>`.
// You can also call them from any cron service with that header.
function cronAuth(req, res, next) {
  const secret = config.CRON_SECRET;
  if (!secret) return res.status(503).json({ error: 'Set the CRON_SECRET environment variable' });
  if (req.get('authorization') !== `Bearer ${secret}`) return res.status(401).json({ error: 'Unauthorized' });
  next();
}
const cronRoute = (p, fn) => { app.get(p, cronAuth, wrap(fn)); app.post(p, cronAuth, wrap(fn)); };
// Hourly: daily reminders at each player's hour, plus "streak at risk" nudges late in the day.
cronRoute('/api/cron/reminders', async () => { await extras.reminderTick(); return { ok: true, at: new Date().toISOString() }; });
// Nightly (just before midnight Eastern): top up tomorrow's words from the reserve, re-learn difficulty, tidy old data.
cronRoute('/api/cron/nightly', async () => {
  const topup = await bank.topUp(U.addDays(U.today(), 1));
  const retiered = await puzzle.retier();
  await extras.cleanup();
  return { ok: true, topup: { date: topup.date, released: topup.released.length, reason: topup.reason || null }, retiered };
});

/* ---------- pages and fallbacks ---------- */
app.get('/admin', (req, res) => res.redirect('/admin.html'));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.get('/{*splat}', (req, res) => res.redirect('/')); // the app uses #/routes, so everything else goes home
app.use((err, req, res, next) => { console.error(err); if (res.headersSent) return next(err); res.status(500).json({ error: 'Server error' }); });

/* ---------- running on your own computer or server ---------- */
// On Vercel the scheduled jobs above replace these timers.
function startLocal() {
  ensureReady().then(() => puzzle.getDaily(U.today())).catch(e => console.error(e));
  setInterval(() => extras.reminderTick().catch(e => console.error('reminders', e)), 60000).unref();
  setInterval(() => bank.nightlyTick().catch(e => console.error('bank top-up', e)), 60000).unref();
  setInterval(() => extras.cleanup().catch(e => console.error(e)), 6 * 3600000).unref();
  return app.listen(config.PORT, () => {
    console.log(`MELCRABS running on ${config.PUBLIC_URL} (port ${config.PORT}), database: ${db.kind}`);
    console.log(`Admin dashboard: ${config.PUBLIC_URL}/admin  token: ${extras.ADMIN_TOKEN}`);
  });
}

module.exports = app;
module.exports.startLocal = startLocal;
module.exports.ensureReady = ensureReady;
