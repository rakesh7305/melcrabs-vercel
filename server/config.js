// All settings can be overridden with environment variables.
const path = require('path');
const ROOT = path.join(__dirname, '..');

module.exports = {
  PORT: +process.env.PORT || 3000,
  // Your site's address, used in share links and emails. On Vercel it defaults to the production domain.
  PUBLIC_URL: (process.env.PUBLIC_URL || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? 'https://' + process.env.VERCEL_PROJECT_PRODUCTION_URL : 'http://localhost:' + (+process.env.PORT || 3000))).replace(/\/$/, ''),
  SERVERLESS: !!process.env.VERCEL,                                // running on Vercel (no disk, no background timers)
  CRON_SECRET: process.env.CRON_SECRET || null,                    // protects /api/cron/* (Vercel sends it automatically)
  DB_PATH: process.env.DB_PATH || path.join(ROOT, 'data', 'melcrabs.db'),
  CLUES_CSV: path.join(ROOT, 'data', 'clues.csv'),
  DATA_DIR: path.join(ROOT, 'data'),

  PUZZLE_TZ: process.env.PUZZLE_TZ || 'America/New_York',  // new puzzle at midnight here
  LAUNCH_DATE: process.env.LAUNCH_DATE || '2026-12-18',     // game #1

  CLUES_PER_DAY: 12,
  MIN_LEN: 3,
  MAX_LEN: 7,                       // longest word; 7 tiles still fit one row on a phone
  DIFFICULTY_MIX: [3, 6, 3],        // easy, medium, hard
  MAX_PER_CATEGORY: 3,              // per daily set
  REPEAT_COOLDOWN_DAYS: 120,        // a word won't appear again in the daily for this long
  TIME_LIMIT_MS: 180000,            // 3 minutes
  GRACE_MS: 1500,                   // network latency allowance on guesses
  HINT_COST_MS: 10000,              // each hint takes 10 seconds off the clock

  // scoring
  POINTS_PER_LETTER: 10,
  SPEED_BONUS_SECONDS: 15,          // solve within this many seconds for a speed bonus
  SPEED_BONUS_PER_SECOND: 2,
  COMBO_STEP: 0.25,                 // +25% per consecutive solve
  COMBO_MAX: 3,
  GOLDEN_MULTIPLIER: 2,
  BOSS_MULTIPLIER: 3,
  PERFECT_BONUS: 100,
  PERFECT_BONUS_PER_SECOND_LEFT: 2,

  // streaks
  FREEZE_EVERY: 7,                  // earn a streak freeze every 7-day streak milestone
  MAX_FREEZES: 2,

  // retention features
  HISTORY_DAYS: 7,                  // history tab shows the last week
  DEFAULT_REMIND_HOUR: 9,           // local time, until we learn when the player usually plays
  RISK_REMINDER_HOURS_LEFT: 4,      // "your streak ends soon" nudge window
  SUGGESTIONS_PER_DAY: 10,

  // weekday themes (0 = Sunday). Categories must exist in the bank.
  THEMES: {
    0: { name: 'Sunday Shuffle', cats: null },
    1: { name: 'Music Monday', cats: ['INSTRUMENT', 'MUSIC', 'SINGER', 'DANCE', 'MOVIE', 'ART', 'CIRCUS', 'BIRTHDAY', 'WEDDING', 'HOLIDAY', 'CHRISTMAS', 'HALLOWEEN'] },
    2: { name: 'Travel Tuesday', cats: ['COUNTRY', 'CITY', 'ISLAND', 'GEOGRAPHY', 'US STATE', 'LANGUAGE', 'CURRENCY', 'BODY OF WATER', 'AIRPORT', 'NAUTICAL', 'BEACH', 'CAMPING', 'VEHICLE'] },
    3: { name: 'Wild Wednesday', cats: ['ANIMAL', 'BIRD', 'FISH', 'INSECT', 'OCEAN LIFE', 'DOG BREED', 'PLANT', 'TREE', 'FARM', 'GARDEN', 'WEATHER'] },
    4: { name: 'Think Thursday', cats: ['SCIENCE', 'ELEMENT', 'MATH', 'GEOMETRY', 'SPACE', 'COMPUTER', 'ANATOMY', 'CONSTELLATION', 'GREEK LETTER', 'NUMBER', 'ZODIAC', 'SHAPE', 'PERSON', 'MYTHOLOGY', 'SCHOOL', 'MUSEUM', 'HOSPITAL', 'TIME', 'MONTH'] },
    5: { name: 'Food Friday', cats: ['FOOD', 'FRUIT', 'VEGETABLE', 'DESSERT', 'DRINK', 'CHEESE', 'SPICE', 'NUT OR GRAIN', 'PASTA OR BREAD', 'COFFEE', 'SANDWICH', 'MEXICAN FOOD', 'CANDY', 'PIZZA TOPPING', 'KITCHEN'] },
    6: { name: 'Game Day Saturday', cats: ['SPORT', 'GAME', 'SPORTS TERM', 'CHESS', 'TOY', 'HOBBY', 'BRAND', 'CLOTHING', 'FABRIC', 'GEMSTONE', 'COLOR', 'CAR PART', 'TOOL'] }
  },

  // word bank top-up: each night at this time (puzzle time zone) the server checks whether tomorrow's
  // theme still has enough never-used words; if not it releases TOPUP_WORDS words from the reserve.
  TOPUP_WORDS: 12,
  TOPUP_AT: { hour: 23, minute: 45 },
  RESERVE_CSV: path.join(ROOT, 'data', 'reserve.csv'),
  UPLOAD_MAX_ROWS: 5000,

  ADMIN_TOKEN: process.env.ADMIN_TOKEN || null,      // generated into data/admin_token if not set
  SMTP_URL: process.env.SMTP_URL || null,            // e.g. smtps://user:pass@smtp.example.com
  MAIL_FROM: process.env.MAIL_FROM || 'MELCRABS <hello@melcrabs.com>',
  VAPID_PUBLIC: process.env.VAPID_PUBLIC_KEY || null, // generated into data/vapid.json if not set
  VAPID_PRIVATE: process.env.VAPID_PRIVATE_KEY || null,
  VAPID_SUBJECT: process.env.VAPID_SUBJECT || 'mailto:hello@melcrabs.com'
};
