/**
 * Who gets new-order alerts: every user with the `admin` role (from Firestore)
 * plus any extra inboxes listed in ORDER_ALERT_EMAILS. De-duplicated,
 * lower-cased. The admin lookup is cached briefly so a burst of orders costs
 * one Firestore query, not one per order.
 */
'use strict';

const db = require('../config/firebase');
const log = require('../lib/logger');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CACHE_MS = 5 * 60 * 1000;
let cache = { at: 0, emails: [] };

const envAlertEmails = () => String(process.env.ORDER_ALERT_EMAILS || '')
  .split(',').map((e) => e.trim()).filter((e) => EMAIL_RE.test(e));

async function adminUserEmails() {
  if (Date.now() - cache.at < CACHE_MS) return cache.emails;
  try {
    const snap = await db.collection('users').where('role', 'in', ['admin', 'Admin', 'ADMIN']).get();
    const emails = snap.docs
      .map((d) => d.data())
      .filter((u) => u && u.disabled !== true && u.isActive !== false)
      .map((u) => String(u.email || '').trim())
      .filter((e) => EMAIL_RE.test(e));
    cache = { at: Date.now(), emails };
    return emails;
  } catch (err) {
    log.warn('order.admin_lookup_failed', { err });
    return cache.emails; // last known list (may be empty)
  }
}

/** All inboxes that must hear about a new order. */
async function orderAlertRecipients() {
  const seen = new Set();
  const out = [];
  for (const e of [...envAlertEmails(), ...(await adminUserEmails())]) {
    const k = e.toLowerCase();
    if (!seen.has(k)) { seen.add(k); out.push(e); }
  }
  return out;
}

const _resetCache = () => { cache = { at: 0, emails: [] }; };

module.exports = { orderAlertRecipients, envAlertEmails, adminUserEmails, _resetCache };
