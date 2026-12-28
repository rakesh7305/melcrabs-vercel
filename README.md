# MELCRABS 3.0

Daily word scramble: 12 words, 3 minutes, same puzzle for everyone. This folder holds the game server, a 2,601-word clue bank (3–7 letters) plus a 349-word reserve, the mobile web app (installable on the home screen) and an admin dashboard.

It runs in two ways from the same code:
- **On Vercel** (recommended): the database is Turso (hosted SQLite, free tier), and Vercel Schedules run the reminders and the nightly word top-up.
- **On your own computer or server**: `npm install && npm start` uses a local database file, `data/melcrabs.db`. Nothing to set up.

## Deploy on Vercel

You'll need a free [Vercel](https://vercel.com) account and a GitHub account.

1. **Put the code on GitHub.** Create a new private repository and upload the contents of this folder. The included `.gitignore` keeps `node_modules`, `.env` and local database files out.
2. **Import it into Vercel.** Go to vercel.com → **Add New… → Project**, choose the repository and click **Deploy**. Vercel detects Express by itself, so there's no build command to set. The first deploy will show "No database" errors. That's expected; the next step fixes it.
3. **Add the database.** In the project, open **Storage → Create Database → Turso** (from the Marketplace), pick the free plan and connect it to this project. That adds `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` for you.
4. **Add the secrets.** On your computer, run `npm install` then `npm run keys`. Copy the four lines it prints into **Settings → Environment Variables** (Production):
   - `ADMIN_TOKEN`: your admin dashboard password
   - `CRON_SECRET`: lets only Vercel run the scheduled jobs
   - `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`: push notification keys (don't change them later, or existing subscriptions stop working)

   Optional: `PUBLIC_URL` (e.g. `https://melcrabs.com` once your domain is connected; it defaults to the Vercel production address), and `SMTP_URL` + `MAIL_FROM` for email reminders.
5. **Redeploy.** Open **Deployments → ⋯ → Redeploy**. On the first visit the server creates the tables and loads the word bank by itself (this first request can take a few seconds). To do this ahead of time instead, put the two Turso values in a local `.env` (see `.env.example`) and run `npm run setup-db`.
6. **Connect melcrabs.com.** Under **Settings → Domains**, add `melcrabs.com` and follow the DNS instructions Vercel shows. Then set `PUBLIC_URL=https://melcrabs.com` and redeploy, so share links use your domain.
7. **Check the scheduled jobs.** `vercel.json` defines two Vercel Schedules (beta), which run on production deployments only:
   - `reminders`: every hour at :05 → `/api/cron/reminders`
   - `nightly`: 23:40 New York time → `/api/cron/nightly` (reserve top-up for tomorrow, difficulty re-learning, clean-up)

   You'll see them under the project's **Schedules** tab after deploying. On the free Hobby plan each run can start up to 15 minutes late, which is fine for both jobs. These two use about 775 of Hobby's 5,000 runs a month.

The admin dashboard is at `https://<your-site>/admin` (password = `ADMIN_TOKEN`).

### If the site shows an error

Open `https://<your-site>/api/health`. It lists which settings the server can see (never their values) and says exactly what's wrong, e.g. "No database connected". Most common fixes:
- **No database / MISSING:** in Vercel open **Storage**, make sure the Turso database is **connected to this project for Production**, then **Redeploy**. Environment variables only reach deployments made *after* they were added.
- **Turso rejected the auth token:** reconnect Turso in Storage (it issues a new token), then redeploy.
- **ADMIN_TOKEN / CRON_SECRET / VAPID_KEYS false:** add the values from `npm run keys` under Settings → Environment Variables (Production), then redeploy.
- Still stuck? In Vercel open the deployment → **Logs** and look for the first red line.

**If Schedules aren't available on your account:** replace the `schedules` block in `vercel.json` with `"crons": [{ "path": "/api/cron/nightly", "schedule": "40 4 * * *" }]` (Cron Jobs run in UTC; 04:40 UTC is just before midnight Eastern in winter). Then call `/api/cron/reminders` hourly from any free cron service (cron-job.org, GitHub Actions) with the header `Authorization: Bearer <CRON_SECRET>`. Hobby Cron Jobs only run once a day, which is why reminders need the outside service in that case.

## Run it on your own computer

```bash
npm install
npm start            # http://localhost:3000, admin token is printed in the log
```

Requires **Node 22.13 or newer** (it uses Node's built-in SQLite, so nothing needs compiling on Windows). Keys and the admin token are generated into `data/` the first time. Back up `data/` and keep it private. To use your Turso database from your computer instead, put `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` in a `.env` file.

### Environment variables

| Variable | Purpose |
|---|---|
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | Hosted database (required on Vercel; set by the Turso integration) |
| `ADMIN_TOKEN` | Admin dashboard password (required on Vercel; generated locally if missing) |
| `CRON_SECRET` | Protects `/api/cron/*`; Vercel sends it to scheduled jobs automatically (required on Vercel) |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Push notification keys (`npm run keys`) |
| `PUBLIC_URL` | Your site address for share links and emails (defaults to the Vercel production URL) |
| `SMTP_URL`, `MAIL_FROM` | Turns on email reminders, e.g. `smtps://user:pass@smtp.example.com` |
| `PORT`, `PUZZLE_TZ`, `LAUNCH_DATE`, `DB_PATH` | Port, the time zone where the new puzzle starts (default America/New_York), game #1's date, and the local database file |

Gameplay settings (clue count, timer, scoring, themes, streak freezes, top-up size and time) are in `server/config.js`. If you change `PUZZLE_TZ` or `TOPUP_AT`, update the `nightly` schedule in `vercel.json` to match.

## What's in the game

| Feature | Where |
|---|---|
| 12 clues a day (3 easy, 6 medium, 3 hard), revealed one at a time, 3-minute timer that starts on Start | `server/puzzle.js`, `server/game.js` |
| Same words and scrambles for every player; one daily try | `daily_puzzles` table; generated once per day, never changes |
| Answers checked on the server; never sent to the browser until the game ends. Results reveal only the words the player reached. | `server/game.js` |
| Settings (⚙️, top right): nickname, reminders (on/off, automatic or fixed time, streak warning, email), sound, vibration, animations, account recovery | `renderSettings` in `public/app.js` |
| Help (?, top right): how to play, weekly themes, practice and past puzzles, leagues and suggestions | `renderHelp` in `public/app.js` |
| Weekday themes (Music Monday, Travel Tuesday, Wild Wednesday, Think Thursday, Food Friday, Game Day Saturday, Sunday Shuffle) | `config.THEMES` |
| Points: 10 per letter, speed bonus, combo multiplier up to ×3, ⭐ golden crab ×2, Clean Sweep bonus, 👑 boss word ×3 | `config.js` scoring section |
| Hints (reveal a letter, cost 10 s) and Pass (send to back); both reset the combo | |
| Accounts without sign-up: anonymous player + recovery code to move to another device | Me tab |
| Streaks, with a ❄️ freeze earned every 7 days (hold up to 2) | `applyStreak` in `game.js` |
| Reminders around the hour each player usually plays, plus a "streak at risk" nudge in the last 4 hours. At most one every 3 hours. | `extras.js` |
| Daily and 7-day leaderboards, rank and percentile | Ranks tab |
| Private leagues with invite codes/links | Leagues tab |
| Head-to-head challenge links (today's puzzle, or a past one) | Results screen |
| Share text plus a link that shows a score image in chats and social posts | `/s/:id`, `/og/:id.png` |
| 18 badges | `BADGES` in `game.js` |
| Weekly and monthly recaps (shareable) | Me → Your recap |
| Unlimited practice and past-puzzle archive (don't affect streaks or the leaderboard) | |
| Player word suggestions → admin approval → featured in a daily with "Clue by @name" | Me → Suggest; `/admin` |
| History of the last 7 days | Me tab |
| Installable app with offline shell | `public/manifest.json`, `public/sw.js` |
| Admin dashboard: daily active players, D1/D7 retention, finish rate, share rate, word difficulty, moderation | `/admin` |

## The clue bank

**How words flow**
- **Bank:** the words that can appear in daily puzzles. Daily puzzles use words that have *never* been in a daily first, and only reuse older words when they have to (never within 120 days).
- **Reserve:** a waiting list (`data/reserve.csv`, 349 words to start, plus anything you upload there). Every night at 23:45 (puzzle time zone, `TOPUP_AT` in `server/config.js`) the server checks tomorrow's theme. If there aren't enough never-used words to fill the easy/medium/hard mix, it moves **12 reserve words** into the bank, choosing words for tomorrow's theme first. If the server was off at 23:45, the same check runs when the next puzzle is created. If the reserve is empty, the admin page says so.
- **Admin page → Word bank:** see the bank, never-used and reserve counts, and whether tomorrow is running low. You can release 12 now, download CSVs (all, in the bank, reserve, retired, or a blank template) and upload new words.
- **Uploading a CSV:** use the columns `category, word, difficulty` (any order; difficulty optional: 1/2/3 or easy/medium/hard, estimated if blank). **Check file** shows what will be added and why other rows are skipped: wrong length, duplicate, already in the bank, or also unscrambles into another common word. Then add the words to the reserve (released 12 a night when needed) or straight to the bank. Up to 5,000 rows per file. A downloaded CSV can be edited and uploaded again; existing words are skipped.


- `data/bank_source.txt` is the editable source, one category per line.
- `npm run build-bank` (needs `pip install wordfreq`) rebuilds `data/clues.csv` from `bank_source.txt` and `data/reserve.csv` from `reserve_source.txt`, plus `common_words.csv` and `difficulty.json`, which the server uses to check and grade uploads. It keeps 3–7 letter words (change `MAX_LEN` there and in `server/config.js` together), drops words that unscramble into another common word (LEMON/MELON, HEART/EARTH), records rarer alternates so the game can say "real word, wrong category", and estimates a starting difficulty.
- On your own server, restarting syncs the bank. On Vercel, redeploy and then press **Reload clues.csv** in the admin dashboard. Syncing works like this: new words are added, words removed from the CSV are retired, and words with real play data keep their learned difficulty.
- The boss word is always a hard word of the maximum length (7 letters). To make the daily harder overall, change `DIFFICULTY_MIX` (easy, medium, hard) in `server/config.js`, e.g. `[2, 6, 4]`.
- Difficulty tiers re-learn every day from real solve rates once a word has been shown 30 times. Retire bad words from the admin page.
- A word isn't reused in the daily for 120 days (relaxed automatically if a theme runs short).

## Notes
- The archive is free. If you want it as a paid feature later, the check goes in `start()` in `server/game.js` for `mode === 'archive'`.
- The nickname filter is a small starter list. Extend `BANNED` in `server/social.js`.
- If `npm install` ever reports `EPERM` on Windows, stop any running server, close editors or terminals using the folder, delete `node_modules`, and run it again.
- Turso's free tier and a single Vercel function comfortably handle tens of thousands of daily players. Database calls are batched so each guess is one or two round trips.
