/**
 * waCloudApi.js — client for the WhatsApp Business Cloud API (Meta Graph API)
 * used by the two-way bot (services/waBot.js) and the admin WhatsApp inbox.
 *
 * Credentials come from env (see .env.example → WhatsApp). Every call resolves
 * to { ok, ... } and never throws, so a WhatsApp outage can't break a request.
 *
 * The message builders below clip every field to Meta's documented limits
 * (button titles 20 chars, list rows 24/72, body 1024/4096 …) — an over-long
 * field makes Meta reject the whole message.
 */
'use strict';

const log = require('../lib/logger');

const GRAPH = 'https://graph.facebook.com';
const TIMEOUT_MS = 10000;

const env = (k) => String(process.env[k] || '').trim();
const graphVersion = () => env('WHATSAPP_GRAPH_VERSION') || 'v21.0';
const phoneNumberId = () => env('WHATSAPP_PHONE_NUMBER_ID');
const wabaId = () => env('WHATSAPP_BUSINESS_ACCOUNT_ID');
const isEnabled = () => !!(env('WHATSAPP_TOKEN') && phoneNumberId());

/** Trim to `max` characters (code points, so emoji aren't split). */
function clip(s, max) {
  const chars = [...String(s ?? '').trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

/** "Something went wrong" + 131000 → "Something went wrong (error 131000)": WhatsApp's own code, to look up. */
function withCode(text, code) {
  const t = String(text || '').trim() || 'Message failed';
  if (!/^\d{1,7}$/.test(String(code ?? '')) || t.includes(String(code))) return t;
  return `${t} (error ${code})`;
}

/**
 * Raw Graph API call. `raw: true` returns the fetch Response (media downloads).
 * @returns {Promise<{ok:boolean, data?:any, res?:Response, status?:number, code?:any, error?:string}>}
 */
async function graph(path, { method = 'GET', body, raw = false } = {}) {
  if (!isEnabled()) return { ok: false, code: 'not_configured', error: 'WhatsApp is not configured' };
  const url = /^https:\/\//.test(path) ? path : `${GRAPH}/${graphVersion()}/${String(path).replace(/^\/+/, '')}`;
  const headers = { Authorization: `Bearer ${env('WHATSAPP_TOKEN')}` };
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  try {
    const res = await fetch(url, { method, headers, body: payload, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (raw) return res.ok ? { ok: true, res } : { ok: false, status: res.status, error: `HTTP ${res.status}` };
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const e = data?.error || {};
      return {
        ok: false,
        status: res.status,
        code: e.code,
        error: e.error_data?.details || e.error_user_msg || e.message || `HTTP ${res.status}`,
      };
    }
    return { ok: true, data };
  } catch (err) {
    return { ok: false, code: 'network', error: err?.name === 'TimeoutError' ? 'WhatsApp API timed out' : 'WhatsApp API unreachable' };
  }
}

/** Send one message object (built with the helpers below) to a WhatsApp id. */
async function sendMessage(to, message) {
  const r = await graph(`${phoneNumberId()}/messages`, {
    method: 'POST',
    body: { messaging_product: 'whatsapp', recipient_type: 'individual', to, ...message },
  });
  if (!r.ok) {
    log.warn('whatsapp.message_failed', { type: message?.type, status: r.status, code: r.code, error: r.error });
    return { ...r, error: withCode(r.error, r.code) };
  }
  return { ok: true, wamid: r.data?.messages?.[0]?.id || null };
}

let typingSupported = true;
/**
 * Blue ticks on a customer's message; with { typing: true } the customer also sees
 * "typing…" until our reply arrives (max 25 s). If Meta rejects the typing indicator
 * (older Graph versions), it is switched off and plain read receipts continue.
 */
async function markRead(wamid, { typing = false } = {}) {
  const body = { messaging_product: 'whatsapp', status: 'read', message_id: wamid };
  if (typing && typingSupported) body.typing_indicator = { type: 'text' };
  const r = await graph(`${phoneNumberId()}/messages`, { method: 'POST', body });
  if (!r.ok && body.typing_indicator && (r.code === 100 || /typing/i.test(String(r.error || '')))) {
    typingSupported = false;
    log.warn('whatsapp.typing_indicator_off', { status: r.status, code: r.code, error: r.error });
    delete body.typing_indicator;
    return graph(`${phoneNumberId()}/messages`, { method: 'POST', body });
  }
  return r;
}

/**
 * Upload a photo to WhatsApp (Media API) so messages can use it by id — Meta then
 * doesn't download it from us at send time. `url` is our own public JPEG/PNG.
 * Resolves to { ok, id } or { ok: false, error }. Never throws.
 */
async function uploadMedia(url) {
  if (!isEnabled()) return { ok: false, code: 'not_configured', error: 'WhatsApp is not configured' };
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return { ok: false, error: `photo HTTP ${res.status}` };
    const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (type !== 'image/jpeg' && type !== 'image/png') return { ok: false, error: `photo type ${type || 'unknown'} not supported` };
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 5 * 1024 * 1024) return { ok: false, error: 'photo empty or over 5 MB' };
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', type);
    form.append('file', new Blob([buf], { type }), type === 'image/png' ? 'photo.png' : 'photo.jpg');
    const up = await fetch(`${GRAPH}/${graphVersion()}/${phoneNumberId()}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env('WHATSAPP_TOKEN')}` },
      body: form,
      signal: AbortSignal.timeout(20000),
    });
    const data = await up.json().catch(() => ({}));
    if (!up.ok || !data?.id) return { ok: false, status: up.status, error: data?.error?.message || `HTTP ${up.status}` };
    return { ok: true, id: String(data.id) };
  } catch (err) {
    return { ok: false, error: err?.name === 'TimeoutError' ? 'upload timed out' : String(err?.message || err).slice(0, 200) };
  }
}

// ─── message builders (pure) ─────────────────────────────────────────────────

const text = (body, { previewUrl = true } = {}) => ({
  type: 'text',
  text: { body: clip(body, 4096), preview_url: previewUrl },
});

/** Image header: an uploaded media id when we have one (fast), else Meta fetches the link. */
const imageHeader = (imageId, imageUrl) => ({ type: 'image', image: imageId ? { id: imageId } : { link: imageUrl } });

const withChrome = (interactive, { header, footer, imageUrl, imageId } = {}) => {
  if (imageId || imageUrl) interactive.header = imageHeader(imageId, imageUrl);
  else if (header) interactive.header = { type: 'text', text: clip(header, 60) };
  if (footer) interactive.footer = { text: clip(footer, 60) };
  return { type: 'interactive', interactive };
};

/** Up to 3 quick-reply buttons: [{ id, title }]. */
const buttons = (body, items, opts = {}) => withChrome({
  type: 'button',
  body: { text: clip(body, 1024) },
  action: {
    buttons: items.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: clip(b.id, 256), title: clip(b.title, 20) } })),
  },
}, opts);

/** A list picker: sections [{ title, rows: [{ id, title, description }] }], 10 rows max in total. */
function list(body, buttonText, sections, opts = {}) {
  let left = 10;
  const secs = [];
  for (const s of sections) {
    const rows = (s.rows || []).slice(0, left).map((r) => ({
      id: clip(r.id, 200),
      title: clip(r.title, 24),
      ...(r.description ? { description: clip(r.description, 72) } : {}),
    }));
    left -= rows.length;
    if (rows.length) secs.push({ ...(s.title ? { title: clip(s.title, 24) } : {}), rows });
    if (left <= 0) break;
  }
  // Section titles are mandatory once there is more than one section.
  if (secs.length > 1) secs.forEach((s, i) => { if (!s.title) s.title = `Options ${i + 1}`; });
  return withChrome({
    type: 'list',
    body: { text: clip(body, 4096) },
    action: { button: clip(buttonText, 20), sections: secs },
  }, opts);
}

/** One call-to-action URL button, optionally under an image. */
function ctaUrl(body, displayText, url, { imageUrl, footer } = {}) {
  const interactive = {
    type: 'cta_url',
    body: { text: clip(body, 1024) },
    action: { name: 'cta_url', parameters: { display_text: clip(displayText, 20), url } },
  };
  if (imageUrl) interactive.header = { type: 'image', image: { link: imageUrl } };
  if (footer) interactive.footer = { text: clip(footer, 60) };
  return { type: 'interactive', interactive };
}

/**
 * Swipeable product cards (one message, 2–10 cards). Every card needs an image and the
 * same number of quick-reply buttons (max 2); card text ≤160 chars with at most 2 line
 * breaks; the body above the cards is required.
 *   cards: [{ imageUrl, imageId?, text, buttons: [{ id, title }] }]  (imageId = uploaded media)
 */
function carousel(body, cards) {
  return {
    type: 'interactive',
    interactive: {
      type: 'carousel',
      body: { text: clip(body, 1024) },
      action: {
        cards: cards.slice(0, 10).map((c, i) => ({
          card_index: i,
          type: 'cta_url', // Meta's card type for quick-reply cards too
          header: imageHeader(c.imageId, c.imageUrl),
          body: { text: clip(String(c.text || '').split('\n').slice(0, 3).join('\n'), 160) },
          action: { buttons: c.buttons.slice(0, 2).map((b) => ({ type: 'quick_reply', quick_reply: { id: clip(b.id, 256), title: clip(b.title, 20) } })) },
        })),
      },
    },
  };
}

const image = (link, caption) => ({ type: 'image', image: { link, ...(caption ? { caption: clip(caption, 1024) } : {}) } });

const document = (link, filename, caption) => ({
  type: 'document',
  document: { link, filename: clip(filename, 240), ...(caption ? { caption: clip(caption, 1024) } : {}) },
});

/** Template params may not contain newlines/tabs or 4+ spaces, and must be non-empty. */
const templateParam = (v) => ({ type: 'text', text: String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim().slice(0, 1000) || '-' });

/**
 * An approved template. Optional extras for templates that need them:
 *   header      { type: 'text', text } | { type: 'image'|'video'|'document', link, filename? }
 *   urlParams   [{ index, text }] — the variable part of "visit website" buttons
 */
function template(name, language, bodyParams = [], { header, urlParams = [] } = {}) {
  const components = [];
  if (header?.type === 'text') components.push({ type: 'header', parameters: [templateParam(header.text)] });
  else if (header?.link) {
    const media = { link: header.link, ...(header.type === 'document' && header.filename ? { filename: clip(header.filename, 240) } : {}) };
    components.push({ type: 'header', parameters: [{ type: header.type, [header.type]: media }] });
  }
  if (bodyParams.length) components.push({ type: 'body', parameters: bodyParams.map(templateParam) });
  for (const b of urlParams) {
    components.push({ type: 'button', sub_type: 'url', index: String(b.index), parameters: [{ type: 'text', text: String(b.text || '').trim().slice(0, 2000) || '-' }] });
  }
  return {
    type: 'template',
    template: { name, language: { code: language || 'en' }, ...(components.length ? { components } : {}) },
  };
}

// ─── account / media / templates ─────────────────────────────────────────────

/** Display number, verified name and quality rating of the connected number. */
const phoneNumberInfo = () => graph(`${phoneNumberId()}?fields=display_phone_number,verified_name,quality_rating,code_verification_status,messaging_limit_tier`);

/** Approved + pending message templates (needs WHATSAPP_BUSINESS_ACCOUNT_ID). */
async function listTemplates() {
  if (!wabaId()) return { ok: false, code: 'no_waba', error: 'Set WHATSAPP_BUSINESS_ACCOUNT_ID to list templates' };
  const r = await graph(`${wabaId()}/message_templates?fields=id,name,status,language,category,components,rejected_reason,quality_score&limit=250`);
  return r.ok ? { ok: true, templates: r.data?.data || [] } : r;
}

/** Submit a new template to Meta for review. `payload` from waTemplates.validateDraft. */
async function createTemplate(payload) {
  if (!wabaId()) return { ok: false, code: 'no_waba', error: 'Set WHATSAPP_BUSINESS_ACCOUNT_ID to create templates' };
  const r = await graph(`${wabaId()}/message_templates`, { method: 'POST', body: payload });
  return r.ok ? { ok: true, id: r.data?.id || null, status: r.data?.status || 'PENDING', category: r.data?.category || payload.category } : r;
}

/** Delete one language of a template (id given) or every language of it. */
async function deleteTemplate(name, id) {
  if (!wabaId()) return { ok: false, code: 'no_waba', error: 'Set WHATSAPP_BUSINESS_ACCOUNT_ID' };
  const q = `name=${encodeURIComponent(name)}${id ? `&hsm_id=${encodeURIComponent(id)}` : ''}`;
  return graph(`${wabaId()}/message_templates?${q}`, { method: 'DELETE' });
}

/** Is our Meta app subscribed to the WhatsApp Business Account's webhooks? */
async function subscribedApps() {
  if (!wabaId()) return { ok: false, code: 'no_waba', error: 'Set WHATSAPP_BUSINESS_ACCOUNT_ID' };
  const r = await graph(`${wabaId()}/subscribed_apps`);
  return r.ok ? { ok: true, apps: (r.data?.data || []).map((a) => a.whatsapp_business_api_data || a) } : r;
}

/** Subscribe our app to the WABA so message webhooks are delivered. */
async function subscribeApp() {
  if (!wabaId()) return { ok: false, code: 'no_waba', error: 'Set WHATSAPP_BUSINESS_ACCOUNT_ID' };
  return graph(`${wabaId()}/subscribed_apps`, { method: 'POST' });
}

/** Download a media file a customer sent. Resolves to { ok, res, mime, size }. */
async function downloadMedia(mediaId) {
  const meta = await graph(encodeURIComponent(mediaId));
  if (!meta.ok) return meta;
  const { url, mime_type: mime, file_size: size } = meta.data || {};
  if (!url || !/^https:\/\//.test(url)) return { ok: false, error: 'Media URL unavailable' };
  const file = await graph(url, { raw: true });
  return file.ok ? { ok: true, res: file.res, mime, size } : file;
}

module.exports = {
  isEnabled,
  graph,
  sendMessage,
  markRead,
  uploadMedia,
  phoneNumberInfo,
  listTemplates,
  createTemplate,
  deleteTemplate,
  subscribedApps,
  subscribeApp,
  downloadMedia,
  build: { text, buttons, list, ctaUrl, carousel, image, document, template },
  clip,
  withCode,
};
