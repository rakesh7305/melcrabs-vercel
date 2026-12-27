// Leaderboards, leagues, challenges, shares, recaps, history, suggestions.
const db = require('./db');
const config = require('./config');
const U = require('./util');
const { award, httpError, logEvent } = require('./game');

const BANNED = ['fuck', 'shit', 'cunt', 'nigg', 'fag', 'bitch', 'whore', 'slut', 'nazi', 'rape', 'dick', 'cock', 'pussy', 'porn', 'sex', 'kill'];
function clean(text) { const t = String(text || '').toLowerCase().replace(/[^a-z]/g, ''); return !BANNED.some(b => t.includes(b)); }

/* ---------- leaderboards ---------- */
async function rankFor(playerId, date) {
  const me = await db.prepare('SELECT points, time_ms FROM results WHERE player_id = ? AND date = ?').get(playerId, date);
  const players = (await db.prepare('SELECT COUNT(*) n FROM results WHERE date = ?').get(date)).n;
  if (!me) return { rank: null, players, percentile: null };
  const better = (await db.prepare('SELECT COUNT(*) n FROM results WHERE date = ? AND (points > ? OR (points = ? AND time_ms < ?))').get(date, me.points, me.points, me.time_ms)).n;
  const worse = (await db.prepare('SELECT COUNT(*) n FROM results WHERE date = ? AND (points < ? OR (points = ? AND time_ms > ?))').get(date, me.points, me.points, me.time_ms)).n;
  return { rank: better + 1, players, percentile: players > 1 ? Math.round(100 * worse / (players - 1)) : 100 };
}

async function leaderboard(playerId, { date = U.today(), league, period = 'day' } = {}) {
  let where = 'r.date = ?', args = [date];
  if (period === 'week') { where = 'r.date > ? AND r.date <= ?'; args = [U.addDays(date, -7), date]; }
  let join = '';
  if (league) {
    if (!await db.prepare('SELECT 1 FROM league_members WHERE league_id = ? AND player_id = ?').get(league, playerId)) throw httpError(403, 'Not in this league');
    join = 'JOIN league_members lm ON lm.player_id = r.player_id AND lm.league_id = ' + Number(league);
  }
  const rows = await db.prepare(`SELECT p.id, p.nickname, p.streak, SUM(r.points) points, SUM(r.solved) solved, SUM(r.total) total, SUM(r.time_ms) time_ms, COUNT(*) games
    FROM results r JOIN players p ON p.id = r.player_id ${join} WHERE ${where}
    GROUP BY r.player_id ORDER BY points DESC, time_ms ASC LIMIT 100`).all(...args);
  const list = rows.map((r, i) => ({ rank: i + 1, nickname: r.nickname, points: r.points, solved: r.solved, total: r.total, timeMs: r.time_ms, games: r.games, streak: r.streak, me: r.id === playerId }));
  const out = { date, period, list: list.slice(0, 50) };
  if (period === 'day' && !league) Object.assign(out, await rankFor(playerId, date));
  else { const mine = list.find(x => x.me); out.rank = mine ? mine.rank : null; out.players = list.length; }
  return out;
}

/* ---------- leagues ---------- */
function myLeagues(playerId) {
  return db.prepare(`SELECT l.id, l.name, l.code, l.owner_id = ? owner, (SELECT COUNT(*) FROM league_members m WHERE m.league_id = l.id) members
    FROM leagues l JOIN league_members lm ON lm.league_id = l.id WHERE lm.player_id = ? ORDER BY l.name`).all(playerId, playerId);
}
async function createLeague(playerId, name) {
  name = String(name || '').trim().slice(0, 30);
  if (name.length < 3 || !clean(name)) throw httpError(400, 'Pick a league name of 3–30 characters');
  if ((await db.prepare('SELECT COUNT(*) n FROM leagues WHERE owner_id = ?').get(playerId)).n >= 10) throw httpError(400, 'You can own up to 10 leagues');
  let code; do { code = U.code(6); } while (await db.prepare('SELECT 1 FROM leagues WHERE code = ?').get(code));
  const id = (await db.prepare('INSERT INTO leagues (code, name, owner_id, created_at) VALUES (?, ?, ?, ?)').run(code, name, playerId, Date.now())).lastInsertRowid;
  const idNum = Number(id);
  await db.prepare('INSERT INTO league_members (league_id, player_id, joined_at) VALUES (?, ?, ?)').run(idNum, playerId, Date.now());
  const fresh = await award(playerId, 'social');
  return { id: idNum, code, name, newBadge: fresh ? 'social' : null };
}
async function joinLeague(playerId, code) {
  const l = await db.prepare('SELECT * FROM leagues WHERE code = ?').get(String(code || '').toUpperCase().trim());
  if (!l) throw httpError(404, 'No league with that code');
  if ((await db.prepare('SELECT COUNT(*) n FROM league_members WHERE league_id = ?').get(l.id)).n >= 500) throw httpError(400, 'That league is full');
  await db.prepare('INSERT OR IGNORE INTO league_members (league_id, player_id, joined_at) VALUES (?, ?, ?)').run(l.id, playerId, Date.now());
  const fresh = await award(playerId, 'social');
  return { id: l.id, code: l.code, name: l.name, newBadge: fresh ? 'social' : null };
}
async function leaveLeague(playerId, id) {
  await db.prepare('DELETE FROM league_members WHERE league_id = ? AND player_id = ?').run(id, playerId);
  if (!(await db.prepare('SELECT COUNT(*) n FROM league_members WHERE league_id = ?').get(id)).n) await db.prepare('DELETE FROM leagues WHERE id = ?').run(id);
  return { ok: true };
}

/* ---------- challenges ---------- */
async function createChallenge(playerId, sessionId) {
  const s = await db.prepare('SELECT * FROM sessions WHERE id = ? AND player_id = ?').get(sessionId, playerId);
  if (!s || !s.finished_at || !s.puzzle_date) throw httpError(400, 'Finish a daily or archive puzzle first');
  const sum = JSON.parse(s.summary);
  const existing = await db.prepare('SELECT code FROM challenges WHERE player_id = ? AND date = ?').get(playerId, s.puzzle_date);
  const code = existing ? existing.code : U.code(7);
  if (!existing) await db.prepare('INSERT INTO challenges (code, player_id, date, points, solved, total, time_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(code, playerId, s.puzzle_date, sum.points, sum.solved, sum.total, sum.timeMs, Date.now());
  await logEvent(playerId, 'challenge_create');
  return { code, url: `${config.PUBLIC_URL}/c/${code}` };
}
async function getChallenge(playerId, code) {
  const c = await db.prepare('SELECT c.*, p.nickname FROM challenges c JOIN players p ON p.id = c.player_id WHERE code = ?').get(String(code).toUpperCase());
  if (!c) throw httpError(404, 'Challenge not found');
  const mine = c.date === U.today() ? await db.prepare('SELECT points, solved, total, time_ms FROM results WHERE player_id = ? AND date = ?').get(playerId, c.date) : null;
  const attempt = await db.prepare('SELECT * FROM challenge_attempts WHERE code = ? AND player_id = ?').get(c.code, playerId);
  return { code: c.code, nickname: c.nickname, date: c.date, no: U.gameNumber(c.date), points: c.points, solved: c.solved, total: c.total, timeMs: c.time_ms,
    isToday: c.date === U.today(), own: c.player_id === playerId, alreadyPlayed: !!mine, mine, attempt: attempt ? { points: attempt.points, won: !!attempt.won } : null,
    attempts: (await db.prepare('SELECT COUNT(*) n FROM challenge_attempts WHERE code = ?').get(c.code)).n };
}

/* ---------- shares ---------- */
async function createShare(playerId, sessionId) {
  const s = await db.prepare('SELECT * FROM sessions WHERE id = ? AND player_id = ?').get(sessionId, playerId);
  if (!s || !s.finished_at) throw httpError(400, 'Finish the game first');
  const sum = JSON.parse(s.summary);
  const grid = sum.clues.map(c => (c.result === 'solved' ? (c.golden ? 'G' : 'S') : c.result === 'unseen' ? 'U' : 'M')).join('') + (sum.boss ? (sum.boss.result === 'solved' ? 'B' : 'b') : '');
  const nick = (await db.prepare('SELECT nickname FROM players WHERE id = ?').get(playerId)).nickname;
  const sid = U.id(6);
  await db.prepare('INSERT INTO shares (id, player_id, date, no, mode, points, solved, total, time_ms, grid, nickname, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(sid, playerId, s.puzzle_date, s.puzzle_date ? U.gameNumber(s.puzzle_date) : null, s.mode, sum.points, sum.solved, sum.total, sum.timeMs, grid, nick, Date.now());
  await logEvent(playerId, 'share', { mode: s.mode });
  const fresh = await award(playerId, 'sharer');
  return { id: sid, url: `${config.PUBLIC_URL}/s/${sid}`, newBadge: fresh ? 'sharer' : null };
}
async function getShare(id) { return db.prepare('SELECT * FROM shares WHERE id = ?').get(id); }

/* ---------- history, archive, recap ---------- */
async function history(playerId, days = config.HISTORY_DAYS) {
  const from = U.addDays(U.today(), -(days - 1));
  return (await db.prepare(`SELECT r.date, r.points, r.solved, r.total, r.time_ms, r.perfect, r.boss, s.summary FROM results r JOIN sessions s ON s.id = r.session_id
    WHERE r.player_id = ? AND r.date >= ? ORDER BY r.date DESC`).all(playerId, from))
    .map(r => ({ date: r.date, no: U.gameNumber(r.date), points: r.points, solved: r.solved, total: r.total, timeMs: r.time_ms, perfect: !!r.perfect, boss: !!r.boss, summary: JSON.parse(r.summary) }));
}
async function archive(playerId) {
  const out = [];
  const played = new Map((await db.prepare("SELECT puzzle_date d, MAX(points) p FROM sessions WHERE player_id = ? AND puzzle_date IS NOT NULL AND finished_at IS NOT NULL GROUP BY puzzle_date").all(playerId)).map(r => [r.d, r.p]));
  for (let d = U.addDays(U.today(), -1); d >= config.LAUNCH_DATE && out.length < 60; d = U.addDays(d, -1)) {
    const theme = config.THEMES[U.weekday(d)].name;
    out.push({ date: d, no: U.gameNumber(d), theme, played: played.has(d), best: played.get(d) ?? null });
  }
  return out;
}
async function recap(playerId, period = 'week') {
  const days = period === 'month' ? 30 : 7;
  const from = U.addDays(U.today(), -(days - 1));
  const res = await db.prepare('SELECT * FROM results WHERE player_id = ? AND date >= ? ORDER BY date').all(playerId, from);
  const solves = await db.prepare('SELECT s.*, c.word FROM solves s JOIN clues c ON c.id = s.clue_id WHERE s.player_id = ? AND s.date >= ?').all(playerId, from);
  const catCount = {};
  solves.forEach(s => (catCount[s.category] = (catCount[s.category] || 0) + 1));
  const favCat = Object.entries(catCount).sort((a, b) => b[1] - a[1])[0];
  const fastest = solves.slice().sort((a, b) => a.ms - b.ms)[0];
  const best = res.slice().sort((a, b) => b.points - a.points)[0];
  const p = await db.prepare('SELECT nickname, streak, best_streak FROM players WHERE id = ?').get(playerId);
  return {
    period, from, to: U.today(), nickname: p.nickname, streak: p.streak, bestStreak: p.best_streak,
    dailies: res.length, points: res.reduce((a, r) => a + r.points, 0), wordsSolved: solves.length,
    dailyWords: res.reduce((a, r) => a + r.solved, 0), dailyTotal: res.reduce((a, r) => a + r.total, 0),
    perfects: res.filter(r => r.perfect).length, bosses: res.filter(r => r.boss).length,
    bestDay: best ? { date: best.date, no: U.gameNumber(best.date), points: best.points } : null,
    favoriteCategory: favCat ? { category: favCat[0], count: favCat[1] } : null,
    fastest: fastest ? { word: fastest.word, ms: fastest.ms } : null,
    avgSolveMs: solves.length ? Math.round(solves.reduce((a, s) => a + s.ms, 0) / solves.length) : null,
    byDay: res.map(r => ({ date: r.date, points: r.points, solved: r.solved }))
  };
}

/* ---------- suggestions ---------- */
async function suggest(playerId, word, category) {
  word = String(word || '').toUpperCase().trim(); category = String(category || '').toUpperCase().trim();
  if (!new RegExp(`^[A-Z]{${config.MIN_LEN},${config.MAX_LEN}}$`).test(word)) throw httpError(400, `Words must be ${config.MIN_LEN}–${config.MAX_LEN} letters, A–Z only`);
  if (!category || !/^[A-Z ]{3,20}$/.test(category)) throw httpError(400, 'Pick a category');
  if (!clean(word)) throw httpError(400, "That word can't be used");
  if (await db.prepare('SELECT 1 FROM clues WHERE word = ?').get(word)) throw httpError(400, 'That word is already in the bank. Nice taste!');
  if (await db.prepare("SELECT 1 FROM suggestions WHERE word = ? AND status = 'pending'").get(word)) throw httpError(400, 'Someone already suggested that one');
  const today = (await db.prepare("SELECT COUNT(*) n FROM suggestions WHERE player_id = ? AND created_at > ?").get(playerId, Date.now() - 86400000)).n;
  if (today >= config.SUGGESTIONS_PER_DAY) throw httpError(429, 'That’s plenty for today. Thanks!');
  await db.prepare('INSERT INTO suggestions (player_id, word, category, created_at) VALUES (?, ?, ?, ?)').run(playerId, word, category, Date.now());
  await logEvent(playerId, 'suggest');
  return { ok: true };
}
function mySuggestions(playerId) {
  return db.prepare('SELECT word, category, status, note, created_at FROM suggestions WHERE player_id = ? ORDER BY created_at DESC LIMIT 50').all(playerId);
}

module.exports = { clean, rankFor, leaderboard, myLeagues, createLeague, joinLeague, leaveLeague, createChallenge, getChallenge, createShare, getShare, history, archive, recap, suggest, mySuggestions };
