// Word bank management: reserve (waiting list), nightly top-up, admin CSV import/export.
const fs = require('fs');
const path = require('path');
const db = require('./db');
const config = require('./config');
const U = require('./util');

/* ---------- reference data from scripts/build_bank.py ---------- */
let COMMON = null, ANAGRAMS = null, DIFF = null;
function ref() {
  if (COMMON) return;
  COMMON = new Map(); ANAGRAMS = new Map();
  try {
    const lines = fs.readFileSync(path.join(__dirname, '..', 'data', 'common_words.csv'), 'utf8').trim().split(/\r?\n/).slice(1);
    for (const l of lines) {
      const [w, z] = l.split(','); COMMON.set(w, +z);
      const k = keyOf(w); if (!ANAGRAMS.has(k)) ANAGRAMS.set(k, []); ANAGRAMS.get(k).push(w);
    }
  } catch { console.warn('data/common_words.csv missing: uploads skip the anagram check against common words'); }
  try { DIFF = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'difficulty.json'), 'utf8')); }
  catch { DIFF = { t1: 7.4, t2: 9.2, drop_zipf: 3.6, alt_zipf: 3.0, rare_order: 'ETAOINSRHDLUCMFYWGPBVKXQJZ' }; }
}
const keyOf = w => [...w].sort().join('');

// Same formula as the build script: longer, rarer words with rarer letters are harder.
function estimateDifficulty(W) {
  ref();
  const z = COMMON.get(W) ?? 2.5; // not in the common list = rare-ish
  const rarity = [...W].reduce((a, c) => a + (DIFF.rare_order.indexOf(c) + 1 || 14) - 1, 0) / W.length;
  const s = 1.1 * W.length + 0.9 * Math.max(0, 6.5 - z) + 0.12 * rarity;
  return s < DIFF.t1 ? 1 : s < DIFF.t2 ? 2 : 3;
}
function parseDifficulty(v) {
  const t = String(v ?? '').trim().toLowerCase();
  if (['1', 'easy', 'e'].includes(t)) return 1;
  if (['2', 'medium', 'med', 'm'].includes(t)) return 2;
  if (['3', 'hard', 'h'].includes(t)) return 3;
  return null;
}
function status(c) { return c.active ? 'active' : c.reserve ? 'reserve' : 'retired'; }

/* ---------- reserve ---------- */
async function loadReserve() {
  const file = path.join(__dirname, '..', 'data', 'reserve.csv');
  if (!fs.existsSync(file)) return { added: 0 };
  const rows = parseCsv(fs.readFileSync(file, 'utf8')).rows;
  const have = new Set((await db.prepare('SELECT word FROM clues').all()).map(r => r.word));
  const valid = new RegExp(`^[A-Z]{${config.MIN_LEN},${config.MAX_LEN}}$`);
  const stmts = [];
  for (const r of rows) {
    const w = (r.word || '').toUpperCase();
    if (!valid.test(w) || have.has(w)) continue;
    have.add(w);
    stmts.push({ sql: `INSERT OR IGNORE INTO clues (category, word, difficulty, alternates, source, reserve, active, added_at) VALUES (?, ?, ?, ?, 'reserve', 1, 0, ?)`,
      args: [(r.category || '').toUpperCase(), w, parseDifficulty(r.difficulty) || estimateDifficulty(w), r.alternates || '', Date.now()] });
  }
  await db.batch(stmts);
  return { added: stmts.length };
}

async function usedIds() {
  const ids = new Set();
  for (const r of await db.prepare('SELECT clue_ids, boss_id FROM daily_puzzles').all()) { JSON.parse(r.clue_ids).forEach(i => ids.add(i)); ids.add(r.boss_id); }
  return ids;
}

// Releases words from the reserve when `date`'s theme can't fill a puzzle with never-used words.
// Runs once per date (nightly for tomorrow, or as a catch-up when the puzzle is first created).
async function topUp(date, { force = false, n = config.TOPUP_WORDS } = {}) {
  const key = 'topup:' + date;
  if (!force && await db.getMeta(key)) return { date, released: [], reason: 'already checked' };
  const theme = config.THEMES[U.weekday(date)];
  const inTheme = c => !theme.cats || theme.cats.includes(c.category);
  const used = await usedIds();
  const fresh = (await db.prepare('SELECT id, category, difficulty FROM clues WHERE active = 1').all()).filter(c => !used.has(c.id) && inTheme(c));
  const mix = config.DIFFICULTY_MIX;
  const short = [1, 2, 3].filter((t, i) => fresh.filter(c => c.difficulty === t).length < mix[i]);
  const result = { date, theme: theme.name, freshForTheme: fresh.length, shortTiers: short, released: [] };

  if (!short.length && !force) { await db.setMeta(key, JSON.stringify({ at: Date.now(), released: 0 })); result.reason = 'enough fresh words'; return result; }

  const reserve = U.shuffled(await db.prepare('SELECT id, category, word, difficulty FROM clues WHERE reserve = 1').all(), U.rngFrom('topup-' + date));
  if (!reserve.length) {
    await db.setMeta(key, JSON.stringify({ at: Date.now(), released: 0, empty: true }));
    await db.prepare('INSERT INTO events (type, date, ts, meta) VALUES (?, ?, ?, ?)').run('bank_reserve_empty', U.today(), Date.now(), JSON.stringify({ date }));
    result.reason = 'reserve is empty: upload more words'; return result;
  }
  // Priority: tomorrow's theme + a short tier, then tomorrow's theme, then a short tier, then anything. Max 3 per category.
  const ranked = [
    ...reserve.filter(c => inTheme(c) && short.includes(c.difficulty)),
    ...reserve.filter(c => inTheme(c) && !short.includes(c.difficulty)),
    ...reserve.filter(c => !inTheme(c) && short.includes(c.difficulty)),
    ...reserve.filter(c => !inTheme(c) && !short.includes(c.difficulty))
  ];
  const pick = [], perCat = {};
  for (const c of ranked) {
    if (pick.length >= n) break;
    if ((perCat[c.category] || 0) >= 3) continue;
    pick.push(c); perCat[c.category] = (perCat[c.category] || 0) + 1;
  }
  for (const c of ranked) { if (pick.length >= n) break; if (!pick.includes(c)) pick.push(c); }

  await db.batch(pick.map(c => ({ sql: 'UPDATE clues SET active = 1, reserve = 0, released_at = ? WHERE id = ?', args: [Date.now(), c.id] })));
  result.released = pick.map(c => ({ word: c.word, category: c.category, difficulty: c.difficulty }));
  await db.setMeta(key, JSON.stringify({ at: Date.now(), released: pick.length }));
  await db.prepare('INSERT INTO events (type, date, ts, meta) VALUES (?, ?, ?, ?)').run('bank_topup', U.today(), Date.now(), JSON.stringify(result));
  console.log(`Word bank top-up for ${date} (${theme.name}): released ${pick.length} reserve words`);
  return result;
}

// On your own server this runs every minute; at TOPUP_AT (puzzle time zone) it checks tomorrow's puzzle.
// On Vercel the nightly cron job calls topUp() directly (see server/index.js /api/cron/nightly).
async function nightlyTick() {
  const p = U.tzParts(config.PUZZLE_TZ);
  const mins = +p.hour * 60 + +p.minute, at = config.TOPUP_AT.hour * 60 + config.TOPUP_AT.minute;
  if (mins >= at) return topUp(U.addDays(U.today(), 1));
  return null;
}

/* ---------- CSV ---------- */
function splitCsvLine(line) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
    else if (ch === '"') q = true; else if (ch === ',' || ch === ';' || ch === '\t') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur); return out.map(s => s.trim());
}
// Accepts a header row with "word" and "category" (any order, optional "difficulty"),
// or no header: category,word[,difficulty].
function parseCsv(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).map((l, i) => ({ l, n: i + 1 })).filter(x => x.l.trim());
  if (!lines.length) return { rows: [] };
  const first = splitCsvLine(lines[0].l).map(s => s.toLowerCase());
  let cols = { category: 0, word: 1, difficulty: 2, alternates: -1 }, start = 0;
  if (first.includes('word')) {
    cols = { category: first.indexOf('category'), word: first.indexOf('word'), difficulty: first.indexOf('difficulty'), alternates: first.indexOf('alternates') };
    start = 1;
  }
  return { rows: lines.slice(start).map(({ l, n }) => {
    const v = splitCsvLine(l);
    return { line: n, category: cols.category >= 0 ? v[cols.category] : '', word: v[cols.word] || '', difficulty: cols.difficulty >= 0 ? v[cols.difficulty] : '', alternates: cols.alternates >= 0 ? v[cols.alternates] : '' };
  }) };
}
function csvCell(v) { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }

// Validates an uploaded CSV and (unless dryRun) adds the good words to the reserve or straight into the bank.
async function importWords(text, { mode = 'reserve', dryRun = true } = {}) {
  ref();
  const { clean } = require('./social');
  const { rows } = parseCsv(text);
  if (!rows.length) return { error: 'The file is empty or has no word rows.' };
  if (rows.length > config.UPLOAD_MAX_ROWS) return { error: `Up to ${config.UPLOAD_MAX_ROWS} words per upload, please.` };
  const valid = new RegExp(`^[A-Z]{${config.MIN_LEN},${config.MAX_LEN}}$`);
  const existing = new Map((await db.prepare('SELECT word, category, active, reserve FROM clues').all()).map(c => [c.word, c]));
  const bankKeys = new Map();
  for (const c of existing.values()) if (c.active || c.reserve) bankKeys.set(keyOf(c.word), c.word);
  const fileWords = new Set(), report = [];

  for (const r of rows) {
    const word = String(r.word || '').toUpperCase().replace(/\s+/g, '');
    const category = String(r.category || '').toUpperCase().replace(/\s+/g, ' ').trim();
    const out = { line: r.line, word, category };
    const skip = reason => report.push({ ...out, ok: false, reason });
    if (!word) { skip('no word'); continue; }
    if (!valid.test(word)) { skip(`must be ${config.MIN_LEN}–${config.MAX_LEN} letters A–Z`); continue; }
    if (!/^[A-Z][A-Z ]{1,24}$/.test(category)) { skip('needs a category (letters and spaces, up to 25)'); continue; }
    if (!clean(word)) { skip('blocked word'); continue; }
    if (fileWords.has(word)) { skip('listed twice in this file'); continue; }
    const ex = existing.get(word);
    if (ex) { skip(`already in the bank (${status(ex)}, ${ex.category})`); continue; }
    const k = keyOf(word);
    const commonAlts = (ANAGRAMS.get(k) || []).filter(w => w !== word);
    const strong = commonAlts.filter(w => COMMON.get(w) >= DIFF.drop_zipf);
    if (strong.length) { skip(`also unscrambles to ${strong.join(', ')}`); continue; }
    if (bankKeys.has(k)) { skip(`same letters as ${bankKeys.get(k)}, already in the bank`); continue; }
    const given = parseDifficulty(r.difficulty);
    out.difficulty = given || estimateDifficulty(word);
    out.difficultySource = given ? 'file' : 'estimated';
    out.alternates = commonAlts.join(' ');
    out.ok = true;
    fileWords.add(word); bankKeys.set(k, word);
    report.push(out);
  }

  const good = report.filter(r => r.ok);
  if (!dryRun && good.length) {
    await db.batch(good.map(r => ({ sql: `INSERT OR IGNORE INTO clues (category, word, difficulty, alternates, source, reserve, active, added_at) VALUES (?, ?, ?, ?, 'upload', ?, ?, ?)`,
      args: [r.category, r.word, r.difficulty, r.alternates, mode === 'active' ? 0 : 1, mode === 'active' ? 1 : 0, Date.now()] })));
    await db.prepare('INSERT INTO events (type, date, ts, meta) VALUES (?, ?, ?, ?)').run('bank_upload', U.today(), Date.now(), JSON.stringify({ mode, added: good.length, skipped: report.length - good.length }));
  }
  return { dryRun, mode, total: report.length, ok: good.length, skipped: report.length - good.length, added: dryRun ? 0 : good.length, rows: report };
}

async function exportCsv(which = 'all') {
  const uses = new Map();
  for (const r of await db.prepare('SELECT date, clue_ids, boss_id FROM daily_puzzles').all()) {
    for (const id of [...JSON.parse(r.clue_ids), r.boss_id]) { const u = uses.get(id) || { n: 0, last: '' }; u.n++; if (r.date > u.last) u.last = r.date; uses.set(id, u); }
  }
  let rows = await db.prepare('SELECT * FROM clues ORDER BY category, word').all();
  if (which !== 'all') rows = rows.filter(c => status(c) === which);
  const head = ['category', 'word', 'difficulty', 'status', 'source', 'times_used', 'last_used', 'shown', 'solved', 'solve_rate', 'alternates'];
  const lines = rows.map(c => {
    const u = uses.get(c.id) || { n: 0, last: '' };
    return [c.category, c.word, c.difficulty, status(c), c.source, u.n, u.last, c.shown, c.solved, c.shown ? (c.solved / c.shown).toFixed(2) : '', c.alternates].map(csvCell).join(',');
  });
  return [head.join(','), ...lines].join('\n') + '\n';
}

async function stats() {
  const used = await usedIds();
  const all = await db.prepare('SELECT id, category, difficulty, active, reserve, source FROM clues').all();
  const active = all.filter(c => c.active), fresh = active.filter(c => !used.has(c.id));
  const tomorrow = U.addDays(U.today(), 1);
  const theme = config.THEMES[U.weekday(tomorrow)];
  const freshTomorrow = fresh.filter(c => !theme.cats || theme.cats.includes(c.category));
  const topups = (await db.prepare("SELECT ts, meta FROM events WHERE type IN ('bank_topup','bank_reserve_empty','bank_upload') ORDER BY ts DESC LIMIT 15").all())
    .map(e => ({ ts: e.ts, ...JSON.parse(e.meta || '{}') }));
  const reserve = all.filter(c => c.reserve).length;
  return {
    active: active.length, fresh: fresh.length, reserve, retired: all.filter(c => !c.active && !c.reserve).length,
    bySource: Object.fromEntries(['csv', 'reserve', 'upload', 'community'].map(s => [s, all.filter(c => c.source === s && (c.active || c.reserve)).length])),
    tomorrow: { date: tomorrow, theme: theme.name, freshWords: freshTomorrow.length, byTier: [1, 2, 3].map(t => freshTomorrow.filter(c => c.difficulty === t).length), need: config.DIFFICULTY_MIX },
    reserveNights: Math.floor(reserve / config.TOPUP_WORDS), topupWords: config.TOPUP_WORDS, topupAt: config.TOPUP_AT,
    recent: topups
  };
}

module.exports = { loadReserve, topUp, nightlyTick, importWords, exportCsv, stats, estimateDifficulty, parseCsv };
