// Prints fresh secrets to paste into Vercel → Project → Settings → Environment Variables.
// Run once: npm run keys
const crypto = require('crypto');
const webpush = require('web-push');
const v = webpush.generateVAPIDKeys();
const lines = [
  ['ADMIN_TOKEN', crypto.randomBytes(18).toString('base64url')],
  ['CRON_SECRET', crypto.randomBytes(24).toString('base64url')],
  ['VAPID_PUBLIC_KEY', v.publicKey],
  ['VAPID_PRIVATE_KEY', v.privateKey]
];
console.log('\nAdd these in Vercel (Settings → Environment Variables), for Production:\n');
for (const [k, val] of lines) console.log(`${k}=${val}`);
console.log('\nKeep them private. Changing VAPID keys later stops existing push subscriptions.\n');
