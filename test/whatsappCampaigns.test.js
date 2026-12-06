/**
 * WhatsApp templates (create / delete through Meta) and campaigns (audience,
 * sending, delivery counters, scheduling) plus the overview numbers. The
 * Graph API is faked — nothing is sent.
 */
'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { db, mockRes } = require('./helpers/setup');
const wa = require('../controllers/whatsappController');
const tpls = require('../services/waTemplates');
const camp = require('../services/waCampaigns');
const store = require('../services/waStore');
const settings = require('../services/waSettings');
const bot = require('../services/waBot');

const ENV = {
  WHATSAPP_TOKEN: 'tok', WHATSAPP_PHONE_NUMBER_ID: '123', WHATSAPP_BUSINESS_ACCOUNT_ID: 'waba1',
  WHATSAPP_APP_SECRET: 's', WHATSAPP_VERIFY_TOKEN: 'v', DOMAIN: 'https://alimenture.in', ORDER_ALERT_EMAILS: '',
  WHATSAPP_TEMPLATE_CUSTOMER_STATUS: 'order_status_update',
};

const META_TEMPLATES = [
  {
    id: '1001', name: 'christmas_offer', language: 'en', status: 'APPROVED', category: 'MARKETING',
    components: [
      { type: 'HEADER', format: 'TEXT', text: 'Hi {{1}}!' },
      { type: 'BODY', text: 'Hi {{1}}, our Christmas hampers are here — {{2}} off this week.' },
      { type: 'FOOTER', text: 'Reply STOP to unsubscribe' },
      { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Show me' }, { type: 'URL', text: 'Shop now', url: 'https://alimenture.in/{{1}}' }] },
    ],
  },
  { id: '1002', name: 'photo_offer', language: 'en', status: 'APPROVED', category: 'MARKETING', components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'New bakes are in!' }] },
  { id: '1003', name: 'pending_one', language: 'en', status: 'PENDING', category: 'MARKETING', components: [{ type: 'BODY', text: 'Soon' }] },
  { id: '1004', name: 'order_status_update', language: 'en', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Order {{1}} is {{2}}' }] },
];

const realFetch = global.fetch;
let calls;
let sendFails; // (body) => error message | null

beforeEach(() => {
  db.reset();
  tpls.clearCache();
  settings._resetCache();
  bot._internals.recent.clear();
  camp._settings.gapMs = 0;
  Object.assign(process.env, ENV);
  calls = [];
  sendFails = null;
  let n = 0;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    const method = opts.method || 'GET';
    calls.push({ url: u, method, body });
    const ok = (data) => ({ ok: true, status: 200, json: async () => data });
    if (u.includes('/message_templates')) {
      if (method === 'GET') return ok({ data: META_TEMPLATES });
      if (method === 'POST') return ok({ id: '2001', status: 'PENDING', category: body.category });
      if (method === 'DELETE') return ok({ success: true });
    }
    if (body?.status === 'read') return ok({ success: true });
    const err = sendFails && sendFails(body);
    if (err) return { ok: false, status: 400, json: async () => ({ error: { code: 131026, message: err } }) };
    n += 1;
    return ok({ messages: [{ id: `wamid.c${n}` }] });
  };
});

afterEach(() => {
  global.fetch = realFetch;
  for (const k of Object.keys(ENV)) delete process.env[k];
});

const ADMIN = { uid: 'admin1', name: 'Ram', role: 'admin', email: 'ram@alimenture.in' };
const call = async (handler, { body = {}, params = {}, query = {} } = {}) => {
  const res = mockRes();
  await handler({ body, params, query, user: ADMIN, id: 't', ip: '127.0.0.1', originalUrl: '/x' }, res);
  return res;
};
const sends = () => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/messages') && c.body?.type === 'template');
const campaign = (id) => db.read(`waCampaigns/${id}`);
const recipient = (id, waId) => db.read(`waCampaigns/${id}/recipients/${waId}`);

// ─── templates ───────────────────────────────────────────────────────────────

const DRAFT = {
  name: 'Pongal Offer 2027',
  category: 'marketing',
  language: 'en',
  header: { type: 'text', text: 'Hello {{1}}', example: 'Asha' },
  body: { text: 'Hi {{1}}, enjoy {{2}} off our millet cookies this Pongal!', examples: ['Asha', '15%'] },
  footer: 'Reply STOP to unsubscribe',
  buttons: [
    { type: 'url', text: 'Shop now', url: 'https://alimenture.in/shop/{{1}}', example: 'https://alimenture.in/shop/pongal' },
    { type: 'quick_reply', text: 'Not now' },
    { type: 'phone', text: 'Call us', phone: '+91 98400 12345' },
  ],
};

test('a template draft becomes Meta’s payload: examples, quick replies before links', () => {
  const { payload, errors } = tpls.validateDraft(DRAFT);
  assert.deepEqual(errors, []);
  assert.equal(payload.name, 'pongal_offer_2027');
  assert.equal(payload.category, 'MARKETING');
  const [header, body, footer, buttons] = payload.components;
  assert.deepEqual(header, { type: 'HEADER', format: 'TEXT', text: 'Hello {{1}}', example: { header_text: ['Asha'] } });
  assert.deepEqual(body.example, { body_text: [['Asha', '15%']] });
  assert.equal(footer.text, 'Reply STOP to unsubscribe');
  assert.deepEqual(buttons.buttons.map((b) => b.type), ['QUICK_REPLY', 'URL', 'PHONE_NUMBER']);
  assert.deepEqual(buttons.buttons[1].example, ['https://alimenture.in/shop/pongal']);
  assert.equal(buttons.buttons[2].phone_number, '+919840012345');
});

test('template rules are checked before anything goes to Meta', () => {
  const errs = (patch) => tpls.validateDraft({ ...DRAFT, ...patch }).errors.join(' | ');
  assert.match(errs({ body: { text: '{{1}} hello there', examples: ['x'] } }), /can’t start or end with a variable/);
  assert.match(errs({ body: { text: 'Hi {{1}} and {{3}} bye', examples: ['a', 'b', 'c'] } }), /missing \{\{2\}\}/);
  assert.match(errs({ body: { text: 'Hi {{1}} there', examples: [] } }), /example for every variable/);
  assert.match(errs({ body: { text: 'Hi {{1}}{{2}} there', examples: ['a', 'b'] } }), /words between two variables/);
  assert.match(errs({ header: { type: 'text', text: 'Hi {{1}} {{2}}', example: 'a' } }), /one variable at most/);
  assert.match(errs({ buttons: [{ type: 'url', text: 'Go', url: 'https://x.in/{{1}}/more', example: 'https://x.in/a/more' }] }), /at the very end/);
  assert.match(errs({ buttons: [{ type: 'phone', text: 'Call', phone: '98400 12345' }] }), /must start with \+/);
  assert.match(errs({ category: 'authentication' }), /Marketing or Utility/);
  assert.match(errs({ name: '!!!' }), /Give the template a name/);
  assert.match(errs({ header: { type: 'image' } }), /WhatsApp Manager/);
});

test('creating a template sends the payload to Meta; bad drafts never reach Meta', async () => {
  const bad = await call(wa.createTemplate, { body: { ...DRAFT, body: { text: '' } } });
  assert.equal(bad.statusCode, 400);
  assert.equal(calls.length, 0);

  const res = await call(wa.createTemplate, { body: DRAFT });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.status, 'PENDING');
  const post = calls.find((c) => c.method === 'POST');
  assert.match(post.url, /\/waba1\/message_templates$/);
  assert.equal(post.body.name, 'pongal_offer_2027');
});

test('templates list is summarised; templates the site sends cannot be deleted', async () => {
  const res = await call(wa.templates);
  const t = res.body.data.find((x) => x.name === 'christmas_offer');
  assert.equal(t.params, 2);
  assert.deepEqual(t.header, { format: 'TEXT', text: 'Hi {{1}}!', hasVar: true });
  assert.equal(t.buttons[1].hasVar, true);

  const blocked = await call(wa.deleteTemplate, { params: { name: 'order_status_update' }, query: { id: '1004' } });
  assert.equal(blocked.statusCode, 409);
  const ok = await call(wa.deleteTemplate, { params: { name: 'christmas_offer' }, query: { id: '1001' } });
  assert.equal(ok.statusCode, 200);
  const del = calls.find((c) => c.method === 'DELETE');
  assert.match(del.url, /message_templates\?name=christmas_offer&hsm_id=1001$/);
});

// ─── audience ────────────────────────────────────────────────────────────────

test('pasted numbers: names, several formats, header rows and junk', () => {
  const { list, invalid } = camp.parseManual([
    'name,phone',
    'Asha R, 98765 43210',
    '9840012345, Karthik',
    '+91-97100-11122',
    '98765 4321',
    '9840012345; 9500011122',
    'abc 12345678901234567',
  ].join('\n'));
  assert.deepEqual(list.map((p) => p.waId), ['919876543210', '919840012345', '919710011122', '919840012345', '919500011122']);
  assert.equal(list[0].name, 'Asha R');
  assert.equal(list[1].name, 'Karthik');
  assert.equal(invalid, 2);
});

function seedAudience() {
  db.seed('waConversations/919876543210', { name: 'Asha WA', optedOut: false, lastMessageAt: new Date() });
  db.seed('waConversations/919111111111', { name: 'Stopped', optedOut: true, lastMessageAt: new Date() });
  db.seed('waConversations/919222222222', { name: 'Only campaign', campaignOnly: true, lastMessageAt: new Date() });
  db.seed('orders/o1', { status: 'delivered', customerInfo: { firstName: 'Asha', name: 'Asha R', phone: '9876543210', waPhone: '919876543210' } });
  db.seed('orders/o2', { status: 'payment_pending', customerInfo: { name: 'Never paid', phone: '9333333333' } });
  db.seed('orders/o3', { status: 'shipped', customerInfo: { name: 'Stopped Customer', phone: '9111111111' } });
  db.seed('catalogueLeads/l1', { name: 'Lead Lakshmi', mobile: '9444444444' });
}

test('audience: sources combine, duplicates merge, opted-out and unpaid are left out', async () => {
  seedAudience();
  const a = await camp.buildAudience({ sources: ['chats', 'customers', 'leads', 'manual'], manual: 'Karthik, 9840012345\n9876543210' });
  const byId = Object.fromEntries(a.recipients.map((r) => [r.waId, r]));
  assert.deepEqual(Object.keys(byId).sort(), ['919444444444', '919840012345', '919876543210']);
  assert.equal(byId['919876543210'].name, 'Asha', 'order name beats the WhatsApp profile name');
  assert.equal(a.stats.optedOut, 1);
  assert.equal(a.stats.chats, 1, 'campaign-only chats are not "people who messaged"');
  assert.equal(a.stats.customers, 2);
  assert.equal(a.stats.total, 3);
});

// ─── sending ─────────────────────────────────────────────────────────────────

const NEW_CAMPAIGN = {
  name: 'Christmas hampers',
  template: { name: 'christmas_offer', language: 'en' },
  params: [{ type: 'name', fallback: 'friend' }, { type: 'text', value: '20%' }],
  header: { type: 'name', fallback: 'there' },
  urlParams: { 1: 'hampers' },
  audience: { sources: ['manual'], manual: 'Asha R, 9876543210\n9840012345' },
};

test('a campaign sends the template to everyone, personalised, and counts it', async () => {
  const res = await call(wa.createCampaign, { body: NEW_CAMPAIGN });
  assert.equal(res.statusCode, 201);
  const id = res.body.data.id;
  await camp.runCampaign(id); // the controller started it in the background — wait for it

  const out = sends();
  assert.equal(out.length, 2);
  const asha = out.find((c) => c.body.to === '919876543210').body.template;
  assert.equal(asha.name, 'christmas_offer');
  assert.deepEqual(asha.components.find((c) => c.type === 'body').parameters.map((p) => p.text), ['Asha', '20%']);
  assert.deepEqual(asha.components.find((c) => c.type === 'header').parameters, [{ type: 'text', text: 'Asha' }]);
  assert.deepEqual(asha.components.find((c) => c.type === 'button'), { type: 'button', sub_type: 'url', index: '1', parameters: [{ type: 'text', text: 'hampers' }] });
  const noName = out.find((c) => c.body.to === '919840012345').body.template;
  assert.equal(noName.components.find((c) => c.type === 'body').parameters[0].text, 'friend', 'fallback when there is no name');

  const c = campaign(id);
  assert.equal(c.status, 'done');
  assert.equal(c.counts.sent, 2);
  assert.equal(recipient(id, '919876543210').status, 'sent');

  // Stored in the chat history (for context) but kept out of the inbox until they reply.
  const msg = [...db.docs.entries()].find(([p, d]) => p.startsWith('waConversations/919876543210/messages/') && d.campaignId === id)?.[1];
  assert.match(msg.text, /Hi Asha, our Christmas hampers are here — 20% off/);
  assert.equal(db.read('waConversations/919876543210').campaignOnly, true);
  assert.equal((await store.listConversations()).length, 0);
});

test('delivery, read, failure and replies update the campaign', async () => {
  const c = await camp.createCampaign(NEW_CAMPAIGN, ADMIN);
  await camp.runCampaign(c.id);
  const [first, second] = sends().map((s) => s.body.to);
  const wamidOf = (waId) => recipient(c.id, waId).wamid;
  const status = (waId, s, extra = {}) => wa.processWebhook({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '123' }, statuses: [{ id: wamidOf(waId), recipient_id: waId, status: s, timestamp: String(Math.floor(Date.now() / 1000)), ...extra }] } }] }],
  });
  await status(first, 'delivered');
  await status(first, 'read');
  await status(first, 'read'); // repeats are ignored
  await status(second, 'failed', { errors: [{ code: 131049, title: 'Not delivered to maintain healthy ecosystem engagement' }] });
  let counts = campaign(c.id).counts;
  assert.deepEqual([counts.sent, counts.delivered, counts.read, counts.failed], [2, 1, 1, 1]);
  assert.equal(recipient(c.id, first).status, 'read');
  assert.match(recipient(c.id, second).error, /healthy ecosystem/);

  // The customer replies → counted once, and the chat now shows in the inbox.
  const reply = (body) => wa.processWebhook({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '123' }, contacts: [{ wa_id: first, profile: { name: 'Asha R' } }], messages: [{ from: first, id: `wamid.r${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body } }] } }] }],
  });
  await reply('Do you deliver to 600113?');
  await reply('thanks');
  counts = campaign(c.id).counts;
  assert.equal(counts.replied, 1);
  assert.ok(recipient(c.id, first).repliedAt);
  assert.deepEqual((await store.listConversations()).map((x) => x.waId), [first]);
});

test('people who reply STOP after the campaign was created are skipped', async () => {
  const c = await camp.createCampaign(NEW_CAMPAIGN, ADMIN);
  db.seed('waConversations/919840012345', { name: 'K', optedOut: true, lastMessageAt: new Date() });
  await camp.runCampaign(c.id);
  assert.deepEqual(sends().map((s) => s.body.to), ['919876543210']);
  assert.equal(recipient(c.id, '919840012345').status, 'skipped');
  assert.equal(campaign(c.id).counts.skipped, 1);
});

test('ten failures in a row pause the campaign; resume carries on', async () => {
  const manual = Array.from({ length: 12 }, (_, i) => `98400${String(10000 + i)}`).join('\n');
  const c = await camp.createCampaign({ ...NEW_CAMPAIGN, audience: { sources: ['manual'], manual } }, ADMIN);
  sendFails = () => 'Account restricted';
  await camp.runCampaign(c.id);
  let doc = campaign(c.id);
  assert.equal(doc.status, 'paused');
  assert.equal(doc.counts.failed, 10);
  assert.match(doc.lastError, /Account restricted \(error 131026\)/, "WhatsApp's code comes with the reason");

  sendFails = null;
  await call(wa.resumeCampaign, { params: { id: c.id } });
  await camp.runCampaign(c.id);
  doc = campaign(c.id);
  assert.equal(doc.status, 'done');
  assert.equal(doc.counts.sent, 2);
});

test('after a restart, half-sent recipients are not messaged twice', async () => {
  const c = await camp.createCampaign(NEW_CAMPAIGN, ADMIN);
  db.write(`waCampaigns/${c.id}/recipients/919876543210`, { status: 'sending' }, 'merge');
  await camp.runCampaign(c.id);
  assert.deepEqual(sends().map((s) => s.body.to), ['919840012345']);
  assert.equal(recipient(c.id, '919876543210').status, 'failed');
  assert.match(recipient(c.id, '919876543210').error, /not retried/);
});

test('scheduled campaigns wait for their time; cancelling stops them', async () => {
  const at = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const res = await call(wa.createCampaign, { body: { ...NEW_CAMPAIGN, sendAt: at } });
  const id = res.body.data.id;
  assert.equal(res.body.data.status, 'scheduled');
  await camp._tick();
  assert.equal(sends().length, 0, 'not sent before its time');
  assert.equal(campaign(id).status, 'scheduled');

  db.write(`waCampaigns/${id}`, { scheduledAt: new Date(Date.now() - 1000) }, 'merge'); // time arrives
  await camp._tick();
  await camp.runCampaign(id); // wait for the run the scheduler started
  assert.equal(sends().length, 2);
  assert.equal(campaign(id).status, 'done');

  const later = await camp.createCampaign({ ...NEW_CAMPAIGN, sendAt: at }, ADMIN);
  const cancelled = await call(wa.cancelCampaign, { params: { id: later.id } });
  assert.equal(cancelled.body.data.status, 'cancelled');
  db.write(`waCampaigns/${later.id}`, { scheduledAt: new Date(Date.now() - 1000) }, 'merge');
  await camp._tick();
  await camp.runCampaign(later.id);
  assert.equal(sends().length, 2, 'a cancelled campaign sends nothing');
});

test('campaign checks: approved template, every variable, someone to send to', async () => {
  const errOf = async (body) => (await call(wa.createCampaign, { body: { ...NEW_CAMPAIGN, ...body } })).body.error;
  assert.match(await errOf({ template: { name: 'pending_one', language: 'en' } }), /isn’t approved/);
  assert.match(await errOf({ params: [{ type: 'name' }] }), /Fill in variable \{\{2\}\}/);
  assert.match(await errOf({ urlParams: {} }), /end of the “Shop now” link/);
  assert.match(await errOf({ template: { name: 'photo_offer', language: 'en' }, params: [] }), /image header/);
  assert.match(await errOf({ audience: { sources: ['manual'], manual: 'nobody here' } }), /Nobody to send to/);
  assert.match(await errOf({ sendAt: new Date(Date.now() - 1000).toISOString() }), /at least a minute from now/);
  assert.equal(sends().length, 0);
});

test('test send goes to one number with sample values', async () => {
  const res = await call(wa.campaignTest, { body: { ...NEW_CAMPAIGN, to: '98400 99999' } });
  assert.equal(res.statusCode, 200);
  assert.equal(sends().length, 1);
  assert.equal(sends()[0].body.to, '919840099999');
  assert.match(res.body.data.preview, /Hi friend, our Christmas hampers/);
});

test('audience preview counts each source', async () => {
  seedAudience();
  const res = await call(wa.campaignAudience, { body: { sources: ['customers', 'leads'] } });
  assert.equal(res.body.data.total, 2);
  assert.equal(res.body.data.optedOut, 1);
  assert.equal(res.body.data.sample.length, 2);
});

// ─── overview ────────────────────────────────────────────────────────────────

test('overview numbers come from daily counters', async () => {
  const say = (body, id) => wa.processWebhook({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '123' }, contacts: [{ wa_id: '919876543210', profile: { name: 'Asha' } }], messages: [{ from: '919876543210', id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body } }] } }] }],
  });
  await say('hi', 'wamid.o1');
  await say('Can I talk to a person please', 'wamid.o2');
  await new Promise((r) => setImmediate(r)); // counters are written in the background
  const res = await call(wa.stats);
  const today = res.body.data.series.at(-1);
  assert.equal(res.body.data.series.length, 14);
  assert.equal(today.in, 2);
  assert.equal(today.newChats, 1);
  assert.equal(today.handoffs, 1);
  assert.ok(today.bot >= 2, 'menu + hand-over message');
  assert.equal(res.body.data.conversations.needsHuman, 1);
  assert.equal(res.body.data.waiting[0].waId, '919876543210');
  assert.deepEqual(res.body.data.reasons, { customer_request: 1 });
});
