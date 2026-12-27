// Game sessions: the server holds the answers, checks guesses, keeps the clock and scores.
const db = require('./db');
const config = require('./config');
const U = require('./util');
const puzzle = require('./puzzle');

/* ---------- badges ---------- */
const BADGES = {
  first:       { icon: '🦀', name: 'First Pinch',     desc: 'Finish your first daily puzzle' },
  perfect:     { icon: '🧹', name: 'Clean Sweep',     desc: 'Solve all 12 words in a daily' },
  flawless:    { icon: '💎', name: 'Flawless',        desc: 'Clean sweep with no hints and no passes' },
  boss:        { icon: '👑', name: 'Boss Slayer',     desc: 'Beat a boss word' },
  golden10:    { icon: '🌟', name: 'Gold Digger',     desc: 'Solve 10 golden crabs' },
  combo5:      { icon: '🔥', name: 'On a Roll',       desc: 'Hit a 5-word combo' },
  combo10:     { icon: '⚡', name: 'Unstoppable',     desc: 'Hit a 10-word combo' },
  speedy:      { icon: '⏱️', name: 'Quick Claws',     desc: 'Solve a word in under 2 seconds' },
  streak7:     { icon: '📅', name: 'Week Warrior',    desc: 'Reach a 7-day streak' },
  streak30:    { icon: '🗓️', name: 'Monthly Regular', desc: 'Reach a 30-day streak' },
  streak100:   { icon: '💯', name: 'Centurion',       desc: 'Reach a 100-day streak' },
  explorer:    { icon: '🧭', name: 'Explorer',        desc: 'Solve words in 25 categories' },
  scholar:     { icon: '📚', name: 'Encyclopedia',    desc: 'Solve words in 50 categories' },
  contributor: { icon: '✍️', name: 'Word Smith',      desc: 'Get a suggested word into the bank' },
  challenger:  { icon: '⚔️', name: 'Duelist',         desc: 'Win a head-to-head challenge' },
  social:      { icon: '🫂', name: 'Pod Member',      desc: 'Join or create a league' },
  sharer:      { icon: '📣', name: 'Town Crier',      desc: 'Share a result' },
  trainer:     { icon: '🏋️', name: 'Training Arc',    desc: 'Finish 10 practice or archive games' }
};
async function award(playerId, key) {
  if (!BADGES[key]) return false;
  return (await db.prepare('INSERT OR IGNORE INTO badges (player_id, badge, earned_at) VALUES (?, ?, ?)').run(playerId, key, Date.now())).changes > 0;
}
async function badgesOf(playerId) {
  const have = new Map((await db.prepare('SELECT badge, earned_at FROM badges WHERE player_id = ?').all(playerId)).map(r => [r.badge, r.earned_at]));
  return Object.entries(BADGES).map(([key, b]) => ({ key, ...b, earned: have.has(key), earnedAt: have.get(key) || null }));
}

/* ---------- helpers ---------- */
// Writes are collected and sent together (one round trip to the database).
const load = id => db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
function parse(s) {
  return { ...s, clue_ids: JSON.parse(s.clue_ids), queue: JSON.parse(s.queue), results: JSON.parse(s.results),
    hints_shown: JSON.parse(s.hints_shown), seen: JSON.parse(s.seen), solve_log: JSON.parse(s.solve_log),
    summary: s.summary ? JSON.parse(s.summary) : null };
}
function saveStmt(s) {
  return { sql: `UPDATE sessions SET queue=?, results=?, hints_shown=?, seen=?, points=?, combo=?, max_combo=?, hints=?, passes=?, wrong=?,
    current_shown_at=?, deadline=?, finished_at=?, boss_state=?, perfect_bonus=?, solve_log=?, summary=? WHERE id=?`, args: [
    JSON.stringify(s.queue), JSON.stringify(s.results), JSON.stringify(s.hints_shown), JSON.stringify(s.seen), s.points, s.combo, s.max_combo,
    s.hints, s.passes, s.wrong, s.current_shown_at, s.deadline, s.finished_at, s.boss_state, s.perfect_bonus, JSON.stringify(s.solve_log),
    s.summary ? JSON.stringify(s.summary) : null, s.id] };
}
const save = (s, extra = []) => db.batch([...extra, saveStmt(s)]);
function scrambleSeed(s, word) { return (s.mode === 'practice' ? s.id : s.puzzle_date) + ':' + word; }
function currentKey(s) { return s.boss_state === 'active' ? 'boss' : s.queue[0]; }
function currentClue(s) { return puzzle.clueById(s.boss_state === 'active' ? s.boss_id : s.clue_ids[s.queue[0]]); }
// Marks the current clue as seen; returns the stats update to send with the next save.
function markSeen(s) {
  const k = currentKey(s);
  if (k === undefined || s.seen.includes(k)) return [];
  s.seen.push(k);
  return [{ sql: 'UPDATE clues SET shown = shown + 1 WHERE id = ?', args: [k === 'boss' ? s.boss_id : s.clue_ids[k]] }];
}
const eventStmt = (playerId, type, meta) => ({ sql: 'INSERT INTO events (player_id, type, date, ts, meta) VALUES (?, ?, ?, ?, ?)', args: [playerId, type, U.today(), Date.now(), meta ? JSON.stringify(meta) : null] });
const logEvent = (playerId, type, meta) => db.batch([eventStmt(playerId, type, meta)]);

/* ---------- start ---------- */
async function start(player, { mode = 'daily', date, challenge } = {}) {
  const now = Date.now();
  let p, puzzleDate = null;
  let ch = null;
  if (challenge) {
    ch = await db.prepare('SELECT * FROM challenges WHERE code = ?').get(String(challenge).toUpperCase());
    if (ch && ch.player_id === player.id) ch = null;
    if (ch) { if (ch.date === U.today()) mode = 'daily'; else { mode = 'archive'; date = ch.date; } }
  }

  if (mode === 'daily') {
    puzzleDate = U.today();
    const existing = await db.prepare("SELECT * FROM sessions WHERE player_id = ? AND puzzle_date = ? AND mode = 'daily'").get(player.id, puzzleDate);
    if (existing) return stateOf(parse(existing), player);
    p = await puzzle.getDaily(puzzleDate);
  } else if (mode === 'archive') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || date >= U.today() || date < config.LAUNCH_DATE) throw httpError(400, 'Pick a past puzzle date');
    puzzleDate = date; p = await puzzle.getDaily(date);
  } else if (mode === 'practice') {
    p = await puzzle.practiceSet();
  } else throw httpError(400, 'Unknown mode');

  const n = p.clue_ids.length;
  const id = U.id();
  try {
    await db.prepare(`INSERT INTO sessions (id, player_id, mode, puzzle_date, clue_ids, golden_index, boss_id, queue, results, started_at, deadline, current_shown_at, challenge_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, player.id, mode, puzzleDate, JSON.stringify(p.clue_ids), p.golden_index, p.boss_id,
      JSON.stringify([...Array(n).keys()]), JSON.stringify(Array(n).fill(null)), now, now + config.TIME_LIMIT_MS, now, ch ? ch.code : null);
  } catch (e) {
    // Two taps on Start at once: the one-daily-per-player rule keeps the first game.
    if (mode === 'daily') { const ex = await db.prepare("SELECT * FROM sessions WHERE player_id = ? AND puzzle_date = ? AND mode = 'daily'").get(player.id, puzzleDate); if (ex) return stateOf(parse(ex), player); }
    throw e;
  }
  const ps = parse(await load(id));
  await save(ps, [...markSeen(ps), eventStmt(player.id, 'start', { mode })]);
  return stateOf(ps, player);
}

/* ---------- actions ---------- */
async function getPlaying(id, player) {
  const raw = await load(id);
  if (!raw || raw.player_id !== player.id) throw httpError(404, 'Game not found');
  const s = parse(raw);
  if (!s.finished_at && Date.now() > s.deadline + config.GRACE_MS) { await finalize(s); return { s, expired: true }; }
  if (s.finished_at) return { s, expired: true };
  return { s, expired: false };
}

async function guess(id, player, raw) {
  const { s, expired } = await getPlaying(id, player);
  if (expired) return { expired: true, state: await stateOf(s, player) };
  const g = String(raw || '').toUpperCase().replace(/[^A-Z]/g, '');
  const clue = await currentClue(s);
  if (g.length !== clue.word.length) throw httpError(400, 'Wrong length');

  if (g !== clue.word) {
    s.wrong++;
    await db.prepare('UPDATE sessions SET wrong = wrong + 1 WHERE id = ?').run(s.id);
    const realWord = (clue.alternates || '').split(' ').includes(g);
    return { correct: false, realWord, state: await stateOf(s, player, clue) };
  }

  const now = Date.now();
  const key = currentKey(s);
  const isBoss = key === 'boss';
  const isGolden = !isBoss && key === s.golden_index;
  const ms = now - s.current_shown_at;
  const hintsHere = s.hints_shown[key] || 0;
  s.combo++; s.max_combo = Math.max(s.max_combo, s.combo);
  const mult = Math.min(config.COMBO_MAX, 1 + config.COMBO_STEP * (s.combo - 1));
  const base = config.POINTS_PER_LETTER * clue.word.length;
  const speed = Math.max(0, config.SPEED_BONUS_SECONDS - Math.floor(ms / 1000)) * config.SPEED_BONUS_PER_SECOND;
  const hintFactor = Math.max(0.25, 1 - 0.25 * hintsHere);
  const pts = Math.round((base + speed) * mult * hintFactor * (isGolden ? config.GOLDEN_MULTIPLIER : 1) * (isBoss ? config.BOSS_MULTIPLIER : 1));
  s.points += pts;
  s.solve_log.push({ k: key, ms, pts, combo: s.combo, golden: isGolden });

  const writes = [
    { sql: 'UPDATE clues SET solved = solved + 1, total_solve_ms = total_solve_ms + ? WHERE id = ?', args: [ms, clue.id] },
    { sql: 'INSERT INTO solves (player_id, session_id, clue_id, category, mode, date, ms, points) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      args: [player.id, s.id, clue.id, clue.category, s.mode, s.puzzle_date || U.today(), ms, pts] }
  ];

  let perfectBonus = 0;
  if (isBoss) {
    s.boss_state = 'solved'; await save(s, writes); await finalize(s);
  } else {
    s.results[key] = 'solved'; s.queue.shift();
    if (!s.queue.length) {
      const secsLeft = Math.max(0, Math.floor((s.deadline - now) / 1000));
      perfectBonus = config.PERFECT_BONUS + secsLeft * config.PERFECT_BONUS_PER_SECOND_LEFT;
      s.perfect_bonus = perfectBonus; s.points += perfectBonus;
      if (s.deadline - now > 2000) { s.boss_state = 'active'; s.current_shown_at = now; await save(s, [...writes, ...markSeen(s)]); }
      else { await save(s, writes); await finalize(s); }
    } else { s.current_shown_at = now; await save(s, [...writes, ...markSeen(s)]); }
  }
  return { correct: true, points: pts, combo: s.combo, multiplier: mult, golden: isGolden, boss: isBoss, speedMs: ms, perfectBonus, state: await stateOf(s, player) };
}

async function pass(id, player) {
  const { s, expired } = await getPlaying(id, player);
  if (expired) return { expired: true, state: await stateOf(s, player) };
  if (s.boss_state === 'active') { s.boss_state = 'missed'; await save(s); await finalize(s); return { state: await stateOf(s, player) }; }
  if (s.queue.length < 2) throw httpError(400, 'Nothing to pass to');
  s.queue.push(s.queue.shift()); s.passes++; s.combo = 0; s.current_shown_at = Date.now();
  await save(s, markSeen(s));
  return { state: await stateOf(s, player) };
}

async function hint(id, player) {
  const { s, expired } = await getPlaying(id, player);
  if (expired) return { expired: true, state: await stateOf(s, player) };
  const key = currentKey(s); const clue = await currentClue(s);
  const have = s.hints_shown[key] || 0;
  if (have >= clue.word.length - 1) throw httpError(400, 'No more hints for this word');
  s.hints_shown[key] = have + 1; s.hints++; s.combo = 0;
  s.deadline -= config.HINT_COST_MS;
  await save(s);
  if (Date.now() >= s.deadline) await finalize(s);
  return { state: await stateOf(s, player, s.finished_at ? null : clue) };
}

// Called when the client's clock hits zero, or to skip the boss word.
async function finish(id, player) {
  const raw = await load(id);
  if (!raw || raw.player_id !== player.id) throw httpError(404, 'Game not found');
  const s = parse(raw);
  if (!s.finished_at) {
    if (s.boss_state === 'active') { s.boss_state = 'missed'; await save(s); await finalize(s); }
    else if (Date.now() >= s.deadline - 1500) await finalize(s);
    else throw httpError(400, 'There is still time on the clock');
  }
  return { state: await stateOf(s, player) };
}

/* ---------- finalize ---------- */
async function finalize(s) {
  if (s.finished_at) return;
  const now = Date.now();
  s.finished_at = Math.min(now, s.deadline);
  s.results = s.results.map(r => (r === 'solved' ? 'solved' : 'missed'));
  if (s.boss_state === 'active') s.boss_state = 'missed';
  const player = await db.prepare('SELECT * FROM players WHERE id = ?').get(s.player_id);
  const solved = s.results.filter(r => r === 'solved').length;
  const total = s.results.length;
  const timeMs = s.finished_at - s.started_at;
  const perfect = solved === total;
  const newBadges = [];
  const give = async k => { if (await award(player.id, k)) newBadges.push(k); };

  const goldenSolved = s.results[s.golden_index] === 'solved';
  const bossSolved = s.boss_state === 'solved';
  await db.prepare('UPDATE players SET golden_count = golden_count + ?, boss_count = boss_count + ? WHERE id = ?').run(goldenSolved ? 1 : 0, bossSolved ? 1 : 0, player.id);

  let streakInfo = null;
  if (s.mode === 'daily') {
    const startHour = U.localHour(player.tz);
    await db.prepare(`INSERT OR IGNORE INTO results (player_id, date, session_id, points, solved, total, time_ms, perfect, boss, hints, passes, start_hour)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(player.id, s.puzzle_date, s.id, s.points, solved, total, timeMs, perfect ? 1 : 0, bossSolved ? 1 : 0, s.hints, s.passes, startHour);
    streakInfo = await applyStreak(player, s.puzzle_date);
    await db.prepare('UPDATE players SET played = played + 1, total_points = total_points + ? WHERE id = ?').run(s.points, player.id);
    await learnReminderHour(player.id);
    await give('first');
    if (perfect) await give('perfect');
    if (perfect && !s.hints && !s.passes) await give('flawless');
    if (streakInfo.streak >= 7) await give('streak7');
    if (streakInfo.streak >= 30) await give('streak30');
    if (streakInfo.streak >= 100) await give('streak100');
  } else {
    const n = (await db.prepare("SELECT COUNT(*) n FROM sessions WHERE player_id = ? AND mode != 'daily' AND finished_at IS NOT NULL").get(player.id)).n;
    if (n + 1 >= 10) await give('trainer');
  }
  if (bossSolved) await give('boss');
  if (s.max_combo >= 5) await give('combo5');
  if (s.max_combo >= 10) await give('combo10');
  if (s.solve_log.some(x => x.ms < 2000)) await give('speedy');
  const p2 = await db.prepare('SELECT golden_count FROM players WHERE id = ?').get(player.id);
  if (p2.golden_count >= 10) await give('golden10');
  const cats = (await db.prepare('SELECT COUNT(DISTINCT category) n FROM solves WHERE player_id = ?').get(player.id)).n;
  if (cats >= 25) await give('explorer');
  if (cats >= 50) await give('scholar');

  let challenge = null;
  if (s.challenge_id) {
    const ch = await db.prepare('SELECT c.*, p.nickname FROM challenges c JOIN players p ON p.id = c.player_id WHERE code = ?').get(s.challenge_id);
    if (ch) {
      const won = s.points > ch.points || (s.points === ch.points && timeMs < ch.time_ms);
      const ins = await db.prepare('INSERT OR IGNORE INTO challenge_attempts (code, player_id, points, won, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(ch.code, player.id, s.points, won ? 1 : 0, now);
      if (won && ins.changes) { await db.prepare('UPDATE players SET challenge_wins = challenge_wins + 1 WHERE id = ?').run(player.id); await give('challenger'); }
      challenge = { code: ch.code, nickname: ch.nickname, points: ch.points, solved: ch.solved, total: ch.total, timeMs: ch.time_ms, won };
    }
  }

  const clues = await puzzle.cluesByIds(s.clue_ids);
  const logFor = k => s.solve_log.find(x => x.k === k);
  const boss = s.boss_state ? await puzzle.clueById(s.boss_id) : null;
  // Only words the player actually reached are revealed; the rest stay hidden (they may be in a future archive replay).
  s.summary = {
    clues: clues.map((c, i) => s.seen.includes(i)
      ? { category: c.category, word: c.word, scrambled: U.scramble(c.word, scrambleSeed(s, c.word)),
          result: s.results[i], golden: i === s.golden_index, ms: logFor(i)?.ms ?? null, points: logFor(i)?.pts ?? 0, credit: c.credit || null }
      : { result: 'unseen' }),
    attempted: s.seen.filter(k => k !== 'boss').length,
    boss: boss ? { category: boss.category, word: boss.word, scrambled: U.scramble(boss.word, scrambleSeed(s, boss.word)), result: s.boss_state, points: logFor('boss')?.pts ?? 0 } : null,
    points: s.points, solved, total, timeMs, perfect, perfectBonus: s.perfect_bonus, maxCombo: s.max_combo,
    hints: s.hints, passes: s.passes, newBadges: newBadges.map(k => ({ key: k, ...BADGES[k] })), streak: streakInfo, challenge
  };
  await save(s, [eventStmt(player.id, 'finish', { mode: s.mode, points: s.points })]);
}

async function applyStreak(player, date) {
  const p = await db.prepare('SELECT * FROM players WHERE id = ?').get(player.id);
  let { streak, best_streak: best, freezes, freezes_used: used } = p;
  let froze = 0;
  if (p.last_daily !== date) {
    const gap = p.last_daily ? U.keyToDays(date) - U.keyToDays(p.last_daily) : Infinity;
    if (gap === 1) streak++;
    else if (gap !== Infinity && gap - 1 <= freezes) { froze = gap - 1; freezes -= froze; used += froze; streak++; }
    else streak = 1;
    if (streak % config.FREEZE_EVERY === 0) freezes = Math.min(config.MAX_FREEZES, freezes + 1);
    best = Math.max(best, streak);
    await db.prepare('UPDATE players SET streak = ?, best_streak = ?, freezes = ?, freezes_used = ?, last_daily = ? WHERE id = ?').run(streak, best, freezes, used, date, player.id);
  }
  const earnedFreeze = streak % config.FREEZE_EVERY === 0 && p.last_daily !== date;
  return { streak, best, freezes, frozeDays: froze, earnedFreeze };
}

// Remind players around the hour they usually play (median of their last 7 daily starts).
async function learnReminderHour(playerId) {
  if (!(await db.prepare('SELECT remind_auto FROM players WHERE id = ?').get(playerId))?.remind_auto) return; // player picked a fixed time
  const hours = (await db.prepare('SELECT start_hour h FROM results WHERE player_id = ? AND start_hour IS NOT NULL ORDER BY date DESC LIMIT 7').all(playerId)).map(r => r.h).sort((a, b) => a - b);
  if (hours.length >= 2) await db.prepare('UPDATE players SET remind_hour = ? WHERE id = ?').run(hours[Math.floor(hours.length / 2)], playerId);
}

/* ---------- state for the client (answers are never sent until the game is over) ---------- */
async function state(id, player) {
  const raw = await load(id);
  if (!raw || raw.player_id !== player.id) throw httpError(404, 'Game not found');
  return stateOf(parse(raw), player);
}
// `known` is the current clue when the caller already loaded it (saves a round trip).
async function stateOf(s, player, known) {
  if (!s.finished_at && Date.now() > s.deadline + config.GRACE_MS) await finalize(s);
  const out = {
    id: s.id, mode: s.mode, date: s.puzzle_date, no: s.puzzle_date ? U.gameNumber(s.puzzle_date) : null,
    total: s.results.length, startedAt: s.started_at, deadline: s.deadline, serverNow: Date.now(), timeLimit: config.TIME_LIMIT_MS,
    status: s.finished_at ? 'done' : 'playing', points: s.points, combo: s.combo, goldenIndex: s.golden_index,
    results: s.results, solved: s.results.filter(r => r === 'solved').length, queueLength: s.queue.length,
    bossState: s.boss_state, challenge: s.challenge_id, hintCost: config.HINT_COST_MS
  };
  if (s.puzzle_date) out.theme = config.THEMES[U.weekday(s.puzzle_date)].name;
  if (!s.finished_at) {
    const key = currentKey(s);
    const c = known && known.id === (key === 'boss' ? s.boss_id : s.clue_ids[key]) ? known : await currentClue(s);
    const credit = c.submitted_by ? (await db.prepare('SELECT nickname FROM players WHERE id = ?').get(c.submitted_by))?.nickname : null;
    out.current = { key, category: c.category, scrambled: U.scramble(c.word, scrambleSeed(s, c.word)), length: c.word.length,
      golden: key === s.golden_index, boss: key === 'boss', hint: c.word.slice(0, s.hints_shown[key] || 0), credit };
  } else {
    out.summary = s.summary;
    if (s.mode === 'daily') Object.assign(out.summary, await require('./social').rankFor(player.id, s.puzzle_date));
  }
  return out;
}

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

module.exports = { start, guess, pass, hint, finish, state, BADGES, award, badgesOf, logEvent, eventStmt, httpError, applyStreak };
