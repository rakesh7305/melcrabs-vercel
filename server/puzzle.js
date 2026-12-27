// Clue bank loading, daily puzzle generation, practice sets, difficulty re-tiering.
const fs = require('fs');
const path = require('path');
const db = require('./db');
const config = require('./config');
const U = require('./util');

/* ---------- bank ---------- */
function parseCsv(text) {
  const lines = text.trim().split(/\r?\n/); const head = lines.shift().split(',');
  return lines.map(l => { const v = l.split(','); const o = {}; head.forEach((h, i) => (o[h] = (v[i] || '').trim())); return o; });
}

// Syncs the database with data/clues.csv:
// - new words are added
// - words that haven't been played enough to learn their difficulty take the CSV's tier
// - words no longer in the CSV are retired (community-suggested words are kept)
// Words that have real play data keep their learned difficulty and stats.
async function loadBank() {
  const rows = parseCsv(fs.readFileSync(path.join(__dirname, '..', 'data', 'clues.csv'), 'utf8'));
  const valid = new RegExp(`^[A-Z]{${config.MIN_LEN},${config.MAX_LEN}}$`);
  const existing = new Map((await db.prepare('SELECT id, word, active, source FROM clues').all()).map(c => [c.word, c]));
  const stmts = [], keep = new Set();
  let added = 0, retired = 0;
  for (const r of rows) {
    const w = r.word.toUpperCase();
    if (!valid.test(w)) continue;
    keep.add(w);
    if (!existing.has(w)) {
      added++;
      stmts.push({ sql: 'INSERT OR IGNORE INTO clues (category, word, difficulty, alternates, added_at) VALUES (?, ?, ?, ?, ?)', args: [r.category, w, +r.difficulty || 2, r.alternates || '', Date.now()] });
    } else {
      stmts.push({ sql: 'UPDATE clues SET alternates = ?, difficulty = CASE WHEN shown < 30 THEN ? ELSE difficulty END WHERE word = ?', args: [r.alternates || '', +r.difficulty || 2, w] });
    }
  }
  for (const c of existing.values()) {
    if (c.active && c.source === 'csv' && !keep.has(c.word)) { stmts.push({ sql: 'UPDATE clues SET active = 0 WHERE id = ?', args: [c.id] }); retired++; }
  }
  await db.batch(stmts);
  if (retired) console.log(`Retired ${retired} words no longer in clues.csv`);
  const total = (await db.prepare('SELECT COUNT(*) n FROM clues WHERE active = 1').get()).n;
  return { added, retired, total };
}

const clueById = id => db.prepare('SELECT * FROM clues WHERE id = ?').get(id);
async function cluesByIds(ids) {
  if (!ids.length) return [];
  const rows = await db.prepare(`SELECT c.*, p.nickname AS credit FROM clues c LEFT JOIN players p ON p.id = c.submitted_by WHERE c.id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  const byId = new Map(rows.map(r => [r.id, r]));
  return ids.map(i => byId.get(i));
}
const categories = () => db.prepare('SELECT category, COUNT(*) n FROM clues WHERE active = 1 GROUP BY category ORDER BY category').all();
const POOL_COLS = 'SELECT id, category, word, difficulty, added_at, submitted_by FROM clues WHERE active = 1';

/* ---------- daily ---------- */
// Past puzzles are read once per generation; usedSince() filters them by date in memory.
function usedSince(past, date, days) {
  const from = U.addDays(date, -days);
  const ids = new Set();
  for (const r of past) if (r.date >= from && r.date < date) { JSON.parse(r.clue_ids).forEach(i => ids.add(i)); ids.add(r.boss_id); }
  return ids;
}

function pickSet(pool, rng, mix, maxPerCat, exclude) {
  const byTier = { 1: [], 2: [], 3: [] };
  for (const c of U.shuffled(pool, rng)) if (!exclude.has(c.id)) byTier[c.difficulty].push(c);
  const picked = [], catCount = {};
  const take = (tier, n) => {
    for (const c of byTier[tier]) {
      if (n <= 0) break;
      if ((catCount[c.category] || 0) >= maxPerCat || picked.includes(c)) continue;
      picked.push(c); catCount[c.category] = (catCount[c.category] || 0) + 1; n--;
    }
    return n;
  };
  // fill each tier; borrow from neighbouring tiers if one runs short
  let short = 0;
  short += take(1, mix[0]); short += take(2, mix[1]); short += take(3, mix[2]);
  if (short) short = take(2, short); if (short) short = take(1, short); if (short) short = take(3, short);
  return short ? null : picked;
}

async function generateDaily(date) {
  const rng = U.rngFrom('melcrabs-daily-' + date);
  const theme = config.THEMES[U.weekday(date)];
  const all = await db.prepare(POOL_COLS).all();
  const past = await db.prepare('SELECT date, clue_ids, boss_id FROM daily_puzzles WHERE date < ?').all(date);
  const themed = theme.cats ? all.filter(c => theme.cats.includes(c.category)) : all;
  const N = config.CLUES_PER_DAY;
  const scale = config.DIFFICULTY_MIX.map(x => Math.round(x * N / 12));

  let set = null;
  // Prefer words that have never been in a daily; then fall back to words not used recently.
  for (const [pool, cooldown] of [[themed, 1e6], [themed, config.REPEAT_COOLDOWN_DAYS], [themed, 30], [themed, 7], [all, 30], [all, 0]]) {
    set = pickSet(pool, rng, scale, config.MAX_PER_CATEGORY, usedSince(past, date, cooldown));
    if (set) break;
  }

  // Feature one approved community word per day when one hasn't been used yet.
  const usedEver = usedSince(past, date, 1e6);
  const community = all.filter(c => c.submitted_by && !usedEver.has(c.id)).sort((a, b) => a.added_at - b.added_at)[0];
  if (community && !set.some(c => c.id === community.id)) {
    const swap = set.findIndex(c => c.difficulty === community.difficulty);
    set[swap >= 0 ? swap : 5] = community;
  }

  set.sort((a, b) => a.difficulty - b.difficulty || a.word.length - b.word.length);
  const golden = 3 + Math.floor(rng() * (set.length - 3)); // never one of the first three

  const used = usedSince(past, date, config.REPEAT_COOLDOWN_DAYS);
  const ids = new Set(set.map(c => c.id));
// Boss word: a hard word of the maximum length
  let bossPool = all.filter(c => c.word.length === config.MAX_LEN && c.difficulty === 3 && !ids.has(c.id) && !used.has(c.id));
  if (!bossPool.length) bossPool = all.filter(c => c.word.length >= config.MAX_LEN - 1 && !ids.has(c.id));
  const boss = bossPool[Math.floor(rng() * bossPool.length)];

  // INSERT OR IGNORE: if two servers build the same day at once, the first one wins and both return it.
  await db.prepare(`INSERT OR IGNORE INTO daily_puzzles (date, no, theme, clue_ids, golden_index, boss_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(date, U.gameNumber(date), theme.name, JSON.stringify(set.map(c => c.id)), golden, boss.id, Date.now());
  return db.prepare('SELECT * FROM daily_puzzles WHERE date = ?').get(date);
}

// Puzzles are created the first time they're needed and then never change.
async function getDaily(date = U.today()) {
  let p = await db.prepare('SELECT * FROM daily_puzzles WHERE date = ?').get(date);
  if (!p) {
    if (date === U.today()) await retier();
    if (date >= U.today()) await require('./bank').topUp(date); // catch-up in case the nightly job didn't run
    p = await generateDaily(date);
  }
  return { ...p, clue_ids: JSON.parse(p.clue_ids) };
}

async function practiceSet() {
  const all = await db.prepare(POOL_COLS).all();
  const set = pickSet(all, Math.random, config.DIFFICULTY_MIX, 2, new Set());
  set.sort((a, b) => a.difficulty - b.difficulty || a.word.length - b.word.length);
  const ids = new Set(set.map(c => c.id));
  let bossPool = all.filter(c => c.word.length === config.MAX_LEN && c.difficulty === 3 && !ids.has(c.id));
  if (!bossPool.length) bossPool = all.filter(c => c.word.length >= config.MAX_LEN - 1 && !ids.has(c.id));
  return {
    clue_ids: set.map(c => c.id),
    golden_index: 3 + Math.floor(Math.random() * (set.length - 3)),
    boss_id: bossPool[Math.floor(Math.random() * bossPool.length)].id
  };
}

/* ---------- difficulty learning ---------- */
// Once a word has been shown enough, its tier follows how often players actually solve it.
async function retier(minShown = 30) {
  return (await db.prepare(`UPDATE clues SET difficulty = CASE
      WHEN solved * 1.0 / shown >= 0.8 THEN 1
      WHEN solved * 1.0 / shown >= 0.5 THEN 2
      ELSE 3 END
    WHERE shown >= ?`).run(minShown)).changes;
}

module.exports = { loadBank, getDaily, practiceSet, clueById, cluesByIds, categories, retier };
