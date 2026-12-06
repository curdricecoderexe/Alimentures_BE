/**
 * waTemplates.js — WhatsApp message templates for Admin → WhatsApp → Templates.
 *
 * Meta is the source of truth: templates are listed from, created in and
 * deleted from the WhatsApp Business Account. validateDraft() applies Meta's
 * rules up front so the team sees a clear message instead of a Graph error,
 * and builds the exact payload Meta expects.
 */
'use strict';

const api = require('./waCloudApi');

const LANGUAGES = Object.freeze([
  { code: 'en', label: 'English' },
  { code: 'en_US', label: 'English (US)' },
  { code: 'en_GB', label: 'English (UK)' },
  { code: 'ta', label: 'Tamil' },
  { code: 'hi', label: 'Hindi' },
  { code: 'te', label: 'Telugu' },
  { code: 'kn', label: 'Kannada' },
  { code: 'ml', label: 'Malayalam' },
]);
const CATEGORIES = ['MARKETING', 'UTILITY'];
const LIMITS = { name: 512, header: 60, body: 1024, footer: 60, buttonText: 25, url: 2000, example: 200, buttons: 10, urlButtons: 2, phoneButtons: 1 };

const VAR = /\{\{\s*(\d+)\s*\}\}/g;
const varsIn = (s) => [...String(s || '').matchAll(VAR)].map((m) => Number(m[1]));
const str = (v) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim() : '');

/** "Diwali Offer 2026!" → "diwali_offer_2026" */
const normalizeName = (s) => String(s || '').toLowerCase().trim().replace(/[\s-]+/g, '_').replace(/[^a-z0-9_]/g, '').replace(/_+/g, '_').replace(/^_|_$/g, '');

/** Variables must be {{1}}…{{n}} with none skipped. */
function checkVars(nums, where, errors) {
  const max = nums.length ? Math.max(...nums) : 0;
  for (let i = 1; i <= max; i += 1) {
    if (!nums.includes(i)) { errors.push(`${where}: variables must be numbered {{1}}, {{2}}… without gaps (missing {{${i}}})`); break; }
  }
  return max;
}

/**
 * Validate the admin form and build Meta's create-template payload.
 * input: { name, category, language, header: { type: 'none'|'text', text, example },
 *          body: { text, examples: [] }, footer, buttons: [{ type: 'quick_reply'|'url'|'phone', text, url, example, phone }] }
 * @returns {{ payload: object|null, errors: string[] }}
 */
function validateDraft(input = {}) {
  const errors = [];
  const name = normalizeName(input.name);
  if (!name) errors.push('Give the template a name (letters, numbers and _ only)');
  else if (name.length > LIMITS.name) errors.push('Template name is too long');

  const category = String(input.category || '').toUpperCase();
  if (!CATEGORIES.includes(category)) errors.push('Pick a category: Marketing or Utility');
  const language = String(input.language || '');
  if (!LANGUAGES.some((l) => l.code === language)) errors.push('Pick a language');

  const components = [];

  // Header (optional, text only — media headers are added in WhatsApp Manager).
  const h = input.header || {};
  if (h.type === 'text') {
    const text = str(h.text);
    const nums = varsIn(text);
    if (!text) errors.push('Header text is empty — remove the header or type one');
    else if ([...text].length > LIMITS.header) errors.push(`Header can be at most ${LIMITS.header} characters`);
    else if (nums.length > 1 || (nums.length === 1 && nums[0] !== 1)) errors.push('The header can have one variable at most, written {{1}}');
    else if (/[\n*_~]|[\u{1F300}-\u{1FAFF}]/u.test(text)) errors.push('Header text can’t contain new lines, formatting or emoji');
    else {
      const comp = { type: 'HEADER', format: 'TEXT', text };
      if (nums.length) {
        const ex = str(h.example);
        if (!ex) errors.push('Give an example for the header variable');
        else comp.example = { header_text: [ex.slice(0, LIMITS.example)] };
      }
      components.push(comp);
    }
  } else if (h.type && h.type !== 'none') {
    errors.push('Only text headers can be created here — add photo or video headers in WhatsApp Manager');
  }

  // Body (required).
  const b = input.body || {};
  const body = str(b.text);
  if (!body) errors.push('Write the message body');
  else if ([...body].length > LIMITS.body) errors.push(`Message body can be at most ${LIMITS.body} characters`);
  else {
    const nums = varsIn(body);
    const n = checkVars(nums, 'Body', errors);
    if (/^\{\{\s*\d+\s*\}\}/.test(body) || /\{\{\s*\d+\s*\}\}$/.test(body)) errors.push('The message can’t start or end with a variable — add some words before or after it');
    if (/\}\}\s*\{\{/.test(body)) errors.push('Put some words between two variables');
    const examples = Array.isArray(b.examples) ? b.examples.map(str) : [];
    if (n && (examples.length < n || examples.slice(0, n).some((e) => !e))) errors.push(`Give an example for every variable ({{1}}${n > 1 ? `…{{${n}}}` : ''}) — Meta reviews them`);
    if (examples.slice(0, n).some((e) => /[\n\t]/.test(e) || e.length > LIMITS.example)) errors.push(`Examples must be one line, up to ${LIMITS.example} characters`);
    const comp = { type: 'BODY', text: body };
    if (n) comp.example = { body_text: [examples.slice(0, n)] };
    components.push(comp);
  }

  // Footer (optional, no variables).
  const footer = str(input.footer);
  if (footer) {
    if ([...footer].length > LIMITS.footer) errors.push(`Footer can be at most ${LIMITS.footer} characters`);
    else if (varsIn(footer).length) errors.push('The footer can’t contain variables');
    else components.push({ type: 'FOOTER', text: footer });
  }

  // Buttons (optional). Meta wants quick replies grouped before call-to-action buttons.
  const raw = Array.isArray(input.buttons) ? input.buttons : [];
  if (raw.length > LIMITS.buttons) errors.push(`At most ${LIMITS.buttons} buttons`);
  const quick = [];
  const cta = [];
  raw.slice(0, LIMITS.buttons).forEach((btn, i) => {
    const label = str(btn?.text);
    const where = `Button ${i + 1}`;
    if (!label) { errors.push(`${where}: type the button text`); return; }
    if ([...label].length > LIMITS.buttonText) { errors.push(`${where}: button text can be at most ${LIMITS.buttonText} characters`); return; }
    if (btn.type === 'quick_reply') quick.push({ type: 'QUICK_REPLY', text: label });
    else if (btn.type === 'url') {
      const url = str(btn.url);
      const nums = varsIn(url);
      if (!/^https:\/\/[^\s/$.?#].[^\s]*$/i.test(url.replace(VAR, 'x')) || url.length > LIMITS.url) { errors.push(`${where}: enter a full https:// link`); return; }
      if (nums.length > 1 || (nums.length === 1 && (nums[0] !== 1 || !/\{\{\s*1\s*\}\}$/.test(url)))) { errors.push(`${where}: a link can have one variable, {{1}}, at the very end`); return; }
      const out = { type: 'URL', text: label, url };
      if (nums.length) {
        const ex = str(btn.example);
        if (!/^https:\/\//i.test(ex)) { errors.push(`${where}: give a full example link for the variable`); return; }
        out.example = [ex];
      }
      cta.push(out);
    } else if (btn.type === 'phone') {
      const phone = String(btn.phone || '').replace(/[\s()-]/g, '');
      if (!/^\+[1-9]\d{7,14}$/.test(phone)) { errors.push(`${where}: phone number must start with + and the country code, e.g. +919876543210`); return; }
      cta.push({ type: 'PHONE_NUMBER', text: label, phone_number: phone });
    } else errors.push(`${where}: unknown button type`);
  });
  if (cta.filter((x) => x.type === 'URL').length > LIMITS.urlButtons) errors.push(`At most ${LIMITS.urlButtons} website buttons`);
  if (cta.filter((x) => x.type === 'PHONE_NUMBER').length > LIMITS.phoneButtons) errors.push('At most one call button');
  if (quick.length || cta.length) components.push({ type: 'BUTTONS', buttons: [...quick, ...cta] });

  if (errors.length) return { payload: null, errors };
  return { payload: { name, category, language, components }, errors };
}

/** Meta's template object → what the admin page and campaigns need. */
function summarize(t) {
  const comps = t.components || [];
  const header = comps.find((c) => c.type === 'HEADER');
  const body = comps.find((c) => c.type === 'BODY');
  const footer = comps.find((c) => c.type === 'FOOTER');
  const buttons = (comps.find((c) => c.type === 'BUTTONS')?.buttons || []).map((x, index) => ({
    index,
    type: String(x.type || '').toLowerCase(),
    text: x.text || '',
    url: x.url || null,
    phone: x.phone_number || null,
    hasVar: x.type === 'URL' && varsIn(x.url).length > 0,
  }));
  const bodyText = body?.text || '';
  return {
    id: t.id || null,
    name: t.name,
    language: t.language,
    status: t.status,
    category: t.category,
    rejectedReason: t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : null,
    quality: t.quality_score?.score || null,
    header: header ? { format: header.format, text: header.text || null, hasVar: header.format === 'TEXT' && varsIn(header.text).length > 0 } : null,
    body: bodyText,
    footer: footer?.text || null,
    buttons,
    params: varsIn(bodyText).length ? Math.max(...varsIn(bodyText)) : 0,
  };
}

// The list is read by the Templates tab, campaigns and the inbox — cache briefly.
let cache = { at: 0, value: null };
const CACHE_MS = 60 * 1000;

/** @returns {Promise<{ok:boolean, templates?:object[], code?:any, error?:string}>} */
async function getTemplates({ fresh = false } = {}) {
  if (!fresh && cache.value && Date.now() - cache.at < CACHE_MS) return cache.value;
  const r = await api.listTemplates();
  const value = r.ok ? { ok: true, templates: r.templates.map(summarize) } : r;
  if (r.ok) cache = { at: Date.now(), value };
  return value;
}
const clearCache = () => { cache = { at: 0, value: null }; };

/** Fill a template body's {{n}} with values (for the inbox / previews). */
const render = (text, values = []) => String(text || '').replace(VAR, (m, n) => (values[Number(n) - 1] ?? m));

module.exports = { LANGUAGES, CATEGORIES, normalizeName, validateDraft, summarize, getTemplates, clearCache, render, varsIn };
