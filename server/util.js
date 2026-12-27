const crypto = require('crypto');
const config = require('./config');

function tzParts(tz, d = new Date()) {
  const p = {};
  new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(d).forEach(x => (p[x.type] = x.value));
  return p;
}
function safeTz(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return config.PUZZLE_TZ; }
}
function dateKey(tz = config.PUZZLE_TZ, d = new Date()) { const p = tzParts(tz, d); return `${p.year}-${p.month}-${p.day}`; }
function today() { return dateKey(config.PUZZLE_TZ); }
function keyToDays(k) { const [y, m, d] = k.split('-').map(Number); return Math.round(Date.UTC(y, m - 1, d) / 86400000); }
function daysToKey(n) { return new Date(n * 86400000).toISOString().slice(0, 10); }
function addDays(k, n) { return daysToKey(keyToDays(k) + n); }
function weekday(k) { return new Date(keyToDays(k) * 86400000).getUTCDay(); }
function gameNumber(k) { return keyToDays(k) - keyToDays(config.LAUNCH_DATE) + 1; }
function secondsToNextPuzzle() {
  const p = tzParts(config.PUZZLE_TZ);
  return 86400 - (+p.hour * 3600 + +p.minute * 60 + +p.second);
}
function localHour(tz) { return +tzParts(safeTz(tz)).hour; }

function id(bytes = 12) { return crypto.randomBytes(bytes).toString('base64url'); }
function code(len = 6) {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = '';
  const b = crypto.randomBytes(len); for (let i = 0; i < len; i++) s += A[b[i] % A.length];
  return s;
}

function hashStr(s) { let h = 2166136261 >>> 0; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function rngFrom(seed) {
  let a = hashStr(String(seed));
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function shuffled(arr, rng = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function scramble(word, seed) {
  const rng = rngFrom(seed); let s = word;
  for (let t = 0; t < 50 && s === word; t++) s = shuffled([...word], rng).join('');
  return s;
}

module.exports = { tzParts, safeTz, dateKey, today, keyToDays, daysToKey, addDays, weekday, gameNumber, secondsToNextPuzzle, localHour, id, code, rngFrom, shuffled, scramble, hashStr };
