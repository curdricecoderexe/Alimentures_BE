/**
 * backfill-order-wa-phone.js — one-off: add customerInfo.waPhone ("91XXXXXXXXXX")
 * to orders placed before the WhatsApp bot, so "track my order" on WhatsApp
 * finds them reliably. New orders get it at checkout.
 *
 *   node scripts/backfill-order-wa-phone.js            # dry run (counts only)
 *   node scripts/backfill-order-wa-phone.js --apply    # write
 *
 * Safe to re-run: orders that already have waPhone are skipped.
 */
'use strict';

require('dotenv').config();
const db = require('../config/firebase');
const { toWaNumber } = require('../services/whatsappService');

const APPLY = process.argv.includes('--apply');
const PAGE = 400;

(async () => {
  let scanned = 0;
  let updated = 0;
  let invalid = 0;
  let last = null;
  for (;;) {
    let q = db.collection('orders').orderBy('__name__').limit(PAGE);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    if (snap.empty) break;
    const batch = db.batch();
    let writes = 0;
    for (const d of snap.docs) {
      scanned += 1;
      const ci = d.data().customerInfo || {};
      if (ci.waPhone) continue;
      const wa = toWaNumber(ci.phone);
      if (!wa) { invalid += 1; continue; }
      updated += 1;
      if (APPLY) { batch.update(d.ref, { 'customerInfo.waPhone': wa }); writes += 1; }
    }
    if (writes) await batch.commit();
    last = snap.docs[snap.docs.length - 1];
    if (snap.size < PAGE) break;
  }
  console.log(`${APPLY ? 'Updated' : 'Would update'} ${updated} of ${scanned} orders (${invalid} without a valid Indian mobile).`);
  if (!APPLY && updated) console.log('Run again with --apply to write.');
  process.exit(0);
})().catch((err) => {
  console.error('Backfill failed:', err.message);
  process.exit(1);
});
