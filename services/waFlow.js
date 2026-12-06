/**
 * waFlow.js — the bot's conversation flow, edited in Admin → WhatsApp → Flow.
 *
 * Stored at waSettings/flow and cached briefly:
 *   welcome      text shown above the main menu ({name} = first name)
 *   menu         main-menu options [{ id, title, description, goto }]       (WhatsApp list, ≤ 10)
 *   steps        your own steps [{ id, name, text, then, options, link }]
 *                  then: 'none'    send the text
 *                        'options' text + up to 10 choices (≤ 3 → buttons, more → a list)
 *                        'link'    text + one button that opens a website
 *                        'handoff' text, then hand the chat to the team
 *   keywords     [{ id, words: ['hamper', 'gift box'], goto }] — typed words that jump to a step
 *
 * A "goto" target is 'menu', 'builtin:<products|track|catalogue|delivery|human>' or 'step:<id>'.
 * The default flow is exactly the menu the bot always had.
 */
'use strict';

const db = require('../config/firebase');
const settingsSvc = require('./waSettings');

const REF = () => db.collection('waSettings').doc('flow');
const CACHE_MS = 30 * 1000;
let cache = { at: 0, data: null };

/** Ready-made blocks the flow can point to — they read live shop / order data. */
const BUILTINS = Object.freeze({
  products: { label: 'Shop products', text: 'Shows your categories → products → a product card with photo, price and Add to cart, live from the shop.' },
  search: { label: 'Search products', text: 'Asks what they are looking for and lists matching products, each with Add to cart.' },
  cart: { label: 'My cart', text: 'Shows their cart with Checkout: PIN code and delivery check, address, then a Razorpay payment link.' },
  track:{ label: 'Track my order', text: 'Shows the orders placed with this WhatsApp number — status, courier and tracking link.' },
  catalogue: { label: 'Catalogue (PDF)', text: 'Sends the catalogue PDF and saves the customer as a lead.' },
  delivery: { label: 'Delivery & PIN check', text: 'Explains delivery charges and times; customers can then send their PIN code.' },
  human: { label: 'Talk to our team', text: 'Hands the chat to your team (sends the away message outside business hours).' },
});

const LIMITS = Object.freeze({
  welcome: 1024, menuItems: 10, title: 24, description: 72, menuButton: 20, menuTitle: 24, menuFooter: 60, more: 1024,
  steps: 40, stepName: 40, stepText: 1024, options: 10, optionTitle: 20, linkLabel: 20, url: 2000,
  keywords: 50, words: 10, word: 40,
});

const THEN = ['none', 'options', 'link', 'handoff'];
const ID = /^[a-z0-9_-]{1,24}$/i;

const DEFAULT_MENU = Object.freeze([
  { id: 'products', title: '🛍️ Shop products', description: 'Cookies, ghee, honey & more — prices and offers', goto: 'builtin:products' },
  { id: 'search', title: '🔎 Search products', description: 'Find a product by name', goto: 'builtin:search' },
  { id: 'cart', title: '🧺 My cart', description: 'Checkout, delivery address and payment', goto: 'builtin:cart' },
  { id: 'track', title: '📦 Track my order', description: 'Order status and courier tracking', goto: 'builtin:track' },
  { id: 'catalogue', title: '📄 Catalogue (PDF)', description: 'Every product in one file', goto: 'builtin:catalogue' },
  { id: 'delivery', title: '🚚 Delivery & PIN check', description: 'Charges, delivery time, your area', goto: 'builtin:delivery' },
  { id: 'human', title: '💬 Talk to our team', description: 'Chat with a person', goto: 'builtin:human' },
]);

function defaults(welcome) {
  return {
    welcome: welcome || settingsSvc.DEFAULTS.welcomeMessage,
    menuButton: 'Menu',
    menuTitle: 'How can we help?',
    menuFooter: 'Alimenture · Baked in Chennai',
    moreText: 'Anything else? Here\'s everything I can help with:',
    menu: DEFAULT_MENU.map((m) => ({ ...m })),
    steps: [],
    keywords: [],
  };
}

/** Same normalisation the bot uses on customer messages. */
const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

const str = (v) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim() : '');
const len = (s) => [...String(s || '')].length;

function isTarget(goto, stepIds) {
  const g = String(goto || '');
  if (g === 'menu') return true;
  const [kind, key] = [g.slice(0, g.indexOf(':')), g.slice(g.indexOf(':') + 1)];
  if (kind === 'builtin') return Object.prototype.hasOwnProperty.call(BUILTINS, key);
  if (kind === 'step') return stepIds.has(key);
  return false;
}

/**
 * Validate the whole flow from the admin page.
 * @returns {{ flow: object|null, errors: string[] }}
 */
function sanitizeFlow(input = {}) {
  const errors = [];
  const out = {};

  out.welcome = str(input.welcome);
  if (!out.welcome) errors.push('Write a welcome message');
  else if (len(out.welcome) > LIMITS.welcome) errors.push(`The welcome message can be at most ${LIMITS.welcome} characters`);

  out.menuButton = str(input.menuButton) || 'Menu';
  if (len(out.menuButton) > LIMITS.menuButton) errors.push(`The menu button can be at most ${LIMITS.menuButton} characters`);
  out.menuTitle = str(input.menuTitle) || 'How can we help?';
  if (len(out.menuTitle) > LIMITS.menuTitle) errors.push(`The menu heading can be at most ${LIMITS.menuTitle} characters`);
  out.menuFooter = str(input.menuFooter);
  if (len(out.menuFooter) > LIMITS.menuFooter) errors.push(`The menu footer can be at most ${LIMITS.menuFooter} characters`);
  out.moreText = str(input.moreText) || 'Anything else? Here\'s everything I can help with:';
  if (len(out.moreText) > LIMITS.more) errors.push('The “anything else” text is too long');

  // Steps first, so menu options and keywords can point at them.
  const rawSteps = Array.isArray(input.steps) ? input.steps : [];
  if (rawSteps.length > LIMITS.steps) errors.push(`At most ${LIMITS.steps} steps`);
  const stepIds = new Set();
  for (const s of rawSteps) if (ID.test(String(s?.id || ''))) stepIds.add(String(s.id));
  if (stepIds.size !== rawSteps.length) errors.push('Every step needs its own id');

  out.steps = rawSteps.slice(0, LIMITS.steps).map((s, i) => {
    const name = str(s?.name) || `Step ${i + 1}`;
    const where = `Step “${name}”`;
    const step = { id: String(s?.id || ''), name: name.slice(0, LIMITS.stepName), text: str(s?.text), then: THEN.includes(s?.then) ? s.then : 'none', options: [], link: null };
    if (!step.text) errors.push(`${where}: write the message`);
    else if (len(step.text) > LIMITS.stepText) errors.push(`${where}: the message can be at most ${LIMITS.stepText} characters`);
    if (step.then === 'options') {
      const opts = Array.isArray(s.options) ? s.options : [];
      if (!opts.length) errors.push(`${where}: add at least one option`);
      if (opts.length > LIMITS.options) errors.push(`${where}: at most ${LIMITS.options} options`);
      const seen = new Set();
      step.options = opts.slice(0, LIMITS.options).map((o, j) => {
        const opt = { id: String(o?.id || ''), title: str(o?.title), description: str(o?.description), goto: String(o?.goto || '') };
        const w = `${where}, option ${j + 1}`;
        if (!ID.test(opt.id) || seen.has(opt.id)) errors.push(`${w}: needs its own id`);
        seen.add(opt.id);
        if (!opt.title) errors.push(`${w}: type the option text`);
        else if (len(opt.title) > LIMITS.optionTitle) errors.push(`${w}: option text can be at most ${LIMITS.optionTitle} characters`);
        if (len(opt.description) > LIMITS.description) errors.push(`${w}: description can be at most ${LIMITS.description} characters`);
        if (!isTarget(opt.goto, stepIds)) errors.push(`${w}: choose where it goes`);
        return opt;
      });
    }
    if (step.then === 'link') {
      const label = str(s?.link?.label);
      const url = str(s?.link?.url);
      if (!label || len(label) > LIMITS.linkLabel) errors.push(`${where}: button text must be 1–${LIMITS.linkLabel} characters`);
      if (!/^https:\/\/\S+$/i.test(url) || url.length > LIMITS.url) errors.push(`${where}: enter a full https:// link`);
      step.link = { label, url };
    }
    return step;
  });

  const rawMenu = Array.isArray(input.menu) ? input.menu : [];
  if (!rawMenu.length) errors.push('The main menu needs at least one option');
  if (rawMenu.length > LIMITS.menuItems) errors.push(`WhatsApp menus can have at most ${LIMITS.menuItems} options`);
  const menuIds = new Set();
  out.menu = rawMenu.slice(0, LIMITS.menuItems).map((m, i) => {
    const item = { id: String(m?.id || ''), title: str(m?.title), description: str(m?.description), goto: String(m?.goto || '') };
    const where = `Menu option ${i + 1}${item.title ? ` (“${item.title}”)` : ''}`;
    if (!ID.test(item.id) || menuIds.has(item.id)) errors.push(`${where}: needs its own id`);
    menuIds.add(item.id);
    if (!item.title) errors.push(`${where}: type the option text`);
    else if (len(item.title) > LIMITS.title) errors.push(`${where}: option text can be at most ${LIMITS.title} characters`);
    if (len(item.description) > LIMITS.description) errors.push(`${where}: description can be at most ${LIMITS.description} characters`);
    if (item.goto === 'menu' || !isTarget(item.goto, stepIds)) errors.push(`${where}: choose where it goes`);
    return item;
  });

  const rawKw = Array.isArray(input.keywords) ? input.keywords : [];
  if (rawKw.length > LIMITS.keywords) errors.push(`At most ${LIMITS.keywords} keyword rules`);
  out.keywords = rawKw.slice(0, LIMITS.keywords).map((k, i) => {
    const list = Array.isArray(k?.words) ? k.words : String(k?.words || '').split(',');
    const words = [...new Set(list.map(norm).filter(Boolean))];
    const rule = { id: String(k?.id || ''), words, goto: String(k?.goto || '') };
    const where = `Keyword rule ${i + 1}`;
    if (!ID.test(rule.id)) errors.push(`${where}: needs an id`);
    if (!words.length) errors.push(`${where}: type at least one word (English letters or numbers)`);
    if (words.length > LIMITS.words) errors.push(`${where}: at most ${LIMITS.words} words`);
    if (words.some((w) => w.length > LIMITS.word)) errors.push(`${where}: each word or phrase can be at most ${LIMITS.word} characters`);
    if (!isTarget(rule.goto, stepIds)) errors.push(`${where}: choose where it goes`);
    return rule;
  });

  return errors.length ? { flow: null, errors } : { flow: out, errors };
}

async function getFlow() {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
  const [snap, settings] = await Promise.all([REF().get(), settingsSvc.getSettings()]);
  const base = defaults(settings.welcomeMessage);
  const stored = snap.exists ? snap.data() : null;
  const data = stored ? {
    ...base,
    ...stored,
    menu: Array.isArray(stored.menu) && stored.menu.length ? stored.menu : base.menu,
    steps: Array.isArray(stored.steps) ? stored.steps : [],
    keywords: Array.isArray(stored.keywords) ? stored.keywords : [],
  } : base;
  cache = { at: Date.now(), data };
  return data;
}

async function saveFlow(flow, by) {
  await REF().set({ ...flow, updatedAt: new Date(), updatedBy: by || null });
  cache = { at: 0, data: null };
  return getFlow();
}

/** The keyword rule a customer's message triggers (whole words / phrases). */
function matchKeyword(rules, normalizedText) {
  if (!normalizedText) return null;
  const padded = ` ${normalizedText} `;
  for (const r of rules || []) {
    if ((r.words || []).some((w) => w && padded.includes(` ${w} `))) return r;
  }
  return null;
}

const _resetCache = () => { cache = { at: 0, data: null }; };

module.exports = { BUILTINS, LIMITS, THEN, defaults, sanitizeFlow, getFlow, saveFlow, matchKeyword, isTarget, norm, _resetCache };
