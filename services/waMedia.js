/**
 * waMedia.js — product photos uploaded to WhatsApp once and reused by media id.
 *
 * When a message links to a photo, Meta downloads it from us before delivering —
 * for a 10-card carousel that took 20–80 s (Meta fetches the photos one by one,
 * seconds apart) and sometimes failed outright. Uploaded media is delivered at
 * once. Meta keeps uploaded media 30 days; we reuse an id for 25.
 *
 * Ids are kept in memory and in Firestore (waMedia/{sha1 of the photo URL}), so a
 * restart doesn't re-upload. Photo URLs carry ?v=<updatedAt>, so a changed photo
 * gets a new key and is uploaded again. Any failure → null, and the caller falls
 * back to the photo link (the old, slower way).
 */
'use strict';

const crypto = require('crypto');
const db = require('../config/firebase');
const log = require('../lib/logger');
const api = require('./waCloudApi');

const KEEP_MS = 25 * 24 * 60 * 60 * 1000;
const WAIT_MS = 8000; // longest a reply waits for first-time uploads
const COLLECTION = 'waMedia';

const mem = new Map(); // url → { id, exp }
const inflight = new Map(); // url → Promise<id|null>
const failedAt = new Map(); // url → ms of the last failed upload (retry after a minute)

const keyOf = (url) => crypto.createHash('sha1').update(String(url)).digest('hex');
const ms = (t) => (t?.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : t?._seconds ? t._seconds * 1000 : 0);

/** Uploaded media id for one photo URL (uploading it if needed), or null. Never throws. */
function idFor(url) {
  if (!url || !api.isEnabled()) return Promise.resolve(null);
  const hit = mem.get(url);
  if (hit && hit.exp > Date.now()) return Promise.resolve(hit.id);
  if (Date.now() - (failedAt.get(url) || 0) < 60 * 1000) return Promise.resolve(null);
  if (inflight.has(url)) return inflight.get(url);
  const p = (async () => {
    const ref = db.collection(COLLECTION).doc(keyOf(url));
    const snap = await ref.get().catch(() => null);
    const saved = snap?.exists ? snap.data() : null;
    if (saved?.id && ms(saved.expiresAt) > Date.now()) {
      mem.set(url, { id: saved.id, exp: ms(saved.expiresAt) });
      return saved.id;
    }
    const up = await api.uploadMedia(url);
    if (!up.ok) {
      failedAt.set(url, Date.now());
      log.warn('whatsapp.media_upload_failed', { error: up.error, status: up.status || null });
      return null;
    }
    const exp = Date.now() + KEEP_MS;
    mem.set(url, { id: up.id, exp });
    failedAt.delete(url);
    ref.set({ id: up.id, url, expiresAt: new Date(exp), createdAt: new Date() }).catch(() => {});
    return up.id;
  })().catch(() => null).finally(() => inflight.delete(url));
  inflight.set(url, p);
  return p;
}

/**
 * Media ids for several photos at once: Map(url → id|null). Waits at most
 * `waitMs`; photos still uploading after that use their link this time.
 */
async function idsFor(urls, { waitMs = WAIT_MS } = {}) {
  const unique = [...new Set(urls.filter(Boolean))];
  const out = new Map(unique.map((u) => [u, null]));
  let timer;
  const all = Promise.all(unique.map((u) => idFor(u).then((id) => { out.set(u, id); })));
  await Promise.race([all, new Promise((r) => { timer = setTimeout(r, waitMs); })]);
  clearTimeout(timer);
  return out;
}

let warming = null;
let warmedAt = 0;
/**
 * Upload every live product photo in the background, so customers never wait for
 * a first upload. Runs at most every 6 hours; started by the bot's first message.
 */
function warm() {
  if (!api.isEnabled() || process.env.NODE_ENV === 'test') return null;
  if (warming || Date.now() - warmedAt < 6 * 60 * 60 * 1000) return warming;
  warmedAt = Date.now();
  warming = (async () => {
    const list = await require('./waCatalog').products();
    const urls = list.filter((p) => p.inStock && p.imageUrl).map((p) => p.imageUrl);
    for (let i = 0; i < urls.length; i += 4) await Promise.all(urls.slice(i, i + 4).map(idFor)); // gently, 4 at a time
    log.info('whatsapp.media_warmed', { photos: urls.length, ready: urls.filter((u) => mem.has(u)).length });
  })().catch((err) => log.warn('whatsapp.media_warm_failed', { err })).finally(() => { warming = null; });
  return warming;
}

/** Drop ids Meta refused (e.g. deleted early) so the next send uploads afresh. */
function forget(urls) {
  for (const u of urls.filter(Boolean)) {
    mem.delete(u);
    db.collection(COLLECTION).doc(keyOf(u)).delete().catch(() => {});
  }
}

module.exports = { idFor, idsFor, warm, forget, _reset: () => { mem.clear(); inflight.clear(); failedAt.clear(); warming = null; warmedAt = 0; } };
