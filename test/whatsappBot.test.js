/**
 * Two-way WhatsApp bot + admin inbox. The Graph API (fetch) and Claude are
 * faked — no real messages are sent and nothing is billed.
 */
'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { db, mockRes, mailsSent } = require('./helpers/setup');
const notifications = require('../controllers/notificationController');
const wa = require('../controllers/whatsappController');
const orders = require('../controllers/orderController');
const { invalidateProductCache } = require('../controllers/productController');
const settings = require('../services/waSettings');
const bot = require('../services/waBot');
const inbox = require('../services/waInbox');
const waOrders = require('../services/waOrders');
const waMedia = require('../services/waMedia');
const api = require('../services/waCloudApi');

const CUSTOMER = '919876543210';
const ENV = {
  WHATSAPP_TOKEN: 'tok', WHATSAPP_PHONE_NUMBER_ID: '123', WHATSAPP_APP_SECRET: 'app-secret',
  WHATSAPP_VERIFY_TOKEN: 'verify-me', DOMAIN: 'https://alimenture.in', API_PUBLIC_URL: 'https://alimenture.in',
  ORDER_ALERT_EMAILS: 'team@example.com',
};
const realFetch = global.fetch;
let calls;
let failWhen;
let n = 0;

beforeEach(() => {
  db.reset();
  invalidateProductCache();
  settings._resetCache();
  bot._internals.recent.clear();
  mailsSent.length = 0;
  notifications._internal.recent.clear();
  Object.assign(process.env, ENV);
  calls = [];
  failWhen = null;
  global.fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url: String(url), method: opts.method || 'GET', body });
    if (failWhen && failWhen(body)) {
      failWhen = null;
      return { ok: false, status: 400, json: async () => ({ error: { code: 131053, message: 'Media upload error' } }) };
    }
    if (body?.status === 'read') return { ok: true, json: async () => ({ success: true }) };
    return { ok: true, json: async () => ({ messages: [{ id: `wamid.out.${calls.length}` }] }) };
  };
  const now = new Date();
  db.seed('products/ragi1', {
    title: 'RAGI BROWNIE', category: 'Others', description: 'Fudgy ragi brownie', createdAt: now, updatedAt: new Date(1790000000000),
    image: 'data:image/jpeg;base64,AAAA', isFeatured: true,
    variants: [{ weight: '250 g', price: 200, mrp: 250, stock: 4 }],
    secondaryDescription: 'Key Ingredients: Ragi flour, country sugar, butter.',
  });
  db.seed('products/penta1', {
    title: 'PENTA BITES — PREMIUM', category: 'Cookies', description: 'Five millet cookie', createdAt: now,
    variants: [{ weight: '120 g', price: 90, mrp: 120, stock: 3 }],
  });
});
afterEach(() => {
  global.fetch = realFetch;
  for (const k of Object.keys(ENV)) delete process.env[k];
});

// ─── helpers ─────────────────────────────────────────────────────────────────

function payload(msg, { from = CUSTOMER, name = 'Asha R', id } = {}) {
  return {
    object: 'whatsapp_business_account',
    entry: [{
      id: 'waba1',
      changes: [{
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          metadata: { phone_number_id: '123' },
          contacts: [{ wa_id: from, profile: { name } }],
          messages: [{ from, id: id || `wamid.in.${++n}`, timestamp: String(Math.floor(Date.now() / 1000)), ...msg }],
        },
      }],
    }],
  };
}
const text = (body) => ({ type: 'text', text: { body } });
const tap = (id, title = id) => ({ type: 'interactive', interactive: { type: 'list_reply', list_reply: { id, title } } });
const say = (msg, opts) => wa.processWebhook(payload(msg, opts));

/** Messages we sent through the Graph API (excluding read receipts). */
const sent = () => calls.filter((c) => c.body?.messaging_product && c.body.status !== 'read').map((c) => c.body);
const lastSent = () => sent().at(-1);
/** The last plain-text reply (a first-time customer also gets the menu after their answer). */
const lastText = () => sent().filter((b) => b.type === 'text').at(-1)?.text.body;
const conv = (waId = CUSTOMER) => db.read(`waConversations/${waId}`);
const storedMessages = (waId = CUSTOMER) => [...db.docs.entries()]
  .filter(([p]) => p.startsWith(`waConversations/${waId}/messages/`))
  .map(([, d]) => d);

function webhookReq(raw, signature) {
  const headers = { 'x-hub-signature-256': signature };
  return { body: Buffer.from(raw), get: (h) => headers[h.toLowerCase()], ip: '1.2.3.4', query: {} };
}
const hmac = (raw, secret = ENV.WHATSAPP_APP_SECRET) => `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
const settle = () => new Promise((r) => setTimeout(r, 40));

// ─── webhook security ────────────────────────────────────────────────────────

test('webhook verification echoes the challenge only for the right token', () => {
  const ok = mockRes();
  wa.verifyWebhook({ query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': '1158201444' }, ip: 'x' }, ok);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body, '1158201444');

  const bad = mockRes();
  wa.verifyWebhook({ query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '1' }, ip: 'x' }, bad);
  assert.equal(bad.statusCode, 403);
});

test('webhook POST rejects a missing or wrong signature and processes a valid one', async () => {
  const raw = JSON.stringify(payload(text('hi')));

  const unsigned = mockRes();
  wa.receiveWebhook(webhookReq(raw, undefined), unsigned);
  assert.equal(unsigned.statusCode, 401);

  const forged = mockRes();
  wa.receiveWebhook(webhookReq(raw, hmac(raw, 'attacker-secret')), forged);
  assert.equal(forged.statusCode, 401);
  await settle();
  assert.equal(sent().length, 0, 'nothing processed for bad signatures');

  const good = mockRes();
  wa.receiveWebhook(webhookReq(raw, hmac(raw)), good);
  assert.equal(good.statusCode, 200);
  await settle();
  assert.equal(conv().name, 'Asha R');
  assert.equal(lastSent().interactive.type, 'list');
});

test('webhook POST is refused when the app secret is not configured', () => {
  delete process.env.WHATSAPP_APP_SECRET;
  const raw = JSON.stringify(payload(text('hi')));
  const res = mockRes();
  wa.receiveWebhook(webhookReq(raw, hmac(raw)), res);
  assert.equal(res.statusCode, 503);
});

// ─── bot flows ───────────────────────────────────────────────────────────────

test('a greeting gets the welcome + main menu, and everything is stored', async () => {
  await say(text('Hi'));
  const menu = lastSent();
  assert.equal(menu.to, CUSTOMER);
  assert.equal(menu.interactive.type, 'list');
  assert.match(menu.interactive.body.text, /Vanakkam Asha!/);
  const ids = menu.interactive.action.sections[0].rows.map((r) => r.id);
  assert.deepEqual(ids, ['menu:products', 'menu:search', 'menu:cart', 'menu:track', 'menu:catalogue', 'menu:delivery', 'menu:human']);
  assert.ok(calls.some((c) => c.body?.status === 'read'), 'blue ticks sent');

  const c = conv();
  assert.equal(c.mode, 'bot');
  assert.equal(c.unread, 1);
  const msgs = storedMessages();
  assert.equal(msgs.filter((m) => m.direction === 'in').length, 1);
  assert.equal(msgs.filter((m) => m.direction === 'out' && m.from === 'bot').length, 1);
});

test('a webhook Meta re-delivers is answered once', async () => {
  await say(text('hello'), { id: 'wamid.dup' });
  await say(text('hello'), { id: 'wamid.dup' });
  assert.equal(sent().length, 1);
  assert.equal(conv().unread, 1);
});

test('message ids containing "/" are stored safely', async () => {
  await say(text('hello'), { id: 'wamid.HBgM/abc+def=' });
  const inbound = storedMessages().find((m) => m.direction === 'in');
  assert.equal(inbound.wamid, 'wamid.HBgM/abc+def=');
  assert.ok(db.read(`waConversations/${CUSTOMER}/messages/wamid.HBgM_abc+def=`));
});

test('products: categories → swipeable cards with ➕ / ➖ → single product card', async () => {
  db.seed('products/ghee1', {
    title: 'A2 GHEE', category: 'Others', description: 'Pure A2 cow ghee', createdAt: new Date(),
    image: 'https://cdn.example.com/ghee.jpg', variants: [{ weight: '500 ml', price: 650, stock: 5 }],
  });
  invalidateProductCache();
  await say(tap('menu:products'));
  const cats = lastSent().interactive.action.sections[0].rows;
  assert.equal(cats[0].id, 'cat:0:__all');
  assert.ok(cats.some((r) => r.id === 'cat:0:__featured'));
  assert.ok(cats.some((r) => r.id === 'cat:0:Cookies' && /from ₹90/.test(r.description)));

  await say(tap('cat:0:Others'));
  const car = lastSent().interactive;
  assert.equal(car.type, 'carousel');
  assert.match(car.body.text, /\*Others\*[\s\S]*Swipe/);
  assert.equal(car.action.cards.length, 2);
  const ragi = car.action.cards.find((c) => /Ragi Brownie/.test(c.body.text));
  assert.equal(ragi.header.image.link, 'https://alimenture.in/api/products/ragi1/image/main?v=1790000000000');
  assert.match(ragi.body.text, /^\*Ragi Brownie\*\n250 g · ~₹250~ \*₹200\*$/);
  assert.deepEqual(ragi.action.buttons.map((b) => [b.type, b.quick_reply.id, b.quick_reply.title]), [
    ['quick_reply', 'shop:pa:ragi1:0', '➕ Add'], ['quick_reply', 'shop:pr:ragi1:0', '➖ Remove'],
  ]);
  for (const c of car.action.cards) {
    assert.ok(c.body.text.length <= 160 && c.body.text.split('\n').length <= 3, 'card text within WhatsApp limits');
    assert.equal(c.action.buttons.length, 2, 'every card has the same buttons');
  }
  const stored = storedMessages().filter((m) => m.direction === 'out').at(-1);
  assert.equal(stored.type, 'interactive_carousel');
  assert.match(stored.text, /🖼 A2 Ghee/);

  await say(tap('cat:0:Cookies')); // one product → its own card
  assert.deepEqual(lastSent().interactive.action.buttons.map((b) => b.reply.id), ['shop:pa:penta1:0', 'shop:pr:penta1:0', 'shop:browse']);

  await say(tap('prod:ragi1'));
  const card = lastSent().interactive;
  assert.equal(card.type, 'button');
  assert.equal(card.header.image.link, 'https://alimenture.in/api/products/ragi1/image/main?v=1790000000000');
  assert.equal(card.action.buttons[0].reply.id, 'shop:pa:ragi1:0');
  assert.match(card.body.text, /More details: https:\/\/alimenture\.in\/products\//);
  assert.match(card.body.text, /\*₹200\* ~MRP ₹250~ \(save ₹50\)/);
  assert.match(card.body.text, /Key ingredients: Ragi flour/);
});

/** Photos download + Media API uploads succeed; returns a counter of uploads. */
function fakeMediaUploads() {
  const counter = { uploads: 0 };
  const base = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (typeof FormData !== 'undefined' && opts.body instanceof FormData) {
      counter.uploads += 1;
      const n = counter.uploads;
      assert.match(u, /\/123\/media$/);
      assert.equal(opts.body.get('messaging_product'), 'whatsapp');
      assert.equal(opts.body.get('type'), 'image/jpeg');
      return { ok: true, json: async () => ({ id: `media-${n}` }) };
    }
    if (!opts.method && /image\/main|cdn\.example\.com/.test(u)) {
      return { ok: true, headers: new Headers({ 'content-type': 'image/jpeg' }), arrayBuffer: async () => new Uint8Array([255, 216, 255]).buffer };
    }
    return base(url, opts);
  };
  return counter;
}

test('product photos are uploaded to WhatsApp once and sent by media id; "typing…" while the bot works', async () => {
  db.seed('products/ghee1', {
    title: 'A2 GHEE', category: 'Others', description: 'Pure A2 cow ghee', createdAt: new Date(),
    image: 'https://cdn.example.com/ghee.jpg', variants: [{ weight: '500 ml', price: 650, stock: 5 }],
  });
  invalidateProductCache();
  waMedia._reset();
  const media = fakeMediaUploads();

  await say(tap('cat:0:Others'));
  const car = lastSent().interactive;
  assert.equal(car.type, 'carousel');
  assert.deepEqual(car.action.cards.map((c) => c.header.image.id).sort(), ['media-1', 'media-2']);
  assert.ok(car.action.cards.every((c) => !c.header.image.link), 'no links for Meta to download');
  assert.equal(media.uploads, 2);
  const read = calls.filter((c) => c.body?.status === 'read').at(-1);
  assert.deepEqual(read.body.typing_indicator, { type: 'text' });

  await say(tap('prod:ghee1'));
  assert.ok(lastSent().interactive.header.image.id, 'single product card reuses the uploaded photo');
  await say(tap('cat:0:Others'));
  assert.equal(media.uploads, 2, 'reused, not uploaded again');
  assert.equal([...db.docs.keys()].filter((k) => k.startsWith('waMedia/')).length, 2, 'ids kept for restarts');
  waMedia._reset();
});

test('if WhatsApp refuses an uploaded photo id, the cards go out once more with the photo links', async () => {
  db.seed('products/ghee1', {
    title: 'A2 GHEE', category: 'Others', description: 'Pure A2 cow ghee', createdAt: new Date(),
    image: 'https://cdn.example.com/ghee.jpg', variants: [{ weight: '500 ml', price: 650, stock: 5 }],
  });
  invalidateProductCache();
  waMedia._reset();
  fakeMediaUploads();
  failWhen = (b) => !!b?.interactive?.action?.cards?.[0]?.header?.image?.id;
  await say(tap('cat:0:Others'));
  const cars = sent().filter((b) => b.interactive?.type === 'carousel');
  assert.equal(cars.length, 2);
  assert.ok(cars[1].interactive.action.cards.every((c) => c.header.image.link && !c.header.image.id));
  assert.equal([...db.docs.keys()].filter((k) => k.startsWith('waMedia/')).length, 0, 'refused ids forgotten');
  waMedia._reset();
});

test('a product card is re-sent without the photo when Meta rejects the image', async () => {
  failWhen = (b) => b?.interactive?.header?.type === 'image';
  await say(tap('prod:ragi1'));
  const cards = sent().filter((b) => b.interactive?.type === 'button');
  assert.equal(cards.length, 2);
  assert.equal(cards[1].interactive.header, undefined);
  const out = storedMessages().filter((m) => m.direction === 'out');
  assert.ok(out.some((m) => m.status === 'failed') && out.some((m) => m.status === 'sent'));
});

test('order tracking shows only orders placed with the sender’s own number', async () => {
  const t = (d) => new Date(`2026-11-${d}T10:00:00Z`);
  db.seed('orders/aaaaaaaaaaaaSHIP0001', {
    status: 'shipped', totalAmount: 450, createdAt: t(20), customerInfo: { phone: '9876543210', waPhone: CUSTOMER },
    items: [{ name: 'Ragi Brownie', selectedWeight: '250 g', quantity: 2 }],
    shipment: { awb: 'AWB777', courierName: 'Delhivery', trackUrl: 'https://shiprocket.co/tracking/AWB777' },
  });
  db.seed('orders/bbbbbbbbbbbbOLD00002', { status: 'delivered', totalAmount: 200, createdAt: t(2), customerInfo: { phone: '+91 98765 43210' } });
  db.seed('orders/ccccccccccccUNPAID03', { status: 'payment_pending', totalAmount: 90, createdAt: t(21), customerInfo: { phone: '9876543210', waPhone: CUSTOMER } });
  db.seed('orders/ddddddddddddOTHER004', { status: 'shipped', totalAmount: 999, createdAt: t(21), customerInfo: { phone: '9000000001', waPhone: '919000000001' }, shipment: { awb: 'SECRET1' } });

  await say(text('where is my order'));
  const rows = lastSent().interactive.action.sections[0].rows;
  assert.deepEqual(rows.map((r) => r.id), ['order:aaaaaaaaaaaaSHIP0001', 'order:bbbbbbbbbbbbOLD00002'], 'old free-text phone matched; unpaid + other numbers excluded');

  await say(tap('order:aaaaaaaaaaaaSHIP0001'));
  const detail = lastSent().text.body;
  assert.match(detail, /Order #SHIP0001/);
  assert.match(detail, /Courier: Delhivery/);
  assert.match(detail, /AWB: AWB777/);

  // Someone else's order number never unlocks it.
  await say(text('status of order #OTHER004'));
  const reply = lastSent().text.body;
  assert.match(reply, /couldn't find order \*#OTHER004\*/);
  assert.doesNotMatch(reply, /SECRET1/);

  // A list reply for someone else's order id is refused too.
  await say(tap('order:ddddddddddddOTHER004'));
  assert.doesNotMatch(lastSent().text.body, /SECRET1/);
});

test('no orders on this number → explains the privacy rule', async () => {
  await say(text('track my order'));
  assert.match(lastSent().text.body, /couldn't find any orders placed with this WhatsApp number \(\+91 98765 43210\)/);
});

test('catalogue: sends the PDF and saves one WhatsApp lead per day', async () => {
  await say(text('please send your catalogue'));
  const doc = lastSent();
  assert.equal(doc.type, 'document');
  assert.match(doc.document.link, /^https:\/\/alimenture\.in\/api\/catalogue\/file\?token=/);
  assert.equal(doc.document.filename, 'Alimenture-Catalogue.pdf');
  await settle();
  await say(tap('menu:catalogue'));
  await settle();
  const leads = db.list('catalogueLeads');
  assert.equal(leads.length, 1);
  assert.equal(leads[0].mobile, '9876543210');
  assert.equal(leads[0].source, 'whatsapp');
  assert.equal(leads[0].name, 'Asha R');
});

test('asking for a person hands over: team notified, bot quiet until "menu"', async () => {
  const alerts = [];
  const real = notifications.createNotification;
  notifications.createNotification = (...args) => { alerts.push(args); return real(...args); };
  try {
    await say(text('Can I talk to a person please'));
  } finally {
    notifications.createNotification = real;
  }
  const c = conv();
  assert.equal(c.mode, 'human');
  assert.equal(c.needsHuman, true);
  assert.equal(c.handoffReason, 'customer_request');
  assert.equal(alerts.length, 1, 'one team alert');
  assert.match(alerts[0][2], /Asha R \(\+91 98765 43210\) asked to talk to a person/);
  const teamMails = mailsSent.filter((m) => m.to === 'team@example.com');
  assert.equal(teamMails.length, 1, 'the team is emailed once');
  assert.match(teamMails[0].subject, /customer needs a person/);

  const before = sent().length;
  await say(text('hello?'));
  assert.equal(sent().length, before, 'bot stays quiet while the team has the chat');

  await say(text('menu'));
  assert.equal(lastSent().interactive.type, 'list');
  assert.equal(conv().mode, 'bot');
});

test('"diabetic person" / "raising agent" are questions, not requests for a human', () => {
  const { HUMAN, norm } = bot._internals;
  for (const q of ['is ragi brownie ok for a diabetic person', 'do you use any raising agent', 'what is your staff discount']) {
    assert.equal(HUMAN.test(norm(q)), false, q);
  }
  for (const q of ['talk to a person', 'connect me with your team', 'customer care number', 'agent']) {
    assert.equal(HUMAN.test(norm(q)), true, q);
  }
});

test('keyword answers come from the live site data; a first-time customer then sees the menu', async () => {
  await say(text('is it maida free?'));
  assert.match(lastText(), /without maida, refined sugar/);
  assert.equal(lastSent().interactive.type, 'list', 'menu follows the first answer');
  assert.equal(conv().mode, 'bot');

  const before = sent().length;
  await say(text('do you use preservatives?'));
  assert.equal(sent().length, before + 1, 'no menu after later answers');
});

test('payment problems and complaints go straight to the team', async () => {
  await say(text('My payment was deducted twice for one order'));
  assert.equal(conv().handoffReason, 'payment_issue');
  assert.match(lastText(), /trouble with your payment/);
});

test('a damaged item gets the returns policy and is flagged for the team', async () => {
  await say(text('the cookies came broken'));
  assert.match(lastText(), /return within 3 days/);
  assert.equal(conv().needsHuman, true);
  assert.equal(conv().handoffReason, 'order_problem');
});

test('a question the bot cannot answer goes to the team', async () => {
  await say(text('Can I visit your factory next week?'));
  assert.equal(conv().needsHuman, true);
  assert.equal(conv().handoffReason, 'bot_unsure');
});

test('Tamil-script messages are not answered by the English keyword bot', async () => {
  await say(text('உங்கள் கடை எங்கே உள்ளது?'));
  assert.equal(conv().needsHuman, true, 'handed to the team instead of a generic reply');
});

test('admin FAQs answer matching questions', async () => {
  await settings.saveSettings({ faqs: [{ question: 'Do you take corporate gifting hampers?', answer: 'Yes! Diwali hampers from ₹999.' }] });
  await say(text('corporate gifting hampers available?'));
  assert.match(lastText(), /Diwali hampers from ₹999/);
});

// ─── inbox ───────────────────────────────────────────────────────────────────

const STAFF = { uid: 'admin1', name: 'Priya', role: 'admin', email: 'priya@alimenture.in' };

test('team reply inside the 24-hour window goes out and takes over the chat', async () => {
  await say(text('Can I talk to a person please'));
  const msg = await inbox.reply(CUSTOMER, 'Hi Asha, Priya here — how can I help?', STAFF);
  assert.equal(msg.from, 'staff');
  assert.equal(lastSent().text.body, 'Hi Asha, Priya here — how can I help?');
  const c = conv();
  assert.equal(c.mode, 'human');
  assert.equal(c.needsHuman, false);
  assert.equal(c.assignedTo.name, 'Priya');

  // The customer answers → shows as waiting again, bot stays out of it.
  const before = sent().length;
  await say(text('my parcel box was damaged'));
  assert.equal(sent().length, before);
  assert.equal(conv().needsHuman, true);

  const resolved = await inbox.resolve(CUSTOMER);
  assert.equal(resolved.mode, 'bot');
  assert.equal(resolved.status, 'closed');
});

test('after 24 hours a free-form reply is refused (template only)', async () => {
  await say(text('hi'));
  db.seed(`waConversations/${CUSTOMER}`, { ...conv(), lastInboundAt: new Date(Date.now() - 25 * 60 * 60 * 1000) });
  await assert.rejects(inbox.reply(CUSTOMER, 'Hello again', STAFF), (e) => e.status === 409 && e.code === 'window_closed');

  const t = await inbox.sendTemplate(CUSTOMER, { name: 'order_status_update', language: 'en', params: ['Asha', '#AB12CD34', 'shipped', 'AWB1'] }, STAFF);
  assert.equal(t.type, 'template');
  assert.equal(lastSent().template.name, 'order_status_update');
  assert.equal(lastSent().template.components[0].parameters[2].text, 'shipped');
});

test('reply endpoint validates input and maps inbox errors to HTTP codes', async () => {
  const empty = mockRes();
  await wa.reply({ params: { waId: CUSTOMER }, body: { text: '  ' }, user: STAFF }, empty);
  assert.equal(empty.statusCode, 400);

  const missing = mockRes();
  await wa.reply({ params: { waId: '919999999999' }, body: { text: 'hi' }, user: STAFF }, missing);
  assert.equal(missing.statusCode, 404);

  const badId = mockRes();
  await wa.getConversation({ params: { waId: '../users' }, user: STAFF }, badId);
  assert.equal(badId.statusCode, 400);
});

test('delivery statuses tick forward and failures explain the 24-hour rule', async () => {
  await say(text('hi'));
  const out = storedMessages().find((m) => m.direction === 'out');
  const status = (s, extra = {}) => wa.processWebhook({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '123' }, statuses: [{ id: out.wamid, recipient_id: CUSTOMER, status: s, timestamp: String(Math.floor(Date.now() / 1000)), ...extra }] } }] }],
  });
  const read = () => db.read(`waConversations/${CUSTOMER}/messages/${out.wamid}`);
  await status('delivered');
  assert.equal(read().status, 'delivered');
  await status('read');
  await status('delivered'); // late, out-of-order webhook
  assert.equal(read().status, 'read');
  await status('failed', { errors: [{ code: 131047, title: 'Re-engagement message' }] });
  assert.equal(read().status, 'failed');
  assert.match(read().error, /24 hours/);
  assert.match(read().error, /\(error 131047\)$/);
});

test("failed messages show WhatsApp's error code in the inbox, without the repeated title", async () => {
  await say(text('hi'));
  const out = storedMessages().find((m) => m.direction === 'out');
  await wa.processWebhook({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '123' }, statuses: [{ id: out.wamid, recipient_id: CUSTOMER, status: 'failed', timestamp: String(Math.floor(Date.now() / 1000)), errors: [{ code: 131000, title: 'Something went wrong', error_data: { details: 'Something went wrong.' } }] }] } }] }],
  });
  assert.equal(db.read(`waConversations/${CUSTOMER}/messages/${out.wamid}`).error, 'Something went wrong (error 131000)');

  // refused straight away by WhatsApp: the code comes along too
  assert.equal(api.withCode('Recipient phone number not in allowed list', 131030), 'Recipient phone number not in allowed list (error 131030)');
  assert.equal(api.withCode('WhatsApp API timed out', 'network'), 'WhatsApp API timed out', 'only numeric WhatsApp codes are added');
  assert.equal(api.withCode('Already says (error 190)', 190), 'Already says (error 190)', 'never twice');
});

test('webhooks for a different phone number id are ignored', async () => {
  const p = payload(text('hi'));
  p.entry[0].changes[0].value.metadata.phone_number_id = '999';
  await wa.processWebhook(p);
  assert.equal(sent().length, 0);
  assert.equal(conv(), undefined);
});

// ─── settings / helpers ──────────────────────────────────────────────────────

test('settings are validated; blank FAQ rows are dropped', () => {
  const bad = settings.sanitize({ humanTimeoutHours: 0, businessHours: { enabled: true, days: [1], start: '19:00', end: '10:00' } });
  assert.equal(bad.errors.length, 2);
  const good = settings.sanitize({ aiMode: 'primary', faqs: [{ question: 'Q?', answer: 'A.' }, { question: '', answer: '' }], welcomeMessage: '  Hi {name}  ' });
  assert.deepEqual(good.errors, []);
  assert.equal(good.patch.faqs.length, 1);
  assert.equal(good.patch.welcomeMessage, 'Hi {name}');
  assert.equal(good.patch.aiMode, undefined, 'the removed AI setting is ignored');
});

test('business hours are checked in India time', () => {
  const s = { businessHours: { enabled: true, days: [1, 2, 3, 4, 5, 6], start: '10:00', end: '19:00' } };
  assert.equal(settings.isOpenNow(s, new Date('2026-11-23T05:00:00Z')), true);   // Mon 10:30 IST
  assert.equal(settings.isOpenNow(s, new Date('2026-11-23T14:00:00Z')), false);  // Mon 19:30 IST
  assert.equal(settings.isOpenNow(s, new Date('2026-11-22T06:00:00Z')), false);  // Sunday
  assert.equal(settings.hoursLabel(s), 'Mon–Sat, 10am–7pm IST');
});

test('order references are parsed without catching ordinary words', () => {
  assert.equal(waOrders.parseOrderRef('where is #ab12cd34'), 'AB12CD34');
  assert.equal(waOrders.parseOrderRef('order no: 12CD34AB status'), '12CD34AB');
  assert.equal(waOrders.parseOrderRef('order delivery charges'), null);
  assert.equal(waOrders.parseOrderRef('my order #DELIVERY'), null);
});

test('new orders store the normalised WhatsApp number for the bot', async () => {
  db.seed('products/cookie', { name: 'Ragi Cookie', price: 100, stock: 5, isActive: true, variants: [{ weight: '120g', price: 100, stock: 5 }] });
  const res = mockRes();
  await orders.createOrder({
    body: { items: [{ productId: 'cookie', selectedWeight: '120g', quantity: 1 }], customerInfo: { firstName: 'Asha', lastName: 'R', phone: '+91 98765-43210', address: '12 Lake Rd', city: 'Chennai', state: 'Tamil Nadu', pincode: '600002' } },
    user: { uid: 'u1', role: 'customer', email: 'a@example.com' }, headers: {}, id: 'req',
  }, res);
  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(db.read(`orders/${res.body.orderId}`).customerInfo.waPhone, CUSTOMER);
});
