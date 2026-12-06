/**
 * waStore.js — Firestore persistence for WhatsApp conversations.
 *
 *   waConversations/{waId}                one doc per customer number ("91XXXXXXXXXX")
 *     mode         'bot' | 'human'        who answers: the bot, or a team member
 *     needsHuman   boolean                customer is waiting for a person
 *     lastInboundAt                       opens Meta's 24-hour free-reply window
 *     flow         { step, at }           multi-step bot state (e.g. awaiting an order no.)
 *   waConversations/{waId}/messages/{wamid}
 *     direction 'in' | 'out', from 'customer' | 'bot' | 'staff' | 'system',
 *     type, text, media?, status 'received' | 'sent' | 'delivered' | 'read' | 'failed'
 *
 * Inbound messages use the WhatsApp message id as the doc id and are written
 * with create(), so a webhook Meta retries is stored (and answered) once.
 * Lists are filtered in memory to avoid composite Firestore indexes.
 */
'use strict';

const admin = require('../lib/firebaseAdmin');
const db = require('../config/firebase');
const realtime = require('../lib/realtime');
const { clip, withCode } = require('./waCloudApi');

const COLL = 'waConversations';
const convRef = (waId) => db.collection(COLL).doc(waId);
const msgCol = (waId) => convRef(waId).collection('messages');
const increment = (n) => admin.firestore.FieldValue.increment(n);

/** Firestore Timestamp | Date | {_seconds} | millis → millis. */
const ms = (t) => (t?.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : t?._seconds ? t._seconds * 1000 : Number(t) || 0);
const iso = (t) => { const v = ms(t); return v ? new Date(v).toISOString() : null; };

const isAlreadyExists = (err) => err?.code === 6 || /ALREADY_EXISTS/i.test(String(err?.message || ''));

// ─── daily counters for Admin → WhatsApp → Overview ──────────────────────────
// waStats/{YYYY-MM-DD in India time}: in, out, outBot, outStaff, outCampaign,
// outSystem, newChats, handoffs, delivered, read, failed. Increment-only, so the
// overview reads a handful of docs instead of scanning every message.
const STATS = 'waStats';
const istDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);

function bump(fields) {
  const inc = {};
  for (const [k, v] of Object.entries(fields || {})) if (v) inc[k] = increment(v);
  if (!Object.keys(inc).length) return;
  const day = istDay();
  db.collection(STATS).doc(day).set({ date: day, ...inc }, { merge: true }).catch(() => {});
}

const OUT_STAT = { bot: 'outBot', staff: 'outStaff', campaign: 'outCampaign', system: 'outSystem' };
const REPLY_WINDOW_MS = 72 * 60 * 60 * 1000; // a reply within 3 days counts for the campaign
const campaigns = () => require('./waCampaigns'); // lazy: waCampaigns requires this module

/** WhatsApp message ids are base64-ish and may contain "/", which Firestore reads as a path separator. */
const docIdOf = (wamid) => String(wamid).replace(/\//g, '_');

const MEDIA_LABEL = {
  image: '📷 Photo', video: '🎥 Video', audio: '🎤 Voice message', document: '📄 Document',
  sticker: 'Sticker', location: '📍 Location', contacts: '👤 Contact', reaction: 'Reaction',
};
const preview = (m) => clip(String(m.text || MEDIA_LABEL[m.type] || m.type || '').replace(/\s+/g, ' '), 120);

/** A webhook message object → our stored message doc. */
function fromWebhook(msg) {
  const out = {
    wamid: String(msg.id),
    direction: 'in',
    from: 'customer',
    type: String(msg.type || 'unknown'),
    text: '',
    // Ordered by when we received it (ms precision, same clock as our replies);
    // WhatsApp's own send time is only second-precision.
    timestamp: new Date(),
    sentAt: new Date((Number(msg.timestamp) || Date.now() / 1000) * 1000),
    status: 'received',
  };
  switch (msg.type) {
    case 'text':
      out.text = msg.text?.body || '';
      break;
    case 'interactive': {
      const r = msg.interactive?.button_reply || msg.interactive?.list_reply || {};
      out.text = r.title || '';
      out.replyId = r.id || null;
      break;
    }
    case 'button': // quick-reply button on a template
      out.text = msg.button?.text || '';
      out.replyId = msg.button?.payload || null;
      break;
    case 'image': case 'video': case 'audio': case 'document': case 'sticker': {
      const m = msg[msg.type] || {};
      out.media = { id: m.id || null, mime: m.mime_type || null, filename: m.filename || null };
      out.text = m.caption || '';
      break;
    }
    case 'location': {
      const l = msg.location || {};
      out.text = [l.name, l.address].filter(Boolean).join(', ') || `${l.latitude}, ${l.longitude}`;
      out.location = { lat: Number(l.latitude) || null, lng: Number(l.longitude) || null };
      break;
    }
    case 'reaction':
      out.text = msg.reaction?.emoji || '';
      out.reactionTo = msg.reaction?.message_id || null;
      break;
    default:
      break;
  }
  out.text = clip(out.text, 4096);
  if (msg.context?.id) out.replyTo = String(msg.context.id);
  return out;
}

// ─── serialisation for the admin API / sockets ───────────────────────────────

function serializeConversation(c) {
  if (!c) return null;
  return {
    waId: c.waId,
    name: c.name || null,
    mode: c.mode || 'bot',
    needsHuman: !!c.needsHuman,
    handoffReason: c.handoffReason || null,
    handoffAt: iso(c.handoffAt),
    assignedTo: c.assignedTo || null,
    status: c.status || 'open',
    unread: Number(c.unread) || 0,
    optedOut: !!c.optedOut,
    lastPreview: c.lastPreview || '',
    lastDirection: c.lastDirection || null,
    lastFrom: c.lastFrom || null,
    lastMessageAt: iso(c.lastMessageAt),
    lastInboundAt: iso(c.lastInboundAt),
    createdAt: iso(c.createdAt),
  };
}

function serializeMessage(m, id) {
  return {
    id: id || m.wamid,
    wamid: m.wamid || null,
    direction: m.direction,
    from: m.from,
    type: m.type,
    text: m.text || '',
    replyId: m.replyId || null,
    media: m.media || null,
    location: m.location || null,
    template: m.template || null,
    staff: m.staff || null,
    campaignId: m.campaignId || null,
    status: m.status || null,
    error: m.error || null,
    timestamp: iso(m.timestamp),
  };
}

function emit(waId, message, conversation) {
  if (message) realtime.toStaff('wa:message', { waId, message: serializeMessage(message) });
  if (conversation) realtime.toStaff('wa:conversation', serializeConversation({ waId, ...conversation }));
}

// ─── reads ───────────────────────────────────────────────────────────────────

async function getConversation(waId) {
  const snap = await convRef(waId).get();
  return snap.exists ? { waId, ...snap.data() } : null;
}

const FILTERS = {
  all: () => true,
  needs_human: (c) => c.needsHuman && c.status !== 'closed',
  human: (c) => c.mode === 'human' && c.status !== 'closed',
  bot: (c) => c.mode !== 'human' && c.status !== 'closed',
  closed: (c) => c.status === 'closed',
};

/**
 * Newest first. `q` matches name or number. Chats that only hold a campaign
 * message (the customer never wrote) stay out of the inbox until they reply.
 */
async function listConversations({ filter = 'all', q = '', limit = 300 } = {}) {
  const snap = await db.collection(COLL).orderBy('lastMessageAt', 'desc').limit(limit).get();
  const needle = String(q || '').trim().toLowerCase();
  const match = FILTERS[filter] || FILTERS.all;
  return snap.docs
    .map((d) => ({ waId: d.id, ...d.data() }))
    .filter((c) => !c.campaignOnly)
    .filter(match)
    .filter((c) => !needle || String(c.name || '').toLowerCase().includes(needle) || c.waId.includes(needle.replace(/\D/g, '') || '\u0000'));
}

/** Most recent `limit` messages, oldest first. */
async function listMessages(waId, limit = 200) {
  const snap = await msgCol(waId).orderBy('timestamp', 'desc').limit(limit).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })).reverse();
}

/** The last few text turns, for the AI's conversation context. */
async function recentTurns(waId, limit = 10) {
  const items = await listMessages(waId, limit);
  return items.filter((m) => m.text && (m.direction === 'in' || m.direction === 'out'));
}

// ─── writes ──────────────────────────────────────────────────────────────────

/**
 * Store a customer message. Returns { duplicate: true } when Meta re-delivers
 * a message we already have.
 */
async function recordInbound(waId, profileName, msg) {
  const doc = fromWebhook(msg);
  const ref = convRef(waId);
  // The duplicate check (create) and the conversation read are independent — one round trip.
  const [created, read] = await Promise.allSettled([msgCol(waId).doc(docIdOf(doc.wamid)).create(doc), ref.get()]);
  if (created.status === 'rejected') {
    if (isAlreadyExists(created.reason)) return { duplicate: true };
    throw created.reason;
  }
  if (read.status === 'rejected') throw read.reason;
  const snap = read.value;
  const prev = snap.exists ? snap.data() : null;
  const now = new Date();
  const patch = {
    waId,
    lastMessageAt: now,
    lastInboundAt: now,
    lastPreview: preview(doc),
    lastDirection: 'in',
    lastFrom: 'customer',
    status: 'open',
    campaignOnly: false,
    updatedAt: now,
  };
  if (profileName) patch.name = clip(profileName, 80);
  if (!prev) Object.assign(patch, { mode: 'bot', needsHuman: false, assignedTo: null, optedOut: false, createdAt: now });
  // First reply after a campaign message counts towards that campaign.
  const lc = prev?.lastCampaign;
  if (lc?.id && !lc.replied && Date.now() - ms(lc.at) < REPLY_WINDOW_MS) {
    patch.lastCampaign = { ...lc, replied: true };
    campaigns().onReply(lc.id, waId).catch(() => {});
  }
  await ref.set({ ...patch, unread: increment(1) }, { merge: true });
  bump({ in: 1, newChats: prev && !prev.campaignOnly ? 0 : 1 });
  const conversation = { ...(prev || {}), ...patch, unread: (Number(prev?.unread) || 0) + 1 };
  emit(waId, doc, conversation);
  return { duplicate: false, isNew: !prev, conversation: { waId, ...conversation }, message: doc };
}

/**
 * Store a message we sent (bot, staff, campaign or system template).
 * @param {{from:string, type:string, text:string, wamid?:string|null, error?:string, staff?:object, template?:object, campaignId?:string}} m
 */
async function recordOutbound(waId, m) {
  const now = new Date();
  const doc = {
    wamid: m.wamid || null,
    direction: 'out',
    from: m.from,
    type: m.type,
    text: clip(m.text || '', 4096),
    timestamp: now,
    status: m.wamid ? 'sent' : 'failed',
  };
  if (m.error) doc.error = clip(m.error, 300);
  if (m.staff) doc.staff = m.staff;
  if (m.template) doc.template = m.template;
  if (m.campaignId) doc.campaignId = m.campaignId;
  const ref = m.wamid ? msgCol(waId).doc(docIdOf(m.wamid)) : msgCol(waId).doc();
  const conv = convRef(waId);
  const [, snap] = await Promise.all([ref.set(doc), conv.get()]); // independent — one round trip
  const prev = snap.exists ? snap.data() : null;
  const patch = { waId, lastMessageAt: now, lastPreview: preview(doc), lastDirection: 'out', lastFrom: m.from, updatedAt: now };
  if (!prev) {
    Object.assign(patch, { mode: 'bot', needsHuman: false, assignedTo: null, optedOut: false, status: 'open', unread: 0, createdAt: now });
    // A chat started by a campaign stays out of the inbox until the customer replies.
    if (m.campaignId) patch.campaignOnly = true;
  }
  if (m.campaignId && doc.wamid) patch.lastCampaign = { id: m.campaignId, at: now, replied: false };
  await conv.set(patch, { merge: true });
  bump({ out: 1, [OUT_STAT[m.from] || 'outSystem']: 1 });
  // Campaign sends would flood the live inbox — they show when the chat is opened.
  if (!(m.campaignId && (patch.campaignOnly || prev?.campaignOnly))) emit(waId, doc, { ...(prev || {}), ...patch });
  return { ...doc, id: ref.id };
}

const STATUS_RANK = { received: 0, sent: 1, delivered: 2, read: 3 };

function statusError(st) {
  const e = (st.errors || [])[0];
  if (!e) return 'Message failed';
  if (e.code === 131047) return withCode('More than 24 hours since the customer last wrote — send an approved template instead', e.code);
  // Meta often repeats the title as the details ("Something went wrong — Something went wrong.").
  const title = String(e.title || e.message || '').trim();
  const details = String(e.error_data?.details || '').trim();
  const norm = (s) => s.replace(/[.\s]+$/, '').toLowerCase();
  const text = [title, details && norm(details) !== norm(title) ? details : ''].filter(Boolean).join(' — ');
  return withCode(clip(text || 'Message failed', 280), e.code); // the code is never clipped off
}

/** A delivery-status webhook (sent / delivered / read / failed) for one of our messages. */
async function applyStatus(st) {
  const waId = String(st?.recipient_id || '');
  const wamid = String(st?.id || '');
  if (!/^\d{8,15}$/.test(waId) || !wamid) return;
  const ref = msgCol(waId).doc(docIdOf(wamid));
  const snap = await ref.get();
  if (!snap.exists) return; // not one we stored (e.g. sent before the inbox existed)
  const cur = snap.data();
  const prevStatus = cur.status;
  let patch;
  if (st.status === 'failed') {
    if (prevStatus === 'failed') return; // Meta repeats failures
    patch = { status: 'failed', error: statusError(st) };
  } else if ((STATUS_RANK[st.status] ?? -1) > (STATUS_RANK[prevStatus] ?? -1)) patch = { status: st.status };
  else return;
  patch.statusAt = new Date((Number(st.timestamp) || Date.now() / 1000) * 1000);
  await ref.update(patch);
  const next = patch.status;
  const delivered = ['delivered', 'read'];
  bump({
    delivered: delivered.includes(next) && !delivered.includes(prevStatus) ? 1 : 0,
    read: next === 'read' ? 1 : 0,
    failed: next === 'failed' ? 1 : 0,
  });
  if (cur.campaignId) {
    await campaigns().onStatus(cur.campaignId, waId, prevStatus, next, patch.error || null)
      .catch((err) => require('../lib/logger').warn('whatsapp.campaign_status_failed', { err }));
  }
  realtime.toStaff('wa:status', { waId, wamid, status: next, error: patch.error || null });
}

/** Update conversation fields and tell the inbox. */
async function patchConversation(waId, patch) {
  const now = new Date();
  await convRef(waId).set({ ...patch, updatedAt: now }, { merge: true });
  const conv = await getConversation(waId);
  emit(waId, null, conv);
  return conv;
}

module.exports = {
  COLL,
  STATS,
  istDay,
  bump,
  ms,
  iso,
  fromWebhook,
  getConversation,
  listConversations,
  listMessages,
  recentTurns,
  recordInbound,
  recordOutbound,
  applyStatus,
  patchConversation,
  serializeConversation,
  serializeMessage,
};
