// Creates the tables and loads the word bank + reserve into the database in your .env
// (Turso when TURSO_DATABASE_URL is set, otherwise the local data/melcrabs.db).
// Optional: the server does this by itself on its first request, but running it first makes that request fast.
// Usage: npm run setup-db
require('dotenv').config({ quiet: true });
(async () => {
  const db = require('../server/db');
  const puzzle = require('../server/puzzle');
  const bank = require('../server/bank');
  console.log(`Database: ${db.kind === 'turso' ? process.env.TURSO_DATABASE_URL : 'local file'}`);
  await db.init();
  const b = await puzzle.loadBank();
  const r = await bank.loadReserve();
  console.log(`Word bank: ${b.total} active (${b.added} added, ${b.retired} retired), reserve: ${r.added} added`);
  const p = await puzzle.getDaily();
  console.log(`Today's puzzle ready: #${p.no} ${p.theme}`);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
