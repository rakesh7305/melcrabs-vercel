'use strict';
/* MELCRABS client. Talks to the server in /server; the server holds the answers and the clock. */
const $ = (s, el = document) => el.querySelector(s);
const screen = $('#screen');
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const S = { token: store('mc:token'), me: null, today: null, game: null, offset: 0, timer: null, cur: null, busy: false, finishing: false, installEvt: null };

/* ---------- utilities ---------- */
function store(k, v) { try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { return null; } }
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function fmt(ms) { const s = Math.max(0, Math.ceil(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }
function fmtLong(sec) { const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60; return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`; }
function num(n) { return Number(n || 0).toLocaleString('en-US'); }
function prettyDate(k) { const [y, m, d] = k.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }); }
function toast(msg, ms = 1900) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), ms); }
const PREFS = { sound: false, haptics: true, animations: true };
function pref(k) { const v = store('mc:pref:' + k); return v === null ? PREFS[k] : v === '1'; }
function setPref(k, on) { store('mc:pref:' + k, on ? '1' : '0'); applyPrefs(); }
function applyPrefs() { document.body.classList.toggle('no-anim', !pref('animations')); }

/* ---------- the walking crabs ---------- */
// Side-view crab drawn facing right; it's mirrored when walking left so it always faces where it's going.
const CRAB_SVG = `<svg viewBox="0 0 60 40" aria-hidden="true"><g class="bob">
  <g class="legs-b" fill="none" stroke="var(--dark)" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
    <path d="M16 25 l-6 4 l-3 7"/><path d="M23 28 l-2 5 l-2 5"/><path d="M31 28 l3 4 l1 6"/></g>
  <path d="M38 22 Q44 18 47 15" fill="none" stroke="var(--dark)" stroke-width="3.2" stroke-linecap="round"/>
  <ellipse cx="27" cy="22" rx="16" ry="9.5" fill="var(--shell)"/>
  <path d="M13 19 Q27 9 41 19" fill="none" stroke="var(--light)" stroke-width="2.2" stroke-linecap="round" opacity=".8"/>
  <circle cx="20" cy="21" r="1.3" fill="var(--dark)"/><circle cx="26" cy="19" r="1.3" fill="var(--dark)"/>
  <g class="legs-a" fill="none" stroke="var(--shell)" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round">
    <path d="M19 29 l-5 3 l-2 6"/><path d="M26 30 l-1 4 l-1 4"/><path d="M34 29 l4 3 l2 6"/></g>
  <path d="M37 25 Q44 25 47 21" fill="none" stroke="var(--shell)" stroke-width="3.4" stroke-linecap="round"/>
  <path d="M46 23 Q54 22 56 15 Q50 17 46 19 Z" fill="var(--shell)"/>
  <path class="jaw" d="M47 18 Q52 11 57 12 Q53 15 49 19 Z" fill="var(--dark)"/>
  <line x1="36" y1="15" x2="38" y2="7" stroke="var(--dark)" stroke-width="1.8" stroke-linecap="round"/>
  <line x1="40" y1="16" x2="43" y2="8" stroke="var(--dark)" stroke-width="1.8" stroke-linecap="round"/>
  <circle cx="38" cy="6.5" r="2.6" fill="#fff"/><circle cx="43" cy="7.5" r="2.6" fill="#fff"/>
  <circle cx="39" cy="6.5" r="1.3" fill="#111"/><circle cx="44" cy="7.5" r="1.3" fill="#111"/>
  <path d="M39 24 q2 1.5 4 0" fill="none" stroke="var(--dark)" stroke-width="1.2" stroke-linecap="round"/>
</g></svg>`;
function startCrabs() {
  const track = $('#crabTrack'); if (!track) return;
  track.innerHTML = `<div class="crab" title="Pinch!">${CRAB_SVG}</div><div class="crab small" title="Pinch!">${CRAB_SVG}</div>`;
  const reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const crabs = [...track.querySelectorAll('.crab')].map((el, i) => ({ el, x: i ? 0.7 : 0.05, dir: i ? -1 : 1, speed: i ? 34 : 46, pauseUntil: 0, z: i ? 1 : 2 }));
  crabs.forEach(c => {
    c.el.style.zIndex = c.z;
    c.el.onclick = () => { c.el.classList.remove('snap'); void c.el.offsetWidth; c.el.classList.add('snap'); c.pauseUntil = performance.now() + 900; sfx('golden'); vibrate(20); setTimeout(() => c.el.classList.remove('snap'), 900); };
  });
  let last = performance.now(), started = false;
  function frame(now) {
    const W = track.clientWidth, dt = Math.min(0.05, (now - last) / 1000); last = now;
    if (!started && W) { crabs.forEach(c => (c.x *= W)); started = true; }
    const moving = pref('animations') && !reduce;
    for (const c of crabs) {
      const max = W - c.el.offsetWidth;
      if (!moving) { c.el.classList.remove('walking'); }
      else if (now < c.pauseUntil) { c.el.classList.remove('walking'); }
      else {
        c.el.classList.add('walking');
        c.x += c.dir * c.speed * dt;
        if (c.x >= max || c.x <= 0) {                       // reached an edge: stop, then turn around
          c.x = Math.max(0, Math.min(max, c.x)); c.dir *= -1;
          c.pauseUntil = now + 500 + Math.random() * 900;
          c.speed = 30 + Math.random() * 28;
        } else if (Math.random() < dt * 0.12) {             // now and then, stop for a moment
          c.pauseUntil = now + 400 + Math.random() * 1100;
          if (Math.random() < 0.3) c.dir *= -1;            // and sometimes change its mind
        }
      }
      c.el.style.transform = `translateX(${Math.max(0, Math.min(max, c.x))}px) scaleX(${c.dir})`;
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
function vibrate(p) { if (!pref('haptics')) return; try { navigator.vibrate && navigator.vibrate(p); } catch { } }
// Small synthesized sound effects (no audio files needed)
let audioCtx = null;
function sfx(kind) {
  if (!pref('sound')) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const notes = { good: [660, 880], golden: [660, 880, 1175], wrong: [180], tap: [520], end: [880, 660, 520, 440] }[kind] || [440];
    notes.forEach((f, i) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain(), t = audioCtx.currentTime + i * 0.09;
      o.type = kind === 'wrong' ? 'square' : 'triangle'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(kind === 'tap' ? 0.04 : 0.12, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + (kind === 'wrong' ? 0.25 : 0.16));
      o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t + 0.3);
    });
  } catch { }
}
function confetti(chars = ['🦀', '🎉', '⭐', '✨']) {
  if (!pref('animations')) return;
  for (let i = 0; i < 28; i++) {
    const e = document.createElement('div'); e.className = 'confetti'; e.textContent = chars[i % chars.length];
    e.style.left = Math.random() * 100 + 'vw'; e.style.animationDuration = 1.8 + Math.random() * 1.6 + 's'; e.style.animationDelay = Math.random() * .4 + 's';
    document.body.appendChild(e); setTimeout(() => e.remove(), 4000);
  }
}
function modal(html) {
  const m = document.createElement('div'); m.className = 'modal'; m.innerHTML = `<div class="card">${html}<div style="height:10px"></div><button class="btn block" data-close>Nice!</button></div>`;
  m.onclick = e => { if (e.target === m || e.target.hasAttribute('data-close')) m.remove(); };
  document.body.appendChild(m);
}
async function shareText(text, url) {
  const full = url ? `${text}\n${url}` : text;
  try { if (navigator.share) { await navigator.share({ text: full }); return; } } catch (e) { if (e.name === 'AbortError') return; }
  try { await navigator.clipboard.writeText(full); toast('Copied. Paste it anywhere!'); } catch { prompt('Copy this:', full); }
}

/* ---------- API ---------- */
async function api(path, { method = 'GET', body } = {}, retried = false) {
  const r = await fetch(path, { method, headers: { 'Content-Type': 'application/json', ...(S.token ? { Authorization: 'Bearer ' + S.token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let data = {}; try { data = await r.json(); } catch { }
  if (r.status === 401 && !path.startsWith('/api/auth') && !retried) { await signUp(); return api(path, { method, body }, true); }
  if (!r.ok) { const e = new Error(data.error || 'Something went wrong'); e.status = r.status; throw e; }
  return data;
}
async function signUp() {
  const r = await api('/api/auth/anon', { method: 'POST', body: { tz: TZ } });
  S.token = r.token; store('mc:token', r.token); S.me = r.player;
}
const post = (p, body) => api(p, { method: 'POST', body: body || {} });

/* ---------- router ---------- */
const routes = { settings: renderSettings, help: renderHelp, '': renderHome, play: renderPlay, result: renderResult, ranks: renderRanks, leagues: renderLeagues, league: renderLeague, me: renderMe, archive: renderArchive, recap: renderRecap, suggest: renderSuggest };
async function route() {
  const [name, arg] = location.hash.replace(/^#\/?/, '').split('/');
  if (name !== 'play') { stopTimer(); document.body.classList.remove('playing'); }
  document.querySelectorAll('.hdr-icons a').forEach(a => a.classList.toggle('on', a.getAttribute('href') === '#/' + name));
  document.querySelectorAll('nav.bottom a').forEach(a => a.classList.toggle('on', a.dataset.r === (name || 'home') || (a.dataset.r === 'leagues' && name === 'league') || (a.dataset.r === 'me' && ['recap', 'suggest', 'archive'].includes(name))));
  try { await (routes[name] || renderHome)(arg); }
  catch (e) { screen.innerHTML = `<div class="card center"><h2>Hmm.</h2><p>${esc(e.message)}</p><a class="btn" href="#/">Back</a></div>`; }
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);

/* ---------- home ---------- */
async function renderHome() {
  [S.me, S.today] = await Promise.all([api('/api/me'), api('/api/today')]); S.todayAt = Date.now();
  const t = S.today, me = S.me;
  let challenge = null;
  const code = store('mc:challenge');
  if (code) { try { challenge = await api('/api/challenge/' + code); if (challenge.own || challenge.attempt) { store('mc:challenge', null); challenge = challenge.own ? null : challenge; } } catch { store('mc:challenge', null); } }

  const startLabel = me.today ? (me.today.done ? 'See today’s result' : 'Resume (the clock is running!)') : 'Start ▶';
  screen.innerHTML = `
    ${challenge && !challenge.attempt ? `<div class="banner challenge">⚔️ <div><b>${esc(challenge.nickname)}</b> scored <b>${num(challenge.points)}</b> on ${challenge.isToday ? 'today’s puzzle' : prettyDate(challenge.date) + '’s puzzle'}. ${challenge.isToday && me.today?.done ? 'You already played today.' : 'Beat it!'}</div></div>` : ''}
    ${me.streakAtRisk && !me.today?.done ? `<div class="banner warn">🔥 <div>Your <b>${me.streak}-day streak</b> ${me.willUseFreeze ? 'is being kept alive by a ❄️ freeze. Play today to keep it going!' : `ends at midnight ET. Play now to keep it!`}</div></div>` : ''}
    <div class="theme"><small>${prettyDate(t.date)}</small><b>${esc(t.theme)}</b><div style="font-size:13px;opacity:.9;margin-top:4px">${t.total} words · 3 minutes · ${num(t.players)} played so far</div></div>
    <button class="btn primary" id="startBtn">${startLabel}</button>
    ${challenge && !challenge.isToday ? `<div style="height:8px"></div><button class="btn block" id="chArchive">⚔️ Take ${esc(challenge.nickname)}’s challenge</button>` : ''}
    <div style="height:14px"></div>
    <div class="card"><div class="stats">
      <div class="stat"><b>🔥 ${me.streak}</b><small>Streak</small></div>
      <div class="stat"><b>❄️ ${me.freezes}</b><small>Freezes</small></div>
      <div class="stat"><b>${me.bestStreak}</b><small>Best streak</small></div>
    </div><p style="font-size:12px;margin-top:10px">Every 7-day streak earns a ❄️ freeze (hold up to 2). A freeze saves your streak on a day you miss.</p></div>
    ${!me.played ? `<a class="list-item" href="#/help"><span>👋 <b>New here?</b> See how to play</span><span class="muted">›</span></a>` : ''}
    ${S.installEvt ? `<button class="btn block ghost" id="installBtn">📲 Add MELCRABS to your home screen</button>` : ''}`;

  $('#startBtn').onclick = () => startGame({ mode: 'daily', challenge: challenge && challenge.isToday ? challenge.code : undefined });
  if ($('#chArchive')) $('#chArchive').onclick = () => startGame({ challenge: challenge.code });
  if ($('#installBtn')) $('#installBtn').onclick = async () => { S.installEvt.prompt(); const c = await S.installEvt.userChoice; if (c.outcome === 'accepted') post('/api/event', { type: 'install' }); S.installEvt = null; route(); };
}

/* ---------- help: how to play + more ways to play ---------- */
async function renderHelp() {
  if (!S.today) { S.today = await api('/api/today'); S.todayAt = Date.now(); }
  const t = S.today;
  const week = [1, 2, 3, 4, 5, 6, 0].map(d => `<tr><td class="muted">${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d]}</td><td>${esc(t.themes[d])}${d === t.weekday ? ' <span class="pill">today</span>' : ''}</td></tr>`).join('');
  screen.innerHTML = `
    <div class="card"><h2>How to play</h2>
      <ul class="rules">
        <li>Unscramble <b>${t.total} words</b> in <b>3 minutes</b>. The clock starts when you press Start.</li>
        <li>Words are ${t.minLen}–${t.maxLen} letters. The next one appears as soon as you solve one, and each has a category hint.</li>
        <li>Tap the tiles in order (or type). Tap a filled slot or ⌫ to undo, 🔀 to shuffle.</li>
        <li><b>Points:</b> 10 per letter, a speed bonus for fast solves, and a <b>combo</b> multiplier (up to ×3) for solving in a row.</li>
        <li><b>⭐ Golden crab:</b> one word a day is worth double.</li>
        <li><b>Pass</b> sends a word to the back of the line. <b>Hint</b> reveals a letter but costs 10 seconds. Both reset your combo.</li>
        <li>Solve all ${t.total} for a <b>Clean Sweep</b> bonus, then face the <b>👑 boss word</b> for triple points.</li>
        <li>When time runs out you’ll see the answers to the words you reached. Words you didn’t get to stay hidden.</li>
        <li>Everyone gets the same words, and you get one try per day. Every 7-day streak earns a ❄️ freeze.</li>
      </ul></div>
    <div class="card"><h2>Daily themes</h2><table>${week}</table></div>
    <div class="card"><h2>More ways to play</h2>
      <div class="row2"><button class="btn" id="practiceBtn">🏋️ Practice</button><a class="btn" href="#/archive">📚 Past puzzles</a></div>
      <p style="font-size:12px">Practice and past puzzles are unlimited and don’t affect your streak or the daily leaderboard.</p></div>
    <div class="card"><h2>Play with friends</h2>
      <div class="row2"><a class="btn" href="#/leagues">🫂 Leagues</a><a class="btn" href="#/suggest">✍️ Suggest a word</a></div>
      <p style="font-size:12px">After a game, tap ⚔️ Challenge to send a friend your score to beat.</p></div>`;
  $('#practiceBtn').onclick = () => startGame({ mode: 'practice' });
}

async function startGame(opts) {
  if (S.busy) return; S.busy = true;
  try {
    const st = await post('/api/game/start', opts);
    if (opts.challenge) store('mc:challenge', null);
    S.game = st; store('mc:session', st.id);
    location.hash = st.status === 'done' ? '#/result/' + st.id : '#/play';
  } catch (e) { toast(e.message); } finally { S.busy = false; }
}

/* ---------- play ---------- */
async function renderPlay() {
  if (!S.game || S.game.status !== 'playing') {
    const id = store('mc:session');
    if (!id) { location.hash = '#/'; return; }
    try { S.game = await api('/api/game/' + id); } catch { location.hash = '#/'; return; }
    if (S.game.status === 'done') { location.hash = '#/result/' + S.game.id; return; }
  }
  document.body.classList.add('playing');
  const g = S.game;
  screen.innerHTML = `
    <div class="hud"><div class="timer" id="timer">3:00</div>
      <div class="score"><b id="pts">0</b> <span class="muted" style="font-size:12px">pts</span><div class="combo" id="combo"></div></div></div>
    <div class="bar"><i id="barFill" style="width:100%"></i></div>
    <div class="dots" id="dots"></div>
    <div class="card clueCard" id="clue">
      <div class="cat" id="cat"></div>
      <div class="tag" id="tag"></div>
      <div class="rowT" id="slots"></div>
      <div class="rowT" id="tiles" style="margin-top:20px"></div>
      <div class="credit" id="credit"></div>
      <div class="controls">
        <button class="btn" id="undoBtn">⌫<small>Undo</small></button>
        <button class="btn" id="mixBtn">🔀<small>Shuffle</small></button>
        <button class="btn" id="hintBtn">💡<small>Hint −${g.hintCost / 1000}s</small></button>
        <button class="btn" id="passBtn">➜<small id="passLbl">Pass</small></button>
      </div>
    </div>
    <p class="center muted" style="font-size:12px">${g.mode === 'daily' ? `Daily #${g.no} · ${esc(g.theme || '')}` : g.mode === 'archive' ? `Past puzzle #${g.no} (doesn’t count for streaks)` : 'Practice (doesn’t count for streaks)'} · Typing works too</p>`;
  $('#undoBtn').onclick = undo; $('#mixBtn').onclick = mix; $('#hintBtn').onclick = hint; $('#passBtn').onclick = pass;
  setupClue(); startTimer();
}

function setupClue() {
  const g = S.game, c = g.current;
  const tiles = [...c.scrambled], picked = [];
  for (const ch of c.hint) { const k = tiles.findIndex((t, i) => t === ch && !picked.includes(i)); if (k >= 0) picked.push(k); }
  S.cur = { tiles, picked, locked: picked.length, len: c.length };
  $('#cat').textContent = c.category;
  const card = $('#clue');
  card.classList.toggle('golden', c.golden); card.classList.toggle('bossy', c.boss); card.classList.remove('win');
  $('#tag').className = 'tag ' + (c.golden ? 'golden' : c.boss ? 'boss' : '');
  $('#tag').textContent = c.golden ? '⭐ GOLDEN CRAB · DOUBLE POINTS' : c.boss ? '👑 BOSS WORD · TRIPLE POINTS' : '';
  $('#credit').textContent = c.credit ? `Clue by @${c.credit}` : '';
  $('#passLbl').textContent = c.boss ? 'Skip boss' : 'Pass';
  draw(); drawHud();
}
function draw() {
  const c = S.cur;
  $('#slots').innerHTML = Array.from({ length: c.len }, (_, k) => {
    const t = c.picked[k]; const cls = k < c.locked ? 'hinted' : t !== undefined ? 'filled' : '';
    return `<div class="slot ${cls}">${t !== undefined ? c.tiles[t] : ''}</div>`;
  }).join('');
  $('#tiles').innerHTML = c.tiles.map((ch, k) => `<button class="tile ${c.picked.includes(k) ? 'used' : ''}" data-k="${k}" aria-label="${ch}">${ch}</button>`).join('');
  $('#tiles').querySelectorAll('.tile').forEach(b => (b.onclick = () => pick(+b.dataset.k)));
  $('#slots').onclick = undo;
  $('#passBtn').disabled = !S.game.current.boss && S.game.queueLength < 2;
  $('#hintBtn').disabled = c.locked >= c.len - 1;
}
function drawHud() {
  const g = S.game;
  $('#pts').textContent = num(g.points);
  const nextMult = Math.min(3, 1 + 0.25 * g.combo);
  $('#combo').textContent = g.combo >= 1 ? `🔥 ${g.combo} combo · next ×${nextMult}` : '';
  const curKey = g.current?.key;
  $('#dots').innerHTML = g.results.map((r, i) => {
    const showGold = i === g.goldenIndex && (r === 'solved' || curKey === i);
    return `<div class="dot ${r === 'solved' ? 'ok' : ''} ${showGold ? 'gold' : ''} ${i === curKey ? 'cur' : ''}">${showGold && r !== 'solved' ? '⭐' : ''}</div>`;
  }).join('') + `<div class="dot boss ${curKey === 'boss' ? 'cur' : ''}" title="Boss word">${curKey === 'boss' ? '👑' : ''}</div>`;
}
function pick(k) {
  const c = S.cur;
  if (S.busy || c.picked.includes(k) || c.picked.length >= c.len) return;
  c.picked.push(k); sfx('tap'); draw();
  if (c.picked.length === c.len) submit();
}
function undo() { const c = S.cur; if (S.busy || c.picked.length <= c.locked) return; c.picked.pop(); draw(); }
function mix() {
  const c = S.cur; if (S.busy) return;
  const lockedLetters = c.picked.slice(0, c.locked).map(i => c.tiles[i]);
  for (let i = c.tiles.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [c.tiles[i], c.tiles[j]] = [c.tiles[j], c.tiles[i]]; }
  c.picked = [];
  for (const ch of lockedLetters) { const k = c.tiles.findIndex((t, i) => t === ch && !c.picked.includes(i)); c.picked.push(k); }
  draw();
}
async function submit() {
  const c = S.cur; S.busy = true;
  const guess = c.picked.map(i => c.tiles[i]).join('');
  try {
    const r = await post(`/api/game/${S.game.id}/guess`, { guess });
    if (r.expired) { applyState(r.state); return; }
    if (r.correct) {
      $('#clue').classList.add('win'); vibrate(30); sfx(r.golden || r.boss ? 'golden' : 'good');
      popText(`+${r.points}` + (r.golden ? ' ⭐' : '') + (r.boss ? ' 👑' : ''));
      if (r.combo >= 3) setTimeout(() => toast(`🔥 ${r.combo} in a row! ×${r.multiplier}`, 1000), 150);
      if (r.perfectBonus) { setTimeout(() => { popText(`CLEAN SWEEP +${r.perfectBonus}`); confetti(); }, 450); if (r.state.status === 'playing') setTimeout(() => toast('👑 Boss word! Solve it for triple points', 2400), 900); }
      setTimeout(() => { S.busy = false; applyState(r.state); }, r.perfectBonus ? 1200 : 420);
    } else {
      vibrate([20, 40, 20]); sfx('wrong');
      if (r.realWord) toast(`Real word, but not the ${S.game.current.category.toLowerCase()} we’re after!`);
      const el = $('#slots'); el.classList.add('shake');
      setTimeout(() => { el.classList.remove('shake'); c.picked = c.picked.slice(0, c.locked); S.busy = false; draw(); }, 380);
    }
  } catch (e) { S.busy = false; c.picked = c.picked.slice(0, c.locked); draw(); toast(e.message); }
}
function popText(t) { const p = document.createElement('div'); p.className = 'pop'; p.textContent = t; $('#clue').appendChild(p); setTimeout(() => p.remove(), 950); }
async function pass() {
  if (S.busy) return; S.busy = true;
  try { const r = await post(`/api/game/${S.game.id}/pass`); S.busy = false; applyState(r.state); } catch (e) { S.busy = false; toast(e.message); }
}
async function hint() {
  if (S.busy) return; S.busy = true;
  try { const r = await post(`/api/game/${S.game.id}/hint`); S.busy = false; toast(`💡 −${S.game.hintCost / 1000} seconds`, 900); applyState(r.state); } catch (e) { S.busy = false; toast(e.message); }
}
function applyState(st) {
  const sameClue = S.game?.current && st.current && S.game.current.key === st.current.key && S.game.current.hint === st.current.hint;
  S.game = st; S.offset = st.serverNow - Date.now();
  if (st.status === 'done') { stopTimer(); location.hash = '#/result/' + st.id; return; }
  if (sameClue) { drawHud(); draw(); } else setupClue();
}
function remaining() { return S.game.deadline - (Date.now() + S.offset); }
function startTimer() {
  stopTimer(); S.finishing = false; S.offset = S.game.serverNow - Date.now();
  const tick = async () => {
    const left = remaining(); const t = $('#timer'); if (!t) return;
    t.textContent = fmt(left); t.classList.toggle('low', left <= 30000);
    $('#barFill').style.width = Math.max(0, 100 * left / S.game.timeLimit) + '%';
    if (left <= 0 && !S.finishing) {
      S.finishing = true;
      try { const r = await post(`/api/game/${S.game.id}/finish`); applyState(r.state); }
      catch { setTimeout(() => (S.finishing = false), 800); }
    }
  };
  tick(); S.timer = setInterval(tick, 200);
}
function stopTimer() { if (S.timer) clearInterval(S.timer); S.timer = null; }
document.addEventListener('keydown', e => {
  if (!document.body.classList.contains('playing') || !S.cur || S.busy || e.metaKey || e.ctrlKey) return;
  if (e.key === 'Backspace') { e.preventDefault(); undo(); return; }
  if (e.key === ' ') { e.preventDefault(); mix(); return; }
  const L = e.key.toUpperCase();
  if (/^[A-Z]$/.test(L)) { const k = S.cur.tiles.findIndex((ch, i) => ch === L && !S.cur.picked.includes(i)); if (k >= 0) pick(k); }
});
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && document.body.classList.contains('playing') && S.game) {
    try { applyState(await api('/api/game/' + S.game.id)); } catch { }
  }
});

/* ---------- results ---------- */
function squares(sum) {
  return sum.clues.map(c => (c.result === 'solved' ? (c.golden ? '🌟' : '🟩') : c.result === 'unseen' ? '⬜' : '⬛')).join('') + (sum.boss ? (sum.boss.result === 'solved' ? '👑' : '💀') : '');
}
function wordsTable(sum) {
  const rows = sum.clues.filter(c => c.result !== 'unseen').map(c => `<tr><td class="${c.result === 'solved' ? 'good' : 'bad'}">${c.result === 'solved' ? '✓' : '✗'}</td><td class="c">${esc(c.category)}${c.golden ? ' ⭐' : ''}${c.credit ? `<br><span style="font-size:9px">by @${esc(c.credit)}</span>` : ''}</td><td class="s">${c.scrambled}</td><td class="w">${c.word}</td><td class="n muted">${c.points ? '+' + c.points : ''}</td></tr>`);
  if (sum.boss) rows.push(`<tr><td class="${sum.boss.result === 'solved' ? 'good' : 'bad'}">👑</td><td class="c">${esc(sum.boss.category)} · BOSS</td><td class="s">${sum.boss.scrambled}</td><td class="w">${sum.boss.word}</td><td class="n muted">${sum.boss.points ? '+' + sum.boss.points : ''}</td></tr>`);
  return `<table>${rows.join('')}</table>`;
}
async function renderResult(id) {
  const st = S.game && S.game.id === id && S.game.status === 'done' && S.game.summary ? S.game : await api('/api/game/' + id);
  if (st.status !== 'done') { S.game = st; location.hash = '#/play'; return; }
  if (!S.today) { S.today = await api('/api/today'); S.todayAt = Date.now(); }
  if (!S.me) S.me = await api('/api/me');
  const sum = st.summary;
  const title = st.mode === 'daily' ? `Daily #${st.no} · ${esc(st.theme)}` : st.mode === 'archive' ? `Past puzzle #${st.no}` : 'Practice round';
  const msg = sum.perfect && sum.boss?.result === 'solved' ? 'Legendary! Boss defeated 👑' : sum.perfect ? 'Clean sweep! 🧹' : sum.solved >= sum.total * .75 ? 'Crabulous! 🦀' : sum.solved >= sum.total / 2 ? 'Nice work!' : sum.solved ? 'Good effort!' : st.mode === 'daily' ? 'Tough one. Tomorrow’s a new scramble!' : 'Tough one. Try another round!';
  const ch = sum.challenge;
  const unseen = sum.clues.filter(c => c.result === 'unseen').length;
  screen.innerHTML = `
    ${ch ? `<div class="banner challenge">⚔️ <div>${ch.won ? `<b>You beat ${esc(ch.nickname)}!</b>` : `<b>${esc(ch.nickname)} wins this one.</b>`} ${num(sum.points)} vs ${num(ch.points)}</div></div>` : ''}
    <div class="card center">
      <p style="margin:0">${title}</p>
      <div class="big" id="bigPts">0<small> pts</small></div>
      ${st.mode === 'daily' && sum.rank ? `<p style="margin:0"><b style="color:var(--ink)">#${sum.rank}</b> of ${num(sum.players)} today${sum.players > 1 ? ` · better than <b style="color:var(--ink)">${sum.percentile}%</b> of players` : ''}</p>` : ''}
      <div class="squares">${squares(sum)}</div>
      <p><b style="color:var(--ink)">${msg}</b><br>${sum.solved}/${sum.total} words · ${fmt(sum.timeMs)} · best combo ${sum.maxCombo}${sum.hints ? ` · ${sum.hints} hint${sum.hints > 1 ? 's' : ''}` : ''}${sum.passes ? ` · ${sum.passes} pass${sum.passes > 1 ? 'es' : ''}` : ''}${sum.perfectBonus ? `<br>Clean Sweep bonus +${sum.perfectBonus}` : ''}</p>
      <div class="row2" style="margin-top:10px">
        <button class="btn primary" id="shareBtn" style="font-size:16px">Share</button>
        ${st.date ? `<button class="btn" id="chBtn" style="font-size:15px">⚔️ Challenge</button>` : ''}
      </div>
    </div>
    ${sum.streak ? `<div class="card center"><div class="stats" style="grid-template-columns:1fr 1fr"><div class="stat"><b>🔥 ${sum.streak.streak}</b><small>Day streak</small></div><div class="stat"><b>❄️ ${sum.streak.freezes}</b><small>Freezes</small></div></div>
      ${sum.streak.earnedFreeze ? '<p>❄️ <b style="color:var(--ink)">You earned a streak freeze!</b> It will save your streak if you miss a day.</p>' : ''}
      ${sum.streak.frozeDays ? `<p>❄️ A freeze covered ${sum.streak.frozeDays} missed day${sum.streak.frozeDays > 1 ? 's' : ''}. Streak saved!</p>` : ''}
      ${st.mode === 'daily' ? `<p style="margin-bottom:0">Next puzzle in <b style="color:var(--ink)" id="next"></b> · Tomorrow: ${esc(S.today.themes[(S.today.weekday + 1) % 7])}</p>` : ''}</div>` : ''}
    ${st.mode === 'daily' ? `<div class="card"><h2>Today’s top crabs</h2><div id="top5"><p class="muted">Loading…</p></div><a class="btn block small" href="#/ranks" style="margin-top:8px">Full leaderboard</a></div>` : ''}
    <div class="card"><h2>${st.mode === 'daily' ? 'Today’s words' : 'The words'}</h2>${wordsTable(sum)}${unseen ? `<p style="font-size:12px;margin-bottom:0">⬜ ${unseen} word${unseen > 1 ? 's' : ''} you didn’t reach stay${unseen > 1 ? '' : 's'} hidden.</p>` : ''}</div>
    <div class="row2"><button class="btn" id="againBtn">🏋️ Practice round</button><a class="btn" href="#/archive">📚 Past puzzles</a></div>`;

  // count-up animation
  const el = $('#bigPts'), target = sum.points, t0 = performance.now();
  const step = now => { const p = Math.min(1, (now - t0) / 900); el.innerHTML = num(Math.round(target * (1 - Math.pow(1 - p, 3)))) + '<small> pts</small>'; if (p < 1) requestAnimationFrame(step); };
  requestAnimationFrame(step);

  const shownKey = 'mc:celebrated:' + st.id;
  if (!store(shownKey)) {
    store(shownKey, '1');
    sfx('end');
    if (sum.perfect || ch?.won) confetti();
    if (sum.newBadges?.length) setTimeout(() => modal(`<h2>New badge${sum.newBadges.length > 1 ? 's' : ''}!</h2><div class="badges" style="grid-template-columns:repeat(${Math.min(3, sum.newBadges.length)},1fr)">${sum.newBadges.map(b => `<div class="badge"><i>${b.icon}</i><b>${esc(b.name)}</b><small>${esc(b.desc)}</small></div>`).join('')}</div>`), 700);
  }

  $('#shareBtn').onclick = async () => {
    try {
      const r = await post('/api/share', { sessionId: st.id });
      if (r.newBadge) toast('📣 Badge unlocked: Town Crier');
      const head = st.mode === 'daily' ? `MELCRABS #${st.no} 🦀` : st.mode === 'archive' ? `MELCRABS #${st.no} (archive) 🦀` : 'MELCRABS practice 🦀';
      await shareText(`${head} ${num(sum.points)} pts\n${sum.solved}/${sum.total} in ${fmt(sum.timeMs)}${sum.maxCombo >= 3 ? ` · 🔥${sum.maxCombo} combo` : ''}${st.mode === 'daily' && sum.percentile != null && sum.players > 1 ? ` · top ${100 - sum.percentile}%` : ''}\n${squares(sum)}`, r.url);
    } catch (e) { toast(e.message); }
  };
  if ($('#chBtn')) $('#chBtn').onclick = async () => {
    try { const r = await post('/api/challenge', { sessionId: st.id }); await shareText(`⚔️ I scored ${num(sum.points)} on MELCRABS #${st.no}. Think you can beat me? 3 minutes, 12 words.`, r.url); } catch (e) { toast(e.message); }
  };
  $('#againBtn').onclick = () => startGame({ mode: 'practice' });
  if ($('#next')) {
    let s = S.today.nextPuzzleIn - Math.floor((Date.now() - S.todayAt) / 1000);
    const upd = () => { const e = $('#next'); if (!e) { clearInterval(iv); return; } e.textContent = fmtLong(Math.max(0, s--)); if (s < 0) { clearInterval(iv); location.hash = '#/'; } };
    const iv = setInterval(upd, 1000); upd();
  }
  if ($('#top5')) api('/api/leaderboard').then(lb => { $('#top5').innerHTML = boardTable(lb.list.slice(0, 5)); }).catch(() => { });
}

/* ---------- ranks ---------- */
function boardTable(list, showGames) {
  if (!list.length) return '<p class="muted">No scores yet. Be the first!</p>';
  return `<table class="lb">${list.map(r => `<tr class="${r.me ? 'me' : ''}"><td class="r">${r.rank <= 3 ? ['🥇', '🥈', '🥉'][r.rank - 1] : r.rank}</td><td><b>${esc(r.nickname)}</b>${r.streak >= 3 ? ` <span class="muted" style="font-size:12px">🔥${r.streak}</span>` : ''}</td><td class="n muted">${showGames ? r.games + 'd' : r.solved + '/' + r.total}</td><td class="n"><b>${num(r.points)}</b></td></tr>`).join('')}</table>`;
}
async function renderRanks() {
  const leagues = await api('/api/leagues');
  const sel = store('mc:rankScope') || 'global', per = store('mc:rankPeriod') || 'day';
  screen.innerHTML = `<h2>Leaderboard</h2>
    <div class="tabs"><button data-p="day" class="${per === 'day' ? 'on' : ''}">Today</button><button data-p="week" class="${per === 'week' ? 'on' : ''}">Last 7 days</button></div>
    <select id="scope"><option value="global">🌍 Everyone</option>${leagues.map(l => `<option value="${l.id}" ${String(l.id) === sel ? 'selected' : ''}>🫂 ${esc(l.name)}</option>`).join('')}</select>
    <div class="card" style="margin-top:12px" id="board"><p class="muted">Loading…</p></div>
    ${leagues.length ? '' : '<p class="center">Compete with friends: <a href="#/leagues">create a league</a></p>'}`;
  const load = async () => {
    const scope = $('#scope').value, period = store('mc:rankPeriod') || 'day';
    store('mc:rankScope', scope);
    const lb = await api(`/api/leaderboard?period=${period}${scope !== 'global' ? '&league=' + scope : ''}`);
    $('#board').innerHTML = (lb.rank ? `<p style="margin-top:0">You’re <b style="color:var(--ink)">#${lb.rank}</b> of ${num(lb.players)}${lb.percentile != null && lb.players > 1 ? ` · better than ${lb.percentile}%` : ''}</p>` : `<p style="margin-top:0">${period === 'day' ? 'Play today’s puzzle to get on the board.' : ''}</p>`) + boardTable(lb.list, period === 'week');
  };
  if (![...$('#scope').options].some(o => o.value === sel)) $('#scope').value = 'global';
  $('#scope').onchange = load;
  screen.querySelectorAll('.tabs button').forEach(b => (b.onclick = () => { store('mc:rankPeriod', b.dataset.p); renderRanks(); }));
  await load();
}

/* ---------- leagues ---------- */
async function renderLeagues() {
  const leagues = await api('/api/leagues');
  screen.innerHTML = `<h2>Leagues</h2><p>Private leaderboards for friends, family or coworkers. Share the code and compete every day.</p>
    ${leagues.map(l => `<a class="list-item" href="#/league/${l.id}"><span><b>${esc(l.name)}</b><br><span class="muted" style="font-size:12px">${l.members} member${l.members > 1 ? 's' : ''} · code <span class="code">${l.code}</span></span></span><span class="muted">›</span></a>`).join('') || ''}
    <div class="card"><h2>Create a league</h2><input id="lname" maxlength="30" placeholder="e.g. Office Crabs"><div style="height:8px"></div><button class="btn block" id="createBtn">Create</button></div>
    <div class="card"><h2>Join with a code</h2><input id="lcode" maxlength="8" placeholder="ABC123" style="text-transform:uppercase"><div style="height:8px"></div><button class="btn block" id="joinBtn">Join</button></div>`;
  $('#createBtn').onclick = async () => { try { const r = await post('/api/leagues', { name: $('#lname').value }); if (r.newBadge) toast('🫂 Badge unlocked: Pod Member'); location.hash = '#/league/' + r.id; } catch (e) { toast(e.message); } };
  $('#joinBtn').onclick = async () => { try { const r = await post('/api/leagues/join', { code: $('#lcode').value }); if (r.newBadge) toast('🫂 Badge unlocked: Pod Member'); location.hash = '#/league/' + r.id; } catch (e) { toast(e.message); } };
}
async function renderLeague(id) {
  const leagues = await api('/api/leagues'); const l = leagues.find(x => String(x.id) === String(id));
  if (!l) { location.hash = '#/leagues'; return; }
  const per = store('mc:lgPeriod') || 'day';
  const lb = await api(`/api/leaderboard?league=${l.id}&period=${per}`);
  screen.innerHTML = `<a href="#/leagues" class="muted" style="text-decoration:none">‹ Leagues</a>
    <h2 style="margin-top:8px">🫂 ${esc(l.name)}</h2>
    <div class="card"><p style="margin-top:0">Invite code <span class="code" style="color:var(--ink);font-size:18px">${l.code}</span></p><button class="btn block" id="inviteBtn">Invite friends</button></div>
    <div class="tabs"><button data-p="day" class="${per === 'day' ? 'on' : ''}">Today</button><button data-p="week" class="${per === 'week' ? 'on' : ''}">Last 7 days</button></div>
    <div class="card">${boardTable(lb.list, per === 'week')}</div>
    <button class="btn block ghost small" id="leaveBtn">Leave league</button>`;
  screen.querySelectorAll('.tabs button').forEach(b => (b.onclick = () => { store('mc:lgPeriod', b.dataset.p); renderLeague(id); }));
  $('#inviteBtn').onclick = () => shareText(`Join my MELCRABS league “${l.name}” 🦀 Daily word scramble, 3 minutes. Code: ${l.code}`, `${location.origin}/?league=${l.code}`);
  $('#leaveBtn').onclick = async () => { if (confirm(`Leave ${l.name}?`)) { await post(`/api/leagues/${l.id}/leave`); location.hash = '#/leagues'; } };
}

/* ---------- me ---------- */
async function renderMe() {
  const [me, hist] = await Promise.all([api('/api/me'), api('/api/me/history')]); S.me = me;
  const earned = me.badges.filter(b => b.earned).length;
  screen.innerHTML = `
    <div class="card" style="display:flex;justify-content:space-between;align-items:center"><h2 style="margin:0">👤 ${esc(me.nickname)}</h2><a class="btn small" href="#/settings">⚙️ Settings</a></div>
    <div class="card"><div class="stats">
      <div class="stat"><b>${me.played}</b><small>Dailies</small></div><div class="stat"><b>🔥 ${me.streak}</b><small>Streak</small></div><div class="stat"><b>${me.bestStreak}</b><small>Best</small></div>
      <div class="stat"><b>${num(me.totalPoints)}</b><small>Points</small></div><div class="stat"><b>🌟 ${me.goldenCount}</b><small>Golden</small></div><div class="stat"><b>👑 ${me.bossCount}</b><small>Bosses</small></div>
    </div></div>
    <div class="card"><h2>Your recap</h2><div class="row2"><a class="btn" href="#/recap/week">This week</a><a class="btn" href="#/recap/month">This month</a></div></div>
    <div class="card"><h2>Past week</h2>${hist.length ? hist.map(h => `<details><summary><span><b>#${h.no}</b> <span class="muted">${prettyDate(h.date)}</span></span><span>${h.solved}/${h.total} · <b>${num(h.points)}</b></span></summary>
      <div class="squares" style="font-size:15px;margin:10px 0 6px">${squares(h.summary)}</div>${wordsTable(h.summary)}</details>`).join('') : '<p>Your daily games from the last 7 days will show here.</p>'}
      <a class="btn block small" href="#/archive" style="margin-top:6px">📚 Play past puzzles</a></div>
    <div class="card"><h2>Badges <span class="muted" style="font-size:14px">${earned}/${me.badges.length}</span></h2><div class="badges">${me.badges.map(b => `<div class="badge ${b.earned ? '' : 'locked'}"><i>${b.icon}</i><b>${esc(b.name)}</b><small>${esc(b.desc)}</small></div>`).join('')}</div></div>
    <div class="card"><h2>✍️ Suggest a word</h2><p>Get your word into the daily puzzle with credit.</p><a class="btn block" href="#/suggest">Suggest a clue</a></div>`;
}
function hourLabel(h) { return `${(h % 12) || 12}${h < 12 ? 'am' : 'pm'}`; }

async function renderSettings() {
  const me = S.me = await api('/api/me');
  const r = me.reminders;
  const hours = Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${!r.auto && r.hour === h ? 'selected' : ''}>${hourLabel(h)}</option>`).join('');
  screen.innerHTML = `
    <h2>⚙️ Settings</h2>
    <div class="card"><h3 style="margin-top:0">Profile</h3>
      <label>Nickname (shown on leaderboards)</label>
      <div class="row2"><input id="nick" value="${esc(me.nickname)}" maxlength="16"><button class="btn" id="nickBtn" style="flex:0 0 auto">Save</button></div></div>

    <div class="card"><h3 style="margin-top:0">🔔 Never miss a day</h3>
      <div class="switch"><span><b>Daily reminder</b><small>A nudge when today’s puzzle is waiting</small></span><input type="checkbox" id="remOn" ${r.enabled ? 'checked' : ''}></div>
      <div class="switch"><span><b>Remind me at</b><small>${r.auto ? `Automatic: around when you usually play (now ${hourLabel(r.hour)})` : 'A fixed time each day'}</small></span>
        <select id="remHour" ${r.enabled ? '' : 'disabled'}><option value="auto" ${r.auto ? 'selected' : ''}>Automatic</option>${hours}</select></div>
      <div class="switch"><span><b>Streak warning</b><small>A heads-up a few hours before your streak would end</small></span><input type="checkbox" id="riskOn" ${r.riskAlerts ? 'checked' : ''} ${r.enabled ? '' : 'disabled'}></div>
      ${r.emailAvailable ? `<label>Email reminders (optional)</label><div class="row2"><input id="email" type="email" placeholder="you@example.com" value="${esc(r.email)}"><button class="btn" id="emailBtn" style="flex:0 0 auto">Save</button></div>` : ''}
    </div>

    <div class="card"><h3 style="margin-top:0">Game</h3>
      <div class="switch"><span><b>Sound effects</b><small>Little chirps when you tap and solve</small></span><input type="checkbox" id="pSound" ${pref('sound') ? 'checked' : ''}></div>
      <div class="switch"><span><b>Vibration</b><small>On phones that support it</small></span><input type="checkbox" id="pHaptics" ${pref('haptics') ? 'checked' : ''}></div>
      <div class="switch"><span><b>Animations</b><small>The walking crabs and confetti</small></span><input type="checkbox" id="pAnim" ${pref('animations') ? 'checked' : ''}></div>
    </div>

    <div class="card"><h3 style="margin-top:0">🔑 Account</h3><p>Use this recovery code to keep your streak on another device. Keep it private.</p>
      <div class="row2"><button class="btn" id="showCode">Show code</button><button class="btn" id="copyCode">Copy</button></div>
      <p class="code" id="codeOut" style="word-break:break-all;color:var(--ink)"></p>
      <label>Have a code from another device?</label><div class="row2"><input id="restore" placeholder="Paste recovery code"><button class="btn" id="restoreBtn" style="flex:0 0 auto">Restore</button></div></div>`;

  $('#nickBtn').onclick = async () => { try { S.me = await api('/api/me', { method: 'PATCH', body: { nickname: $('#nick').value } }); toast('Saved'); } catch (e) { toast(e.message); } };
  $('#remOn').onchange = async e => {
    if (e.target.checked) await enableReminders(); else await post('/api/reminders', { enabled: false });
    renderSettings();
  };
  $('#remHour').onchange = async e => { try { await post('/api/reminders', { hour: e.target.value === 'auto' ? 'auto' : +e.target.value, tz: TZ }); toast('Saved'); renderSettings(); } catch (err) { toast(err.message); } };
  $('#riskOn').onchange = async e => { await post('/api/reminders', { riskAlerts: e.target.checked }); toast('Saved'); };
  if ($('#emailBtn')) $('#emailBtn').onclick = async () => { try { await post('/api/reminders', { email: $('#email').value, enabled: true, tz: TZ }); toast('Email reminders on'); renderSettings(); } catch (e) { toast(e.message); } };
  $('#pSound').onchange = e => { setPref('sound', e.target.checked); if (e.target.checked) sfx('good'); };
  $('#pHaptics').onchange = e => { setPref('haptics', e.target.checked); vibrate(30); };
  $('#pAnim').onchange = e => setPref('animations', e.target.checked);
  $('#showCode').onclick = () => ($('#codeOut').textContent = me.recoveryCode);
  $('#copyCode').onclick = async () => { try { await navigator.clipboard.writeText(me.recoveryCode); toast('Copied'); } catch { $('#codeOut').textContent = me.recoveryCode; } };
  $('#restoreBtn').onclick = async () => {
    try { const r2 = await post('/api/auth/restore', { code: $('#restore').value.trim() }); S.token = r2.token; store('mc:token', r2.token); toast('Welcome back, ' + r2.player.nickname); location.hash = '#/'; }
    catch (e) { toast(e.message); }
  };
}

async function enableReminders() {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      if (S.me?.reminders.emailAvailable) { toast('Notifications aren’t supported in this browser. Add an email below instead.'); }
      else toast('This browser doesn’t support notifications. Try adding MELCRABS to your home screen.');
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { toast('Notifications are blocked in your browser settings'); return; }
    const reg = await navigator.serviceWorker.ready;
    const { key } = await api('/api/push/key');
    if (!key) { toast('Reminders aren’t switched on for this site yet.'); return; }
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) });
    S.me = await post('/api/reminders', { enabled: true, subscription: sub.toJSON(), tz: TZ });
    toast('🔔 Reminders on');
  } catch (e) { toast('Couldn’t turn on reminders: ' + e.message); }
}
function b64ToBytes(b64) { const pad = '='.repeat((4 - b64.length % 4) % 4); const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from([...raw].map(c => c.charCodeAt(0))); }

/* ---------- recap ---------- */
async function renderRecap(period = 'week') {
  const r = await api('/api/me/recap?period=' + (period === 'month' ? 'month' : 'week'));
  const max = Math.max(1, ...r.byDay.map(d => d.points));
  const label = period === 'month' ? 'month' : 'week';
  screen.innerHTML = `<a href="#/me" class="muted" style="text-decoration:none">‹ Me</a>
    <div class="theme" style="margin-top:10px"><small>Your ${label} in MELCRABS</small><b>${esc(r.nickname)}</b><div style="font-size:13px">${prettyDate(r.from)} – ${prettyDate(r.to)}</div></div>
    <div class="card"><div class="stats">
      <div class="stat"><b>${r.dailies}</b><small>Dailies</small></div><div class="stat"><b>${num(r.points)}</b><small>Points</small></div><div class="stat"><b>${r.wordsSolved}</b><small>Words solved</small></div>
      <div class="stat"><b>🧹 ${r.perfects}</b><small>Clean sweeps</small></div><div class="stat"><b>👑 ${r.bosses}</b><small>Bosses</small></div><div class="stat"><b>🔥 ${r.streak}</b><small>Streak</small></div>
    </div>
    ${r.byDay.length ? `<h3>Points by day</h3><div class="chart">${r.byDay.map(d => `<div title="${d.date}: ${d.points}" style="height:${Math.round(100 * d.points / max)}%"></div>`).join('')}</div>` : ''}
    <table>
      ${r.favoriteCategory ? `<tr><td class="muted">Favorite category</td><td class="n"><b>${esc(r.favoriteCategory.category)}</b> (${r.favoriteCategory.count})</td></tr>` : ''}
      ${r.fastest ? `<tr><td class="muted">Fastest solve</td><td class="n"><b>${r.fastest.word}</b> in ${(r.fastest.ms / 1000).toFixed(1)}s</td></tr>` : ''}
      ${r.avgSolveMs ? `<tr><td class="muted">Average solve</td><td class="n"><b>${(r.avgSolveMs / 1000).toFixed(1)}s</b></td></tr>` : ''}
      ${r.bestDay ? `<tr><td class="muted">Best day</td><td class="n"><b>#${r.bestDay.no}</b> · ${num(r.bestDay.points)} pts</td></tr>` : ''}
      ${r.dailyTotal ? `<tr><td class="muted">Daily accuracy</td><td class="n"><b>${Math.round(100 * r.dailyWords / r.dailyTotal)}%</b></td></tr>` : ''}
    </table></div>
    <button class="btn primary" id="shareRecap">Share my ${label}</button>`;
  $('#shareRecap').onclick = () => { post('/api/event', { type: 'recap_share' }).catch(() => { }); shareText(`My MELCRABS ${label} 🦀\n${r.dailies} dailies · ${num(r.points)} pts · ${r.wordsSolved} words\n🔥 ${r.streak}-day streak${r.favoriteCategory ? ` · fave: ${r.favoriteCategory.category}` : ''}${r.fastest ? `\n⚡ fastest: ${r.fastest.word} in ${(r.fastest.ms / 1000).toFixed(1)}s` : ''}`, location.origin); };
}

/* ---------- archive + suggest ---------- */
async function renderArchive() {
  const list = await api('/api/archive');
  screen.innerHTML = `<h2>📚 Past puzzles</h2><p>Replay any earlier daily. These don’t change your streak or the daily leaderboard.</p>
    ${list.map(d => `<div class="list-item" data-date="${d.date}"><span><b>#${d.no}</b> <span class="muted">${prettyDate(d.date)}</span><br><span class="muted" style="font-size:12px">${esc(d.theme)}</span></span><span>${d.played ? `<span class="good">✓</span> ${num(d.best)}` : '<span class="pill">Play</span>'}</span></div>`).join('') || '<p>No past puzzles yet. Come back tomorrow!</p>'}`;
  screen.querySelectorAll('[data-date]').forEach(el => (el.onclick = () => startGame({ mode: 'archive', date: el.dataset.date })));
}
async function renderSuggest() {
  const [cats, mine] = await Promise.all([api('/api/categories'), api('/api/suggest')]);
  screen.innerHTML = `<div class="card"><h2>✍️ Suggest a clue</h2><p>3–7 letters. If it’s approved, it goes into a future daily with “Clue by @${esc(S.me?.nickname || 'you')}”, and you earn the Word Smith badge.</p>
      <label>Word</label><input id="sw" maxlength="7" style="text-transform:uppercase" placeholder="e.g. WALRUS">
      <label>Category</label><select id="sc">${cats.map(c => `<option>${esc(c.category)}</option>`).join('')}</select>
      <div style="height:10px"></div><button class="btn primary" id="sBtn">Submit</button></div>
    <div class="card"><h2>Your suggestions</h2>${mine.length ? `<table>${mine.map(s => `<tr><td class="w">${s.word}</td><td class="c">${esc(s.category)}</td><td class="n ${s.status === 'approved' ? 'good' : s.status === 'rejected' ? 'bad' : 'muted'}">${s.status}</td></tr>`).join('')}</table>` : '<p>None yet.</p>'}</div>`;
  $('#sBtn').onclick = async () => { try { await post('/api/suggest', { word: $('#sw').value, category: $('#sc').value }); toast('Thanks! We’ll review it soon.'); renderSuggest(); } catch (e) { toast(e.message); } };
}

/* ---------- boot ---------- */
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); S.installEvt = e; });
applyPrefs();
startCrabs();
(async function boot() {
  const q = new URLSearchParams(location.search);
  if (q.get('challenge')) store('mc:challenge', q.get('challenge').toUpperCase());
  const leagueCode = q.get('league');
  if (q.toString()) history.replaceState(null, '', location.pathname + location.hash);
  try {
    if (!S.token) await signUp();
    S.me = await api('/api/me');
    if (S.me.tz !== TZ) api('/api/me', { method: 'PATCH', body: { tz: TZ } }).catch(() => { });
    post('/api/event', { type: 'visit' }).catch(() => { });
    if (leagueCode) { try { const r = await post('/api/leagues/join', { code: leagueCode }); toast(`🫂 You joined ${r.name}!`); location.hash = '#/league/' + r.id; } catch (e) { toast(e.message); } }
  } catch (e) { screen.innerHTML = `<div class="card center"><h2>Can’t reach MELCRABS</h2><p>${esc(e.message)}</p><button class="btn" onclick="location.reload()">Try again</button></div>`; return; }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => { });
  route();
})();
