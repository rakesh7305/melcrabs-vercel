// Database access for MELCRABS. One async API, two drivers:
//  - Turso (hosted SQLite, used on Vercel) when TURSO_DATABASE_URL is set
//  - Node's built-in node:sqlite file (data/melcrabs.db) everywhere else, e.g. on your own computer
// Usage: await db.prepare(sql).get(...args) | .all(...args) | .run(...args), await db.batch([{ sql, args }])
const path = require('path');
const fs = require('fs');
const config = require('./config');

const SCHEMA_VERSION = '6';
const SCHEMA = `
CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,
  token TEXT UNIQUE NOT NULL,
  nickname TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_date TEXT NOT NULL,
  tz TEXT DEFAULT 'America/New_York',
  email TEXT,
  push_sub TEXT,
  remind INTEGER DEFAULT 0,
  remind_hour INTEGER,
  last_reminded TEXT,
  last_risk_reminded TEXT,
  unsub_token TEXT,
  streak INTEGER DEFAULT 0,
  best_streak INTEGER DEFAULT 0,
  last_daily TEXT,
  freezes INTEGER DEFAULT 0,
  freezes_used INTEGER DEFAULT 0,
  played INTEGER DEFAULT 0,
  total_points INTEGER DEFAULT 0,
  golden_count INTEGER DEFAULT 0,
  boss_count INTEGER DEFAULT 0,
  challenge_wins INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS clues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,
  word TEXT UNIQUE NOT NULL,
  difficulty INTEGER NOT NULL DEFAULT 2,
  alternates TEXT DEFAULT '',
  submitted_by TEXT REFERENCES players(id),
  active INTEGER DEFAULT 1,
  shown INTEGER DEFAULT 0,
  solved INTEGER DEFAULT 0,
  total_solve_ms INTEGER DEFAULT 0,
  added_at INTEGER
);
CREATE INDEX IF NOT EXISTS clues_cat ON clues(category);

CREATE TABLE IF NOT EXISTS daily_puzzles (
  date TEXT PRIMARY KEY,
  no INTEGER NOT NULL,
  theme TEXT NOT NULL,
  clue_ids TEXT NOT NULL,
  golden_index INTEGER NOT NULL,
  boss_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES players(id),
  mode TEXT NOT NULL,              -- daily | practice | archive
  puzzle_date TEXT,                -- set for daily + archive
  clue_ids TEXT NOT NULL,
  golden_index INTEGER,
  boss_id INTEGER,
  queue TEXT NOT NULL,
  results TEXT NOT NULL,
  hints_shown TEXT NOT NULL DEFAULT '{}',
  seen TEXT NOT NULL DEFAULT '[]',
  points INTEGER DEFAULT 0,
  combo INTEGER DEFAULT 0,
  max_combo INTEGER DEFAULT 0,
  hints INTEGER DEFAULT 0,
  passes INTEGER DEFAULT 0,
  wrong INTEGER DEFAULT 0,
  current_shown_at INTEGER,
  started_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  finished_at INTEGER,
  boss_state TEXT,                 -- null | active | solved | missed
  perfect_bonus INTEGER DEFAULT 0,
  solve_log TEXT NOT NULL DEFAULT '[]',
  challenge_id TEXT,
  summary TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS one_daily ON sessions(player_id, puzzle_date) WHERE mode = 'daily';

CREATE TABLE IF NOT EXISTS results (
  player_id TEXT NOT NULL REFERENCES players(id),
  date TEXT NOT NULL,
  session_id TEXT NOT NULL,
  points INTEGER NOT NULL,
  solved INTEGER NOT NULL,
  total INTEGER NOT NULL,
  time_ms INTEGER NOT NULL,
  perfect INTEGER DEFAULT 0,
  boss INTEGER DEFAULT 0,
  hints INTEGER DEFAULT 0,
  passes INTEGER DEFAULT 0,
  start_hour INTEGER,
  PRIMARY KEY (player_id, date)
);
CREATE INDEX IF NOT EXISTS results_date ON results(date, points DESC, time_ms ASC);

CREATE TABLE IF NOT EXISTS solves (
  player_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  clue_id INTEGER NOT NULL,
  category TEXT NOT NULL,
  mode TEXT NOT NULL,
  date TEXT NOT NULL,
  ms INTEGER NOT NULL,
  points INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS solves_player ON solves(player_id, date);

CREATE TABLE IF NOT EXISTS badges (
  player_id TEXT NOT NULL REFERENCES players(id),
  badge TEXT NOT NULL,
  earned_at INTEGER NOT NULL,
  PRIMARY KEY (player_id, badge)
);

CREATE TABLE IF NOT EXISTS leagues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES players(id),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS league_members (
  league_id INTEGER NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
  player_id TEXT NOT NULL REFERENCES players(id),
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (league_id, player_id)
);

CREATE TABLE IF NOT EXISTS challenges (
  code TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES players(id),
  date TEXT NOT NULL,
  points INTEGER NOT NULL,
  solved INTEGER NOT NULL,
  total INTEGER NOT NULL,
  time_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS challenge_attempts (
  code TEXT NOT NULL REFERENCES challenges(code),
  player_id TEXT NOT NULL,
  points INTEGER NOT NULL,
  won INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (code, player_id)
);

CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL,
  date TEXT,
  no INTEGER,
  mode TEXT,
  points INTEGER,
  solved INTEGER,
  total INTEGER,
  time_ms INTEGER,
  grid TEXT,
  nickname TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id TEXT NOT NULL REFERENCES players(id),
  word TEXT NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  note TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id TEXT,
  type TEXT NOT NULL,
  date TEXT NOT NULL,
  ts INTEGER NOT NULL,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS events_type_date ON events(type, date);
CREATE INDEX IF NOT EXISTS events_player ON events(player_id, date);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`;
// Columns added after the first release, per table (added only if missing).
const COLUMNS = {
  players: [['remind_auto', 'INTEGER DEFAULT 1'], ['risk_alerts', 'INTEGER DEFAULT 1']],
  clues: [['source', "TEXT DEFAULT 'csv'"], ['reserve', 'INTEGER DEFAULT 0'], ['released_at', 'INTEGER']]
};

const clean = a => a.map(v => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));
let driver;

// Find the Turso settings, also when Vercel added them with a prefix (e.g. MELCRABS_TURSO_DATABASE_URL).
function findEnv(suffix) {
  if (process.env[suffix]) return { name: suffix, value: process.env[suffix] };
  const k = Object.keys(process.env).find(n => n.endsWith('_' + suffix) && process.env[n]);
  return k ? { name: k, value: process.env[k] } : null;
}
const tursoUrl = findEnv('TURSO_DATABASE_URL');
const tursoToken = findEnv('TURSO_AUTH_TOKEN');
// A problem that stops the database from working. Reported by /api/health and on every request,
// instead of crashing the whole server at startup.
let setupError = null;

if (tursoUrl) {
  // libsql:// and https:// use the pure-fetch client (no native code). A file: URL uses the full client,
  // which is handy for testing the Turso code path on your own computer.
  const url = tursoUrl.value.trim();
  const { createClient } = require(url.startsWith('file:') ? '@libsql/client' : '@libsql/client/web');
  const client = createClient({ url, authToken: tursoToken ? tursoToken.value.trim() : undefined });
  if (!url.startsWith('file:') && !tursoToken) setupError = `${tursoUrl.name} is set but TURSO_AUTH_TOKEN is missing.`;
  const shape = r => ({
    rows: r.rows.map(row => Object.fromEntries(r.columns.map((c, i) => [c, row[i]]))),
    changes: r.rowsAffected, lastInsertRowid: r.lastInsertRowid != null ? Number(r.lastInsertRowid) : null
  });
  driver = {
    kind: 'turso',
    execute: async (sql, args) => shape(await client.execute({ sql, args: clean(args) })),
    batch: async stmts => { await client.batch(stmts.map(s => ({ sql: s.sql, args: clean(s.args || []) })), 'write'); },
    exec: async sql => { await client.executeMultiple(sql); }
  };
} else if (config.SERVERLESS) {
  // Vercel has no lasting disk, so a file database would lose everything.
  setupError = 'No database connected. In Vercel open Storage, connect Turso to this project (Production), then redeploy. TURSO_DATABASE_URL and TURSO_AUTH_TOKEN must be set.';
  const fail = async () => { throw Object.assign(new Error(setupError), { setup: true }); };
  driver = { kind: 'none', execute: fail, batch: fail, exec: fail };
} else {
  // node:sqlite prints an "experimental" notice on some Node versions; hide just that one.
  const emit = process.emitWarning;
  process.emitWarning = (w, ...a) => (String(w).includes('SQLite') ? undefined : emit.call(process, w, ...a));
  const { DatabaseSync } = require('node:sqlite');
  process.emitWarning = emit;
  fs.mkdirSync(path.dirname(config.DB_PATH), { recursive: true });
  const d = new DatabaseSync(config.DB_PATH);
  d.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const cache = new Map();
  const stmt = sql => { let s = cache.get(sql); if (!s) { s = d.prepare(sql); cache.set(sql, s); } return s; };
  const returnsRows = sql => /^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);
  const execute = (sql, args) => {
    const s = stmt(sql);
    if (returnsRows(sql)) return { rows: s.all(...clean(args)), changes: 0, lastInsertRowid: null };
    const r = s.run(...clean(args));
    return { rows: [], changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  };
  driver = {
    kind: 'file',
    execute: async (sql, args) => execute(sql, args),
    batch: async stmts => {
      d.exec('BEGIN');
      try { for (const s of stmts) execute(s.sql, s.args || []); d.exec('COMMIT'); }
      catch (e) { d.exec('ROLLBACK'); throw e; }
    },
    exec: async sql => d.exec(sql)
  };
}

const db = {
  kind: driver.kind,
  setupError: () => setupError,
  envNames: { url: tursoUrl?.name || null, token: tursoToken?.name || null },
  prepare(sql) {
    return {
      get: async (...a) => (await driver.execute(sql, a)).rows[0],
      all: async (...a) => (await driver.execute(sql, a)).rows,
      run: async (...a) => { const r = await driver.execute(sql, a); return { changes: r.changes, lastInsertRowid: r.lastInsertRowid }; }
    };
  },
  // Runs statements together, all or nothing. Large lists are sent in chunks.
  async batch(stmts, chunk = 200) { for (let i = 0; i < stmts.length; i += chunk) await driver.batch(stmts.slice(i, i + chunk)); },
  getMeta: async k => (await db.prepare('SELECT value FROM meta WHERE key = ?').get(k))?.value ?? null,
  setMeta: (k, v) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v)),
  init: null
};

// Creates or upgrades the tables. Cheap after the first time (one query), so it runs on every cold start.
let ready = null;
db.init = () => ready || (ready = (async () => {
  if (setupError) throw Object.assign(new Error(setupError), { setup: true });
  try { if ((await db.getMeta('schema_version')) === SCHEMA_VERSION) return; } catch { /* new database */ }
  await driver.exec(SCHEMA);
  for (const [table, cols] of Object.entries(COLUMNS)) {
    const have = new Set((await db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all()).map(r => r.name));
    for (const [name, type] of cols) if (!have.has(name)) await driver.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
  await db.prepare("UPDATE clues SET source = 'community' WHERE submitted_by IS NOT NULL AND source = 'csv'").run();
  await db.setMeta('schema_version', SCHEMA_VERSION);
})().catch(e => { ready = null; throw e; }));

module.exports = db;
