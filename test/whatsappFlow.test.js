/**
 * The editable bot flow (Admin → WhatsApp → Flow): main menu options, the
 * team's own steps and keywords. Graph API is faked; nothing is sent.
 */
'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { db, mockRes } = require('./helpers/setup');
const wa = require('../controllers/whatsappController');
const settings = require('../services/waSettings');
const flowSvc = require('../services/waFlow');
const bot = require('../services/waBot');

const CUSTOMER = '919876543210';
const ENV = { WHATSAPP_TOKEN: 'tok', WHATSAPP_PHONE_NUMBER_ID: '123', WHATSAPP_APP_SECRET: 's', WHATSAPP_VERIFY_TOKEN: 'v', DOMAIN: 'https://alimenture.in', ORDER_ALERT_EMAILS: '' };
const realFetch = global.fetch;
let calls;
let n = 0;

beforeEach(() => {
  db.reset();
  settings._resetCache();
  flowSvc._resetCache();
  bot._internals.recent.clear();
  Object.assign(process.env, ENV);
  calls = [];
  global.fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url: String(url), body });
    return { ok: true, json: async () => (body?.status === 'read' ? { success: true } : { messages: [{ id: `wamid.f${calls.length}` }] }) };
  };
});
afterEach(() => {
  global.fetch = realFetch;
  for (const k of Object.keys(ENV)) delete process.env[k];
});

const ADMIN = { uid: 'a1', name: 'Ram', role: 'admin', email: 'ram@alimenture.in' };
const call = async (handler, body) => {
  const res = mockRes();
  await handler({ body, params: {}, query: {}, user: ADMIN, id: 't', ip: '127.0.0.1', originalUrl: '/x' }, res);
  return res;
};
const say = (msg) => wa.processWebhook({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '123' }, contacts: [{ wa_id: CUSTOMER, profile: { name: 'Asha R' } }], messages: [{ from: CUSTOMER, id: `wamid.in.${++n}`, timestamp: String(Math.floor(Date.now() / 1000)), ...msg }] } }] }],
});
const text = (b) => ({ type: 'text', text: { body: b } });
const tap = (id, title = id) => ({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id, title } } });
const sent = () => calls.filter((c) => c.body?.messaging_product && c.body.status !== 'read').map((c) => c.body);
const lastSent = () => sent().at(-1);
const conv = () => db.read(`waConversations/${CUSTOMER}`);

/** The default flow plus a "Gift hampers" branch and a keyword rule. */
function hamperFlow(patch = {}) {
  const base = flowSvc.defaults();
  return {
    ...base,
    welcome: 'Hi {name}! What would you like today?',
    menu: [
      ...base.menu.slice(0, 2),
      { id: 'gifts', title: '🎁 Gift hampers', description: 'Festive and corporate boxes', goto: 'step:hampers' },
      ...base.menu.slice(2),
    ],
    steps: [
      {
        id: 'hampers', name: 'Gift hampers', text: 'Our hampers start at ₹999, {name}. What are you looking for?', then: 'options',
        options: [
          { id: 'corp', title: 'Corporate orders', goto: 'step:corp' },
          { id: 'see', title: 'See hampers', goto: 'step:see' },
          { id: 'back', title: 'Main menu', goto: 'menu' },
        ],
      },
      { id: 'corp', name: 'Corporate enquiry', text: 'Lovely! Our team will share prices for bulk hampers.', then: 'handoff' },
      { id: 'see', name: 'Hamper link', text: 'Here are all our hampers 🎁', then: 'link', link: { label: 'View hampers', url: 'https://alimenture.in/hampers' } },
      { id: 'hours', name: 'Store hours', text: 'Our Chennai store is open 10am–7pm, Mon–Sat.', then: 'none' },
    ],
    keywords: [{ id: 'k1', words: 'hamper, Gift Box, order status', goto: 'step:hampers' }],
    ...patch,
  };
}

async function saveFlow(flow) {
  const res = await call(wa.updateFlow, flow);
  assert.equal(res.statusCode, 200, res.body?.error);
  return res.body.data.flow;
}

test('the default flow is the menu the bot always had', async () => {
  const res = await call(wa.getFlow);
  const { flow, builtins } = res.body.data;
  assert.deepEqual(flow.menu.map((m) => m.goto), ['builtin:products', 'builtin:search', 'builtin:cart', 'builtin:track', 'builtin:catalogue', 'builtin:delivery', 'builtin:human']);
  assert.deepEqual(Object.keys(builtins), ['products', 'search', 'cart', 'track', 'catalogue', 'delivery', 'human']);
  await say(text('hi'));
  assert.match(lastSent().interactive.body.text, /Vanakkam Asha!/);
});

test('a new menu option leads to the team’s own step with buttons', async () => {
  await saveFlow(hamperFlow());
  await say(text('hello'));
  const menu = lastSent();
  assert.equal(menu.interactive.body.text, 'Hi Asha! What would you like today?');
  const rows = menu.interactive.action.sections[0].rows;
  assert.deepEqual(rows.map((r) => r.id), ['menu:products', 'menu:search', 'menu:gifts', 'menu:cart', 'menu:track', 'menu:catalogue', 'menu:delivery', 'menu:human']);
  assert.equal(rows[2].title, '🎁 Gift hampers');

  await say(tap('menu:gifts', 'Gift hampers'));
  const step = lastSent();
  assert.equal(step.interactive.type, 'button');
  assert.equal(step.interactive.body.text, 'Our hampers start at ₹999, Asha. What are you looking for?');
  assert.deepEqual(step.interactive.action.buttons.map((b) => b.reply.id), ['opt:hampers:corp', 'opt:hampers:see', 'opt:hampers:back']);

  await say(tap('opt:hampers:see'));
  assert.equal(lastSent().interactive.type, 'cta_url');
  assert.equal(lastSent().interactive.action.parameters.url, 'https://alimenture.in/hampers');

  await say(tap('opt:hampers:back'));
  assert.equal(lastSent().interactive.type, 'list', 'back to the main menu');
});

test('a hand-over step sends its message and passes the chat to the team', async () => {
  await saveFlow(hamperFlow());
  await say(tap('opt:hampers:corp'));
  assert.equal(conv().mode, 'human');
  assert.equal(conv().needsHuman, true);
  assert.equal(conv().handoffReason, 'flow');
  assert.ok(sent().some((m) => m.type === 'text' && /share prices for bulk hampers/.test(m.text.body)));

  // While the team has the chat, tapping a flow option brings the bot back.
  await say(tap('opt:hampers:see'));
  assert.equal(conv().mode, 'bot');
  assert.equal(lastSent().interactive.type, 'cta_url');
});

test('keywords jump to a step — before the built-in answers', async () => {
  await saveFlow(hamperFlow());
  await say(text('Do you have a gift box for Diwali?'));
  assert.deepEqual(lastSent().interactive.action.buttons.map((b) => b.reply.title), ['Corporate orders', 'See hampers', 'Main menu']);
  await say(text('order status'));
  assert.equal(lastSent().interactive.type, 'button', 'the team’s keyword wins over built-in order tracking');
  await say(text('hampering')); // whole words only
  assert.notEqual(lastSent().interactive?.type, 'button');
});

test('more than three options become a list; a plain step adds the menu hint', async () => {
  const flow = hamperFlow();
  flow.steps[0].options.push({ id: 'hrs', title: 'Store hours', description: 'When we are open', goto: 'step:hours' });
  await saveFlow(flow);
  await say(tap('menu:gifts'));
  const list = lastSent().interactive;
  assert.equal(list.type, 'list');
  assert.equal(list.action.sections[0].rows.length, 4);
  assert.equal(list.action.sections[0].rows[3].description, 'When we are open');
  await say(tap('opt:hampers:hrs'));
  assert.match(lastSent().text.body, /open 10am–7pm[\s\S]*menu/);
});

test('removed options and menus sent before the change still work', async () => {
  const flow = hamperFlow();
  flow.menu = flow.menu.filter((m) => m.id !== 'track');
  await saveFlow(flow);
  await say(tap('menu:gone-option'));
  assert.equal(lastSent().interactive.type, 'list', 'unknown option → main menu');
  await say(tap('menu:track'));
  assert.match(lastSent().text.body, /couldn't find any orders/, 'old "Track my order" taps still track orders');
});

test('turning the catalogue off hides it from the menu', async () => {
  await settings.saveSettings({ catalogueEnabled: false });
  flowSvc._resetCache();
  await say(text('hi'));
  assert.ok(!lastSent().interactive.action.sections[0].rows.some((r) => r.id === 'menu:catalogue'));
});

test('flow rules are checked before saving', async () => {
  const errOf = async (flow) => {
    const res = await call(wa.updateFlow, flow);
    assert.equal(res.statusCode, 400);
    return res.body.error;
  };
  const base = hamperFlow();
  assert.match(await errOf({ ...base, welcome: '' }), /welcome message/);
  assert.match(await errOf({ ...base, menu: [] }), /at least one option/);
  assert.match(await errOf({ ...base, menu: Array.from({ length: 11 }, (_, i) => ({ id: `m${i}`, title: `Option ${i}`, goto: 'builtin:products' })) }), /at most 10 options/);
  assert.match(await errOf({ ...base, menu: [{ id: 'x', title: 'A very long menu option title here', goto: 'builtin:products' }] }), /at most 24 characters/);
  assert.match(await errOf({ ...base, menu: [{ id: 'x', title: 'Loop', goto: 'menu' }] }), /choose where it goes/);
  assert.match(await errOf({ ...base, menu: [{ id: 'x', title: 'Ghost', goto: 'step:nope' }] }), /choose where it goes/);
  assert.match(await errOf({ ...base, steps: [{ ...base.steps[2], link: { label: 'Go', url: 'http://insecure.in' } }, ...base.steps.filter((s) => s.id !== 'see')] }), /https:\/\//);
  assert.match(await errOf({ ...base, keywords: [{ id: 'k', words: 'பரிசு', goto: 'step:hampers' }] }), /English letters or numbers/);
  assert.match(await errOf({ ...base, steps: base.steps.map((s) => (s.id === 'hampers' ? { ...s, options: [] } : s)) }), /at least one option/);
});

test('saved keywords are stored normalised', async () => {
  const saved = await saveFlow(hamperFlow());
  assert.deepEqual(saved.keywords[0].words, ['hamper', 'gift box', 'order status']);
});
