/**
 * whatsappController.js — Meta webhook + Admin → WhatsApp API.
 *
 * Webhook (public, called by Meta):
 *   GET  /api/whatsapp/webhook   verification handshake (WHATSAPP_VERIFY_TOKEN)
 *   POST /api/whatsapp/webhook   messages + delivery statuses. The raw body is
 *        HMAC-checked against X-Hub-Signature-256 with WHATSAPP_APP_SECRET, we
 *        answer 200 at once (Meta retries slow webhooks) and process after.
 *
 * Admin (staff/admin; settings + connection actions admin-only) — see routes.
 */
'use strict';

const crypto = require('crypto');
const db = require('../config/firebase');
const log = require('../lib/logger');
const { createAuditLog } = require('../services/auditService');
const api = require('../services/waCloudApi');
const store = require('../services/waStore');
const settingsSvc = require('../services/waSettings');
const inbox = require('../services/waInbox');
const bot = require('../services/waBot');
const tpls = require('../services/waTemplates');
const flowSvc = require('../services/waFlow');
const campaigns = require('../services/waCampaigns');
const { toWaNumber } = require('../services/whatsappService');

const env = (k) => String(process.env[k] || '').trim();
const STATUS_DOC = () => db.collection('waSettings').doc('status');

// ─── webhook ─────────────────────────────────────────────────────────────────

exports.verifyWebhook = (req, res) => {
  const mode = req.query['hub.mode'];
  const token = String(req.query['hub.verify_token'] || '');
  const challenge = String(req.query['hub.challenge'] || '');
  const expected = env('WHATSAPP_VERIFY_TOKEN');
  const ok = mode === 'subscribe' && expected && token.length === expected.length
    && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
  if (!ok) {
    log.warn('whatsapp.webhook_verify_failed', { ip: req.ip, configured: !!expected });
    return res.status(403).json({ success: false, error: 'Verification failed' });
  }
  log.info('whatsapp.webhook_verified');
  res.set('Content-Type', 'text/plain');
  return res.status(200).send(challenge.slice(0, 200));
};

function validSignature(raw, header, secret) {
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
  const got = String(header || '');
  return got.length === expected.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

let lastNoted = 0;
/** Remember when Meta last reached us (shown on the Connection tab). Throttled. */
function noteWebhook(kind) {
  if (Date.now() - lastNoted < 60 * 1000) return;
  lastNoted = Date.now();
  STATUS_DOC().set({ lastWebhookAt: new Date(), lastWebhookKind: kind }, { merge: true }).catch(() => {});
}

/** Handle one parsed webhook payload. Exported for tests. */
async function processWebhook(body) {
  if (body?.object !== 'whatsapp_business_account') return;
  const ourPhoneId = env('WHATSAPP_PHONE_NUMBER_ID');
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      if (change.field !== 'messages') continue;
      const v = change.value || {};
      if (ourPhoneId && v.metadata?.phone_number_id && String(v.metadata.phone_number_id) !== ourPhoneId) {
        log.warn('whatsapp.webhook_other_number', { phoneNumberId: v.metadata.phone_number_id });
        continue;
      }
      const names = new Map((v.contacts || []).map((c) => [String(c.wa_id), c.profile?.name || null]));
      for (const st of v.statuses || []) {
        noteWebhook('status');
        await store.applyStatus(st).catch((err) => log.warn('whatsapp.status_failed', { err }));
      }
      const jobs = [];
      for (const msg of v.messages || []) {
        const waId = String(msg.from || '');
        if (!/^\d{8,15}$/.test(waId) || !msg.id) continue;
        noteWebhook('message');
        jobs.push(bot.handleInbound({ waId, profileName: names.get(waId), message: msg }));
      }
      await Promise.all(jobs);
    }
  }
}
exports.processWebhook = processWebhook;

exports.receiveWebhook = (req, res) => {
  const secret = env('WHATSAPP_APP_SECRET');
  if (!secret) {
    log.warn('whatsapp.webhook_not_configured', { note: 'Set WHATSAPP_APP_SECRET to accept WhatsApp webhooks' });
    return res.status(503).json({ success: false, error: 'WhatsApp webhook is not configured' });
  }
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!validSignature(raw, req.get('x-hub-signature-256'), secret)) {
    log.warn('whatsapp.webhook_bad_signature', { ip: req.ip });
    return res.status(401).json({ success: false, error: 'Invalid signature' });
  }
  let body;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return res.status(400).json({ success: false, error: 'Invalid JSON' });
  }
  res.status(200).json({ success: true });
  setImmediate(() => processWebhook(body).catch((err) => log.error('whatsapp.webhook_failed', { err })));
  return undefined;
};

// ─── admin: helpers ──────────────────────────────────────────────────────────

const WA_ID = /^\d{8,15}$/;
const DOC_ID = /^[A-Za-z0-9]{10,40}$/;
const fail = (res, status, error, code) => res.status(status).json({ success: false, error, ...(code ? { code } : {}) });

function handle(fn) {
  return async (req, res) => {
    try {
      if (req.params.waId !== undefined && !WA_ID.test(req.params.waId)) return fail(res, 400, 'Invalid WhatsApp number');
      if (req.params.id !== undefined && !DOC_ID.test(req.params.id)) return fail(res, 400, 'Invalid campaign id');
      res.set('Cache-Control', 'private, no-store');
      return await fn(req, res);
    } catch (err) {
      if (err instanceof inbox.InboxError || err instanceof campaigns.CampaignError) return fail(res, err.status, err.message, err.code);
      log.error('whatsapp.admin_failed', { requestId: req.id, path: req.originalUrl, err });
      return fail(res, 500, 'Something went wrong. Please try again.');
    }
  };
}

const audit = (req, action, resourceId, newState) => createAuditLog({
  adminId: req.user?.uid, adminEmail: req.user?.email || 'unknown', action, resourceId, previousState: null, newState: newState || null, ipAddress: req.ip,
});

// Graph lookups shown on the Connection tab change rarely — cache briefly.
const graphCache = new Map();
async function cached(key, ms, fn) {
  const hit = graphCache.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.value;
  const value = await fn();
  graphCache.set(key, { at: Date.now(), value });
  return value;
}

// ─── admin: overview / connection ────────────────────────────────────────────

exports.overview = handle(async (req, res) => {
  const fresh = req.query.refresh === '1';
  if (fresh) graphCache.clear();
  const origin = (process.env.API_PUBLIC_URL || process.env.DOMAIN || '').replace(/\/+$/, '');
  const [statusSnap, convs, phone, subscription] = await Promise.all([
    STATUS_DOC().get(),
    store.listConversations({ limit: 300 }),
    api.isEnabled() ? cached('phone', 5 * 60 * 1000, () => api.phoneNumberInfo()) : null,
    api.isEnabled() && env('WHATSAPP_BUSINESS_ACCOUNT_ID') ? cached('subs', 5 * 60 * 1000, () => api.subscribedApps()) : null,
  ]);
  const status = statusSnap.exists ? statusSnap.data() : {};
  res.json({
    success: true,
    data: {
      configured: {
        token: !!env('WHATSAPP_TOKEN'),
        phoneNumberId: !!env('WHATSAPP_PHONE_NUMBER_ID'),
        businessAccountId: !!env('WHATSAPP_BUSINESS_ACCOUNT_ID'),
        appSecret: !!env('WHATSAPP_APP_SECRET'),
        verifyToken: !!env('WHATSAPP_VERIFY_TOKEN'),
        adminNumbers: env('WHATSAPP_ADMIN_NUMBERS').split(',').map(toWaNumber).filter(Boolean).length,
        templates: {
          adminOrder: env('WHATSAPP_TEMPLATE_ADMIN_ORDER') || null,
          customerOrder: env('WHATSAPP_TEMPLATE_CUSTOMER_ORDER') || null,
          customerStatus: env('WHATSAPP_TEMPLATE_CUSTOMER_STATUS') || null,
          adminHandoff: env('WHATSAPP_TEMPLATE_ADMIN_HANDOFF') || null,
        },
      },
      webhookUrl: origin ? `${origin}/api/whatsapp/webhook` : null,
      lastWebhookAt: store.iso(status.lastWebhookAt),
      phone: phone ? (phone.ok ? { ok: true, ...phone.data } : { ok: false, error: phone.error }) : null,
      subscription: subscription ? (subscription.ok ? { ok: true, subscribed: subscription.apps.length > 0, apps: subscription.apps.map((a) => a.name || a.id).filter(Boolean) } : { ok: false, error: subscription.error }) : null,
      counts: {
        conversations: convs.length,
        open: convs.filter((c) => c.status !== 'closed').length,
        needsHuman: convs.filter((c) => c.needsHuman && c.status !== 'closed').length,
        unread: convs.reduce((s, c) => s + (Number(c.unread) || 0), 0),
      },
    },
  });
});

// ─── admin: templates ────────────────────────────────────────────────────────

exports.templates = handle(async (req, res) => {
  const r = await tpls.getTemplates({ fresh: req.query.refresh === '1' });
  if (!r.ok) return fail(res, r.code === 'no_waba' ? 400 : 502, r.error, r.code);
  res.json({ success: true, data: r.templates });
});

exports.templateOptions = handle(async (req, res) => {
  res.json({ success: true, data: { languages: tpls.LANGUAGES, categories: tpls.CATEGORIES } });
});

exports.createTemplate = handle(async (req, res) => {
  const { payload, errors } = tpls.validateDraft(req.body || {});
  if (errors.length) return fail(res, 400, errors.join('. '), 'invalid_template');
  const r = await api.createTemplate(payload);
  tpls.clearCache();
  audit(req, 'WHATSAPP_TEMPLATE_CREATE', payload.name, { language: payload.language, category: payload.category, ok: r.ok });
  if (!r.ok) return fail(res, r.code === 'no_waba' ? 400 : 502, r.error || 'Meta did not accept the template', r.code);
  return res.json({ success: true, message: 'Sent to Meta for review', data: { id: r.id, name: payload.name, status: r.status, category: r.category } });
});

exports.deleteTemplate = handle(async (req, res) => {
  const name = String(req.params.name || '');
  const id = String(req.query.id || '');
  if (!TEMPLATE_NAME.test(name)) return fail(res, 400, 'Invalid template name');
  if (id && !/^\d{1,30}$/.test(id)) return fail(res, 400, 'Invalid template id');
  const used = Object.entries({
    WHATSAPP_TEMPLATE_ADMIN_ORDER: env('WHATSAPP_TEMPLATE_ADMIN_ORDER'),
    WHATSAPP_TEMPLATE_CUSTOMER_ORDER: env('WHATSAPP_TEMPLATE_CUSTOMER_ORDER'),
    WHATSAPP_TEMPLATE_CUSTOMER_STATUS: env('WHATSAPP_TEMPLATE_CUSTOMER_STATUS'),
    WHATSAPP_TEMPLATE_ADMIN_HANDOFF: env('WHATSAPP_TEMPLATE_ADMIN_HANDOFF'),
  }).find(([, v]) => v === name);
  if (used) return fail(res, 409, `The website sends this template automatically (${used[0]}) — change that setting first`, 'template_in_use');
  const r = await api.deleteTemplate(name, id || null);
  tpls.clearCache();
  audit(req, 'WHATSAPP_TEMPLATE_DELETE', name, { id: id || null, ok: r.ok });
  if (!r.ok) return fail(res, r.code === 'no_waba' ? 400 : 502, r.error || 'Meta did not delete the template', r.code);
  return res.json({ success: true, message: 'Template deleted' });
});

// ─── admin: campaigns ────────────────────────────────────────────────────────

exports.listCampaigns = handle(async (req, res) => {
  res.json({ success: true, data: await campaigns.listCampaigns(50) });
});

exports.campaignAudience = handle(async (req, res) => {
  const a = await campaigns.buildAudience(req.body || {});
  res.json({
    success: true,
    data: {
      ...a.stats,
      max: campaigns.MAX_RECIPIENTS,
      sample: a.recipients.slice(0, 6).map((r) => ({ waId: r.waId, name: r.name, source: r.source })),
    },
  });
});

exports.campaignTest = handle(async (req, res) => {
  const r = await campaigns.sendTest(req.body || {});
  audit(req, 'WHATSAPP_CAMPAIGN_TEST', r.to, { template: req.body?.template?.name || null });
  res.json({ success: true, message: 'Test sent', data: r });
});

exports.createCampaign = handle(async (req, res) => {
  const c = await campaigns.createCampaign(req.body || {}, req.user);
  if (c.status === 'sending') campaigns.start(c.id);
  audit(req, 'WHATSAPP_CAMPAIGN_CREATE', c.id, { name: c.name, template: c.template.name, recipients: c.counts.total, scheduledAt: c.scheduledAt });
  res.status(201).json({ success: true, message: c.status === 'scheduled' ? 'Campaign scheduled' : 'Campaign is sending', data: c });
});

exports.getCampaign = handle(async (req, res) => {
  res.json({ success: true, data: await campaigns.campaignDetail(req.params.id, { status: String(req.query.status || '') }) });
});

exports.cancelCampaign = handle(async (req, res) => {
  const c = await campaigns.cancelCampaign(req.params.id);
  audit(req, 'WHATSAPP_CAMPAIGN_CANCEL', c.id, { sent: c.counts.sent });
  res.json({ success: true, message: 'Campaign cancelled', data: c });
});

exports.resumeCampaign = handle(async (req, res) => {
  const c = await campaigns.resumeCampaign(req.params.id);
  audit(req, 'WHATSAPP_CAMPAIGN_RESUME', c.id, null);
  res.json({ success: true, message: 'Campaign resumed', data: c });
});

// ─── admin: overview numbers ─────────────────────────────────────────────────

const STAT_KEYS = { in: 'in', out: 'out', bot: 'outBot', staff: 'outStaff', campaign: 'outCampaign', system: 'outSystem', newChats: 'newChats', handoffs: 'handoffs', delivered: 'delivered', read: 'read', failed: 'failed' };

exports.stats = handle(async (req, res) => {
  const days = Math.min(Math.max(Number(req.query.days) || 14, 7), 60);
  const dates = [];
  for (let i = days - 1; i >= 0; i -= 1) dates.push(store.istDay(new Date(Date.now() - i * 24 * 60 * 60 * 1000)));
  const [snaps, convs, recent] = await Promise.all([
    db.getAll(...dates.map((d) => db.collection(store.STATS).doc(d))),
    store.listConversations({ limit: 500 }),
    campaigns.listCampaigns(5),
  ]);
  const series = dates.map((date, i) => {
    const v = snaps[i].exists ? snaps[i].data() : {};
    return Object.fromEntries([['date', date], ...Object.entries(STAT_KEYS).map(([k, f]) => [k, Number(v[f]) || 0])]);
  });
  const open = convs.filter((c) => c.status !== 'closed');
  const waiting = open.filter((c) => c.needsHuman).sort((a, b) => store.ms(a.handoffAt) - store.ms(b.handoffAt));
  const reasons = {};
  for (const c of waiting) reasons[c.handoffReason || 'other'] = (reasons[c.handoffReason || 'other'] || 0) + 1;
  res.json({
    success: true,
    data: {
      series,
      conversations: {
        total: convs.length,
        open: open.length,
        needsHuman: waiting.length,
        withTeam: open.filter((c) => c.mode === 'human').length,
        bot: open.filter((c) => c.mode !== 'human').length,
        closed: convs.length - open.length,
        unread: convs.reduce((s, c) => s + (Number(c.unread) || 0), 0),
        optedOut: convs.filter((c) => c.optedOut).length,
      },
      waiting: waiting.slice(0, 6).map(store.serializeConversation),
      reasons,
      campaigns: recent,
    },
  });
});

exports.testMessage = handle(async (req, res) => {
  const raw = String(req.body.to || '').replace(/\D/g, '');
  const to = toWaNumber(raw) || (WA_ID.test(raw) ? raw : null);
  if (!to) return fail(res, 400, 'Enter a WhatsApp number with country code, e.g. 9198xxxxxxxx');
  const useText = req.body.mode === 'text';
  // hello_world is pre-approved on every new WhatsApp Business Account.
  const msg = useText
    ? api.build.text('✅ Test message from the Alimenture WhatsApp bot. If you can read this, sending works.')
    : api.build.template(req.body.template || 'hello_world', req.body.language || 'en_US');
  const r = await api.sendMessage(to, msg);
  await store.recordOutbound(to, {
    from: 'staff', type: msg.type, text: useText ? msg.text.body : `[template ${msg.template.name}]`, wamid: r.wamid || null,
    error: r.ok ? null : r.error, staff: { uid: req.user.uid, name: req.user.name || req.user.email || 'Admin' },
  }).catch(() => {});
  audit(req, 'WHATSAPP_TEST_MESSAGE', to, { mode: useText ? 'text' : 'template', ok: r.ok });
  if (!r.ok) return fail(res, 502, r.error || 'WhatsApp did not accept the message', r.code);
  return res.json({ success: true, data: { wamid: r.wamid } });
});

exports.subscribeApp = handle(async (req, res) => {
  const r = await api.subscribeApp();
  graphCache.delete('subs');
  audit(req, 'WHATSAPP_SUBSCRIBE_APP', env('WHATSAPP_BUSINESS_ACCOUNT_ID') || 'waba', { ok: r.ok });
  if (!r.ok) return fail(res, r.code === 'no_waba' ? 400 : 502, r.error, r.code);
  return res.json({ success: true, message: 'App subscribed to WhatsApp webhooks' });
});

// ─── admin: settings ─────────────────────────────────────────────────────────

exports.getSettings = handle(async (req, res) => {
  const s = await settingsSvc.getSettings();
  res.json({
    success: true,
    data: { ...s, updatedAt: store.iso(s.updatedAt), hoursLabel: settingsSvc.hoursLabel(s), openNow: settingsSvc.isOpenNow(s) },
  });
});

exports.updateSettings = handle(async (req, res) => {
  const { patch, errors } = settingsSvc.sanitize(req.body || {});
  if (errors.length) return fail(res, 400, errors.join('. '));
  if (!Object.keys(patch).length) return fail(res, 400, 'Nothing to save');
  const s = await settingsSvc.saveSettings(patch, req.user?.email || req.user?.uid);
  audit(req, 'UPDATE_WHATSAPP_SETTINGS', 'bot', { fields: Object.keys(patch) });
  res.json({ success: true, message: 'WhatsApp bot settings saved', data: { ...s, updatedAt: store.iso(s.updatedAt), hoursLabel: settingsSvc.hoursLabel(s), openNow: settingsSvc.isOpenNow(s) } });
});

// ─── admin: flow ─────────────────────────────────────────────────────────────

const serializeFlow = (f) => {
  const { updatedAt, updatedBy, ...rest } = f;
  return { ...rest, updatedAt: store.iso(updatedAt), updatedBy: updatedBy || null };
};

exports.getFlow = handle(async (req, res) => {
  const [flow, s] = await Promise.all([flowSvc.getFlow(), settingsSvc.getSettings()]);
  res.json({
    success: true,
    data: {
      flow: serializeFlow(flow),
      defaults: flowSvc.defaults(s.welcomeMessage),
      builtins: flowSvc.BUILTINS,
      limits: flowSvc.LIMITS,
      catalogueEnabled: s.catalogueEnabled,
    },
  });
});

exports.updateFlow = handle(async (req, res) => {
  const { flow, errors } = flowSvc.sanitizeFlow(req.body || {});
  if (errors.length) return fail(res, 400, errors.slice(0, 6).join('. '), 'invalid_flow');
  const saved = await flowSvc.saveFlow(flow, req.user?.email || req.user?.uid);
  audit(req, 'UPDATE_WHATSAPP_FLOW', 'flow', { menu: flow.menu.length, steps: flow.steps.length, keywords: flow.keywords.length });
  res.json({ success: true, message: 'Flow saved', data: { flow: serializeFlow(saved) } });
});

// ─── admin: inbox ────────────────────────────────────────────────────────────

const FILTERS = ['all', 'needs_human', 'human', 'bot', 'closed'];

exports.listConversations = handle(async (req, res) => {
  const filter = FILTERS.includes(req.query.filter) ? req.query.filter : 'all';
  const q = String(req.query.q || '').slice(0, 60);
  const list = await store.listConversations({ filter, q });
  res.json({ success: true, data: list.map(store.serializeConversation) });
});

exports.getConversation = handle(async (req, res) => {
  res.json({ success: true, data: await inbox.detail(req.params.waId) });
});

exports.reply = handle(async (req, res) => {
  const text = String(req.body.text || '').trim();
  if (!text) return fail(res, 400, 'Type a message first');
  if (text.length > 4096) return fail(res, 400, 'Messages can be at most 4096 characters');
  res.json({ success: true, data: await inbox.reply(req.params.waId, text, req.user) });
});

const TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;
const LANG = /^[a-z]{2,3}(_[A-Z]{2})?$/;

exports.sendTemplate = handle(async (req, res) => {
  const { name, language } = req.body;
  const params = Array.isArray(req.body.params) ? req.body.params : [];
  if (!TEMPLATE_NAME.test(String(name || ''))) return fail(res, 400, 'Pick a template');
  if (!LANG.test(String(language || ''))) return fail(res, 400, 'Invalid template language');
  if (params.length > 20 || params.some((p) => typeof p !== 'string' || !p.trim() || p.length > 1000)) {
    return fail(res, 400, 'Fill in every template field (up to 1000 characters each)');
  }
  res.json({ success: true, data: await inbox.sendTemplate(req.params.waId, { name, language, params: params.map((p) => p.trim()) }, req.user) });
});

exports.takeOver = handle(async (req, res) => {
  res.json({ success: true, data: await inbox.takeOver(req.params.waId, req.user) });
});

exports.resolve = handle(async (req, res) => {
  res.json({ success: true, data: await inbox.resolve(req.params.waId) });
});

exports.markRead = handle(async (req, res) => {
  res.json({ success: true, data: await inbox.markRead(req.params.waId) });
});

const MEDIA_ID = /^\d{5,40}$/;
const INLINE_TYPES = /^(image\/(jpeg|png|webp|gif)|audio\/[\w.+-]+|video\/(mp4|3gpp))$/;
const MEDIA_MAX_BYTES = 25 * 1024 * 1024;

/** Stream a photo / file a customer sent (staff only). */
exports.media = async (req, res) => {
  try {
    if (!MEDIA_ID.test(req.params.mediaId)) return fail(res, 400, 'Invalid media id');
    const r = await api.downloadMedia(req.params.mediaId);
    if (!r.ok) return fail(res, r.status === 404 ? 404 : 502, 'This file is no longer available from WhatsApp');
    if (Number(r.size) > MEDIA_MAX_BYTES) return fail(res, 413, 'File too large to preview');
    const buf = Buffer.from(await r.res.arrayBuffer());
    const mime = String(r.mime || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    res.set({
      'Content-Type': INLINE_TYPES.test(mime) ? mime : 'application/octet-stream',
      'Content-Length': String(buf.length),
      'Content-Disposition': INLINE_TYPES.test(mime) ? 'inline' : `attachment; filename="whatsapp-${req.params.mediaId}"`,
      'Cache-Control': 'private, max-age=3600',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    return res.end(buf);
  } catch (err) {
    log.error('whatsapp.media_failed', { requestId: req.id, err });
    if (!res.headersSent) return fail(res, 500, 'Could not load the file');
    return undefined;
  }
};
