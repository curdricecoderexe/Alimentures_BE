/**
 * waCampaigns.js — WhatsApp broadcast campaigns (Admin → WhatsApp → Campaigns).
 *
 * A campaign sends one approved template to an audience built from:
 *   chats      people who have messaged the business on WhatsApp
 *   customers  everyone who placed an order (number from the order)
 *   leads      catalogue / FSSAI downloads (catalogueLeads)
 *   manual     numbers pasted by the team ("Name, 98765 43210" per line)
 * Customers who replied STOP are always skipped.
 *
 *   waCampaigns/{id}                      name, template, fill, status, counts …
 *   waCampaigns/{id}/recipients/{waId}    pending → sending → sent → delivered → read
 *                                         (or failed / skipped), repliedAt
 *
 * Status: preparing → scheduled | sending → done, or cancelled / paused.
 * Sending runs in the API process (single instance), one message at a time
 * with a short gap. A recipient is marked "sending" before the API call, so a
 * restart never messages the same person twice. Delivery / read webhooks and
 * replies update the counters (waStore → onStatus / onReply).
 */
'use strict';

const admin = require('../lib/firebaseAdmin');
const db = require('../config/firebase');
const log = require('../lib/logger');
const api = require('./waCloudApi');
const store = require('./waStore');
const templates = require('./waTemplates');
const { toWaNumber } = require('./whatsappService');

const COLL = 'waCampaigns';
const campaignRef = (id) => db.collection(COLL).doc(id);
const recipientsOf = (id) => campaignRef(id).collection('recipients');
const increment = (n) => admin.firestore.FieldValue.increment(n);

const SOURCES = ['chats', 'customers', 'leads', 'manual'];
const MAX_RECIPIENTS = 5000;
const WRITE_BATCH = 400;
const SEND_BATCH = 50;
const PAUSE_AFTER_FAILS = 10;
const MAX_SCHEDULE_MS = 30 * 24 * 60 * 60 * 1000;
const settings = { gapMs: Number(process.env.WHATSAPP_CAMPAIGN_GAP_MS) || 150 };

class CampaignError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

const staffOf = (u) => (u ? { uid: u.uid || null, name: u.name || u.email || 'Team' } : null);
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n) => String(s || '').slice(0, n);

/** Indian mobile (any common format) → 91XXXXXXXXXX; other countries with their code. */
function normNumber(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  return toWaNumber(d) || (/^[1-9]\d{10,14}$/.test(d) && !d.startsWith('91') ? d : null);
}

/** "Asha, 98765 43210" / "9876543210, Asha" / "98765 43210" — one or more per line. */
function parseManual(text) {
  const list = [];
  let invalid = 0;
  for (const line of String(text || '').split(/\r?\n/)) {
    const parts = line.split(/[,;\t]/).map((s) => s.trim()).filter(Boolean);
    if (!parts.length || !/\d/.test(line)) continue; // blank or a header row
    const nums = parts.filter((p) => /^[+\d\s().-]+$/.test(p) && p.replace(/\D/g, '').length >= 10);
    if (!nums.length) { invalid += 1; continue; }
    const name = nums.length === 1 ? parts.filter((p) => p !== nums[0]).join(' ').slice(0, 80) : '';
    for (const n of nums) {
      const waId = normNumber(n);
      if (waId) list.push({ waId, name: name || null });
      else invalid += 1;
    }
  }
  return { list, invalid };
}

// ─── audience ────────────────────────────────────────────────────────────────

/**
 * @returns {Promise<{recipients: {waId,name,source}[], stats: object}>}
 */
async function buildAudience({ sources = [], manual = '' } = {}) {
  const want = new Set((Array.isArray(sources) ? sources : []).filter((s) => SOURCES.includes(s)));
  const people = new Map();
  const seen = Object.fromEntries(SOURCES.map((s) => [s, new Set()]));
  // Later sources have better names: chats (WhatsApp profile) < leads < customers < typed.
  const add = (waId, name, source) => {
    if (!waId) return;
    seen[source].add(waId);
    const cur = people.get(waId);
    if (!cur) people.set(waId, { waId, name: name ? clip(name, 80) : null, source });
    else if (name) cur.name = clip(name, 80);
  };

  // Conversations are always read: opted-out numbers are skipped whatever the source.
  const optedOut = new Set();
  const convSnap = await db.collection(store.COLL).get();
  for (const d of convSnap.docs) {
    const c = d.data();
    if (c.optedOut) optedOut.add(d.id);
    else if (want.has('chats') && !c.campaignOnly) add(d.id, c.name, 'chats');
  }
  if (want.has('leads')) {
    const snap = await db.collection('catalogueLeads').get();
    for (const d of snap.docs) { const l = d.data(); add(normNumber(l.mobile), l.name, 'leads'); }
  }
  if (want.has('customers')) {
    const snap = await db.collection('orders').get();
    for (const d of snap.docs) {
      const o = d.data();
      if (o.status === 'payment_pending') continue; // never paid
      const ci = o.customerInfo || {};
      add(ci.waPhone || toWaNumber(ci.phone), ci.firstName || ci.name, 'customers');
    }
  }
  let invalid = 0;
  if (want.has('manual')) {
    const m = parseManual(manual);
    invalid = m.invalid;
    for (const p of m.list) add(p.waId, p.name, 'manual');
  }

  let skippedOptOut = 0;
  for (const waId of [...people.keys()]) {
    if (optedOut.has(waId)) { people.delete(waId); skippedOptOut += 1; }
  }
  const stats = {
    ...Object.fromEntries(SOURCES.map((s) => [s, seen[s].size])),
    invalid,
    optedOut: skippedOptOut,
    total: people.size,
  };
  return { recipients: [...people.values()], stats };
}

// ─── template values ─────────────────────────────────────────────────────────

const valueSpec = (p, where) => {
  if (p?.type === 'name') return { type: 'name', fallback: clip(String(p.fallback || 'there').trim() || 'there', 60) };
  const value = String(p?.value || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (!value) throw new CampaignError(400, `Fill in ${where}`);
  if (value.length > 1000) throw new CampaignError(400, `${where} is too long`);
  return { type: 'text', value };
};

/** Check the team filled every variable the template needs. */
function validateFill(tpl, input = {}) {
  const params = [];
  const given = Array.isArray(input.params) ? input.params : [];
  for (let i = 0; i < tpl.params; i += 1) params.push(valueSpec(given[i], `variable {{${i + 1}}}`));

  let header = null;
  const fmt = tpl.header?.format;
  if (fmt === 'TEXT' && tpl.header.hasVar) header = { kind: 'text', ...valueSpec(input.header, 'the header variable') };
  else if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(fmt)) {
    const link = String(input.headerLink || '').trim();
    if (!/^https:\/\/\S+$/i.test(link)) throw new CampaignError(400, `This template has a ${fmt.toLowerCase()} header — paste a public https:// link to it`);
    header = { kind: fmt.toLowerCase(), link };
  }

  const urlParams = [];
  for (const b of tpl.buttons || []) {
    if (!b.hasVar) continue;
    const text = String(input.urlParams?.[b.index] ?? '').trim();
    if (!text) throw new CampaignError(400, `Fill in the end of the “${b.text}” link`);
    urlParams.push({ index: b.index, text: clip(text, 2000) });
  }
  return { params, header, urlParams };
}

const valueFor = (spec, recipient) => (spec.type === 'name' ? (firstName(recipient.name) || spec.fallback) : spec.value);

/** The exact values sent to one recipient. */
function resolve(fill, recipient) {
  const params = fill.params.map((p) => valueFor(p, recipient));
  const header = !fill.header ? null
    : fill.header.kind === 'text' ? { type: 'text', text: valueFor(fill.header, recipient) }
      : { type: fill.header.kind, link: fill.header.link };
  return { params, header, urlParams: fill.urlParams || [] };
}

async function approvedTemplate(name, language) {
  const tr = await templates.getTemplates({ fresh: true });
  if (!tr.ok) throw new CampaignError(tr.code === 'no_waba' ? 400 : 502, tr.error || 'Could not load templates from WhatsApp', tr.code);
  const tpl = tr.templates.find((t) => t.name === name && t.language === language);
  if (!tpl) throw new CampaignError(400, 'Pick a template');
  if (tpl.status !== 'APPROVED') throw new CampaignError(400, 'That template isn’t approved by Meta yet');
  return tpl;
}

// ─── create / send ───────────────────────────────────────────────────────────

function parseSendAt(v) {
  if (v === undefined || v === null || v === '') return null;
  const t = new Date(v);
  if (Number.isNaN(t.getTime())) throw new CampaignError(400, 'Pick a valid date and time');
  if (t.getTime() < Date.now() + 60 * 1000) throw new CampaignError(400, 'Schedule it at least a minute from now — or choose Send now');
  if (t.getTime() > Date.now() + MAX_SCHEDULE_MS) throw new CampaignError(400, 'Campaigns can be scheduled up to 30 days ahead');
  return t;
}

/**
 * Create a campaign and snapshot its recipients. Starting it is the caller's
 * job (start()) so tests can await the run.
 */
async function createCampaign(input = {}, user) {
  const name = String(input.name || '').trim().slice(0, 80);
  if (!name) throw new CampaignError(400, 'Give the campaign a name');
  const tpl = await approvedTemplate(String(input.template?.name || ''), String(input.template?.language || ''));
  const fill = validateFill(tpl, input);
  const sendAt = parseSendAt(input.sendAt);
  const audience = await buildAudience(input.audience || {});
  const list = audience.recipients;
  if (!list.length) throw new CampaignError(400, 'Nobody to send to — choose who should get this campaign');
  if (list.length > MAX_RECIPIENTS) throw new CampaignError(400, `A campaign can go to at most ${MAX_RECIPIENTS.toLocaleString('en-IN')} people — narrow the audience`);

  const ref = db.collection(COLL).doc();
  const now = new Date();
  await ref.set({
    name,
    template: { name: tpl.name, language: tpl.language, category: tpl.category, body: tpl.body, header: tpl.header, footer: tpl.footer, buttons: tpl.buttons },
    fill,
    audience: { sources: (input.audience?.sources || []).filter((s) => SOURCES.includes(s)), stats: audience.stats },
    status: 'preparing',
    scheduledAt: sendAt,
    counts: { total: list.length, sent: 0, delivered: 0, read: 0, failed: 0, skipped: 0, replied: 0 },
    createdAt: now,
    createdBy: staffOf(user),
    startedAt: null,
    finishedAt: null,
    lastError: null,
  });
  for (let i = 0; i < list.length; i += WRITE_BATCH) {
    const batch = db.batch();
    for (const p of list.slice(i, i + WRITE_BATCH)) {
      batch.set(recipientsOf(ref.id).doc(p.waId), { waId: p.waId, name: p.name, source: p.source, status: 'pending' });
    }
    await batch.commit();
  }
  await ref.set({ status: sendAt ? 'scheduled' : 'sending' }, { merge: true });
  return getCampaign(ref.id);
}

const running = new Map(); // id → the run in progress

async function bumpCounts(id, fields) {
  const counts = {};
  for (const [k, v] of Object.entries(fields)) if (v) counts[k] = increment(v);
  if (Object.keys(counts).length) await campaignRef(id).set({ counts }, { merge: true });
}

/**
 * Send to every pending recipient; resumes after a restart. A second call while
 * a run is in progress returns that run instead of starting another.
 */
function runCampaign(id) {
  if (running.has(id)) return running.get(id);
  const run = sendAll(id).finally(() => running.delete(id));
  running.set(id, run);
  return run;
}

async function sendAll(id) {
  try {
    const snap = await campaignRef(id).get();
    if (!snap.exists) return;
    const c = snap.data();
    if (!['sending', 'scheduled'].includes(c.status)) return;
    await campaignRef(id).set({ status: 'sending', startedAt: c.startedAt || new Date(), lastError: null }, { merge: true });

    // Interrupted mid-send (restart): we can't know if WhatsApp got it — don't risk a duplicate.
    const stuck = await recipientsOf(id).where('status', '==', 'sending').get();
    for (const d of stuck.docs) {
      await d.ref.set({ status: 'failed', error: 'Interrupted while sending — not retried, to avoid sending twice' }, { merge: true });
    }
    if (stuck.size) await bumpCounts(id, { failed: stuck.size });

    let fails = 0;
    for (;;) {
      const live = (await campaignRef(id).get()).data();
      if (live.status !== 'sending') return; // cancelled or paused
      const batch = await recipientsOf(id).where('status', '==', 'pending').limit(SEND_BATCH).get();
      if (batch.empty) break;
      for (const d of batch.docs) {
        const r = d.data();
        const conv = await store.getConversation(r.waId);
        if (conv?.optedOut) {
          await d.ref.set({ status: 'skipped', error: 'Opted out (replied STOP)' }, { merge: true });
          await bumpCounts(id, { skipped: 1 });
          continue;
        }
        const v = resolve(c.fill, r);
        await d.ref.set({ status: 'sending' }, { merge: true });
        const res = await api.sendMessage(r.waId, api.build.template(c.template.name, c.template.language, v.params, { header: v.header, urlParams: v.urlParams }));
        // Recipient first: a delivery webhook can only match once the message is stored below.
        await d.ref.set({ status: res.ok ? 'sent' : 'failed', wamid: res.wamid || null, error: res.ok ? null : clip(res.error, 300), sentAt: new Date() }, { merge: true });
        await store.recordOutbound(r.waId, {
          from: 'campaign',
          type: 'template',
          text: templates.render(c.template.body, v.params),
          wamid: res.wamid || null,
          error: res.ok ? null : res.error,
          template: { name: c.template.name, language: c.template.language, params: v.params },
          campaignId: id,
        }).catch((err) => log.warn('whatsapp.campaign_record_failed', { id, err }));
        await bumpCounts(id, { [res.ok ? 'sent' : 'failed']: 1 });
        fails = res.ok ? 0 : fails + 1;
        if (fails >= PAUSE_AFTER_FAILS) {
          await campaignRef(id).set({ status: 'paused', lastError: clip(`Paused after ${fails} failed messages in a row. Last error: ${res.error || 'unknown'}`, 400) }, { merge: true });
          log.warn('whatsapp.campaign_paused', { id, error: res.error });
          return;
        }
        if (settings.gapMs) await sleep(settings.gapMs);
      }
    }
    await campaignRef(id).set({ status: 'done', finishedAt: new Date() }, { merge: true });
    log.info('whatsapp.campaign_done', { id });
  } catch (err) {
    log.error('whatsapp.campaign_failed', { id, err });
    await campaignRef(id).set({ status: 'paused', lastError: 'Stopped by an unexpected error — press Resume to continue' }, { merge: true }).catch(() => {});
  }
}

/** Fire-and-forget start used by the API. */
const start = (id) => { runCampaign(id).catch(() => {}); };

async function requireCampaign(id) {
  const snap = await campaignRef(id).get();
  if (!snap.exists) throw new CampaignError(404, 'Campaign not found', 'not_found');
  return snap.data();
}

async function cancelCampaign(id) {
  const c = await requireCampaign(id);
  if (!['preparing', 'scheduled', 'sending', 'paused'].includes(c.status)) throw new CampaignError(409, 'This campaign has already finished');
  await campaignRef(id).set({ status: 'cancelled', finishedAt: new Date() }, { merge: true });
  return getCampaign(id);
}

async function resumeCampaign(id) {
  const c = await requireCampaign(id);
  if (c.status !== 'paused') throw new CampaignError(409, 'Only a paused campaign can be resumed');
  await campaignRef(id).set({ status: 'sending', lastError: null }, { merge: true });
  start(id);
  return getCampaign(id);
}

/** One test message to the team's own number, with sample values. */
async function sendTest(input = {}) {
  const to = normNumber(input.to);
  if (!to) throw new CampaignError(400, 'Enter the WhatsApp number to send the test to');
  const tpl = await approvedTemplate(String(input.template?.name || ''), String(input.template?.language || ''));
  const fill = validateFill(tpl, input);
  const conv = await store.getConversation(to);
  const v = resolve(fill, { name: conv?.name || input.testName || '' });
  const r = await api.sendMessage(to, api.build.template(tpl.name, tpl.language, v.params, { header: v.header, urlParams: v.urlParams }));
  if (!r.ok) throw new CampaignError(502, r.error || 'WhatsApp did not accept the test message', r.code);
  return { to, preview: templates.render(tpl.body, v.params) };
}

// ─── webhooks → counters ─────────────────────────────────────────────────────

const DELIVERED = ['delivered', 'read'];

async function onStatus(id, waId, prev, next, error) {
  const inc = {};
  if (DELIVERED.includes(next) && !DELIVERED.includes(prev)) inc.delivered = 1;
  if (next === 'read') inc.read = 1;
  if (next === 'failed') inc.failed = 1;
  if (!Object.keys(inc).length) return;
  await Promise.all([
    bumpCounts(id, inc),
    recipientsOf(id).doc(waId).set({ status: next, ...(error ? { error: clip(error, 300) } : {}), statusAt: new Date() }, { merge: true }),
  ]);
}

async function onReply(id, waId) {
  await Promise.all([
    bumpCounts(id, { replied: 1 }),
    recipientsOf(id).doc(waId).set({ repliedAt: new Date() }, { merge: true }),
  ]);
}

// ─── reads ───────────────────────────────────────────────────────────────────

function serialize(id, c) {
  return {
    id,
    name: c.name,
    status: c.status,
    template: {
      name: c.template?.name, language: c.template?.language, category: c.template?.category, body: c.template?.body || '',
      header: c.template?.header || null, footer: c.template?.footer || null, buttons: c.template?.buttons || [],
    },
    fill: c.fill ? { params: c.fill.params || [], header: c.fill.header || null } : null,
    audience: c.audience || null,
    counts: { total: 0, sent: 0, delivered: 0, read: 0, failed: 0, skipped: 0, replied: 0, ...(c.counts || {}) },
    scheduledAt: store.iso(c.scheduledAt),
    createdAt: store.iso(c.createdAt),
    startedAt: store.iso(c.startedAt),
    finishedAt: store.iso(c.finishedAt),
    createdBy: c.createdBy || null,
    lastError: c.lastError || null,
  };
}

async function getCampaign(id) {
  const snap = await campaignRef(id).get();
  if (!snap.exists) throw new CampaignError(404, 'Campaign not found', 'not_found');
  return serialize(id, snap.data());
}

async function listCampaigns(limit = 50) {
  const snap = await db.collection(COLL).orderBy('createdAt', 'desc').limit(limit).get();
  return snap.docs.map((d) => serialize(d.id, d.data()));
}

const RECIPIENT_STATUSES = ['pending', 'sending', 'sent', 'delivered', 'read', 'failed', 'skipped'];

async function campaignDetail(id, { status } = {}) {
  const campaign = await getCampaign(id);
  let q = recipientsOf(id);
  if (RECIPIENT_STATUSES.includes(status)) q = q.where('status', '==', status);
  const snap = await q.limit(1000).get();
  const recipients = snap.docs.map((d) => {
    const r = d.data();
    return {
      waId: r.waId || d.id,
      name: r.name || null,
      source: r.source || null,
      status: r.status,
      error: r.error || null,
      sentAt: store.iso(r.sentAt),
      repliedAt: store.iso(r.repliedAt),
    };
  });
  return { campaign, recipients };
}

// ─── scheduler (started from index.js) ───────────────────────────────────────

async function tick() {
  const snap = await db.collection(COLL).where('status', 'in', ['scheduled', 'sending']).get();
  for (const d of snap.docs) {
    const c = d.data();
    if (running.has(d.id)) continue;
    if (c.status === 'sending' || store.ms(c.scheduledAt) <= Date.now()) start(d.id);
  }
}

let timer = null;
function startScheduler(everyMs = 60 * 1000) {
  if (timer) return;
  const run = () => tick().catch((err) => log.error('whatsapp.campaign_scheduler_failed', { err }));
  setTimeout(run, 20 * 1000).unref(); // also resumes campaigns interrupted by a restart
  timer = setInterval(run, everyMs);
  timer.unref();
  log.info('cron.whatsapp_campaigns_scheduled', { everyMs });
}

module.exports = {
  SOURCES,
  MAX_RECIPIENTS,
  CampaignError,
  normNumber,
  parseManual,
  buildAudience,
  validateFill,
  resolve,
  createCampaign,
  runCampaign,
  start,
  cancelCampaign,
  resumeCampaign,
  sendTest,
  onStatus,
  onReply,
  getCampaign,
  listCampaigns,
  campaignDetail,
  startScheduler,
  _tick: tick,
  _settings: settings,
};
