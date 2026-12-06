/**
 * Ordering on WhatsApp: search → product → size → quantity → cart → checkout
 * (PIN + delivery check, name, address) → Razorpay payment link → paid via the
 * webhook → confirmation. Graph API and Razorpay are faked.
 */
'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { db, mockRes, sign, razorpayCalls, razorpayBehaviour } = require('./helpers/setup');
const wa = require('../controllers/whatsappController');
const orders = require('../controllers/orderController');
const settings = require('../services/waSettings');
const flowSvc = require('../services/waFlow');
const bot = require('../services/waBot');
const shop = require('../services/waShop');
const { invalidateProductCache } = require('../controllers/productController');

const CUSTOMER = '919876543210';
const ENV = { WHATSAPP_TOKEN: 'tok', WHATSAPP_PHONE_NUMBER_ID: '123', WHATSAPP_APP_SECRET: 's', WHATSAPP_VERIFY_TOKEN: 'v', DOMAIN: 'https://alimenture.in', ORDER_ALERT_EMAILS: '' };
const realFetch = global.fetch;
let calls;
let n = 0;

beforeEach(() => {
  db.reset();
  invalidateProductCache();
  settings._resetCache();
  flowSvc._resetCache();
  bot._internals.recent.clear();
  razorpayCalls.paymentLinks.length = 0;
  razorpayBehaviour.fetchPaymentLink = async (id) => ({ id, status: 'created', payments: [] });
  Object.assign(process.env, ENV);
  calls = [];
  global.fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url: String(url), body });
    return { ok: true, json: async () => (body?.status === 'read' ? { success: true } : { messages: [{ id: `wamid.s${calls.length}` }] }) };
  };
  const now = new Date();
  db.seed('products/ragi1', {
    title: 'RAGI BROWNIE', category: 'Others', description: 'Fudgy ragi brownie', createdAt: now,
    variants: [{ weight: '250 g', price: 200, mrp: 250, stock: 4 }, { weight: '500 g', price: 380, stock: 2 }],
  });
  db.seed('products/penta1', {
    title: 'PENTA BITES', category: 'Cookies', description: 'Five millet cookie', createdAt: now,
    variants: [{ weight: '120 g', price: 90, stock: 12 }],
  });
  db.seed('deliverySettings/global', { defaultDeliveryFee: 70, serviceByDefault: true });
});
afterEach(() => {
  global.fetch = realFetch;
  for (const k of Object.keys(ENV)) delete process.env[k];
});

const say = (msg) => wa.processWebhook({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '123' }, contacts: [{ wa_id: CUSTOMER, profile: { name: 'Asha R' } }], messages: [{ from: CUSTOMER, id: `wamid.in.${++n}`, timestamp: String(Math.floor(Date.now() / 1000)), ...msg }] } }] }],
});
const text = (b) => ({ type: 'text', text: { body: b } });
const tap = (id) => ({ type: 'interactive', interactive: { type: 'button_reply', button_reply: { id, title: id } } });
const sent = () => calls.filter((c) => c.body?.messaging_product && c.body.status !== 'read').map((c) => c.body);
const last = () => sent().at(-1);
const bodyOf = (m) => m.interactive?.body?.text || m.text?.body || '';
const ids = (m) => (m.interactive?.action?.buttons || []).map((b) => b.reply.id).concat((m.interactive?.action?.sections || []).flatMap((s) => s.rows.map((r) => r.id)));
const shopState = () => db.read(`waConversations/${CUSTOMER}`)?.shop || {};
const tick = () => new Promise((r) => setTimeout(r, 20));

async function fillCartAndAddress() {
  await say(tap('shop:qty:ragi1:0:2'));
  await say(tap('shop:checkout'));
  await say(text('600113'));
  await say(tap('shop:name:profile'));
  await say(text('12, Lake View Road, MGR Nagar'));
  await say(text('chennai'));
}

async function paidWebhook(orderId, linkId, eventId = 'evt_1') {
  const payload = {
    event: 'payment_link.paid',
    payload: {
      payment_link: { entity: { id: linkId, reference_id: orderId, notes: { orderId } } },
      payment: { entity: { id: 'pay_wa_1', status: 'captured', method: 'upi' } },
    },
  };
  const raw = Buffer.from(JSON.stringify(payload));
  const res = mockRes();
  await orders.razorpayWebhook({ body: raw, headers: { 'x-razorpay-signature': sign(process.env.RAZORPAY_WEBHOOK_SECRET, raw), 'x-razorpay-event-id': eventId }, id: 'req' }, res);
  return res;
}

test('search → product card → size → quantity → added to the cart', async () => {
  await say(text('search ragi'));
  const card = last();
  assert.equal(card.interactive.type, 'button');
  assert.deepEqual(ids(card), ['shop:add:ragi1', 'shop:browse', 'shop:search']);

  await say(tap('shop:add:ragi1'));
  assert.deepEqual(ids(last()), ['shop:var:ragi1:0', 'shop:var:ragi1:1'], 'two sizes in stock → choose a size');
  await say(tap('shop:var:ragi1:0'));
  assert.deepEqual(ids(last()), ['shop:qty:ragi1:0:1', 'shop:qty:ragi1:0:2', 'shop:qty:ragi1:0:3', 'shop:qty:ragi1:0:4'], 'only as many as are in stock');
  await say(tap('shop:qty:ragi1:0:2'));
  assert.match(bodyOf(last()), /Added 2 × \*Ragi Brownie 250 g\*[\s\S]*Cart: 2 items · ₹400/);
  assert.deepEqual(shopState().cart, [{ productId: 'ragi1', weight: '250 g', qty: 2 }]);
});

test('a typed quantity above the stock is capped; the cart can be edited', async () => {
  await say(tap('shop:var:penta1:0'));
  assert.ok(ids(last()).includes('shop:qtyx:penta1:0'), 'more than 9 in stock → "type a number"');
  await say(tap('shop:qtyx:penta1:0'));
  await say(text('20'));
  assert.match(bodyOf(last()), /Only 12 more available/);
  assert.equal(shopState().cart[0].qty, 12);

  await say(text('cart'));
  assert.match(bodyOf(last()), /12 × Penta Bites 120 g — ₹1,080/);
  await say(tap('shop:edit'));
  await say(tap('shop:rm:0'));
  assert.deepEqual(shopState().cart, []);
});

test('➕ / ➖ on a card add or remove one; Change qty sets the exact number', async () => {
  await say(tap('shop:pa:penta1:0'));
  assert.match(bodyOf(last()), /✅ \*Penta Bites 120 g\* × 1 in your cart\n🧺 Cart: 1 item · \*₹90\*/);
  assert.deepEqual(ids(last()), ['shop:checkout', 'shop:cart', 'shop:setq:penta1:0']);
  await say(tap('shop:pa:penta1:0'));
  await say(tap('shop:pa:ragi1:1')); // the 500 g size
  assert.deepEqual(shopState().cart, [{ productId: 'penta1', weight: '120 g', qty: 2 }, { productId: 'ragi1', weight: '500 g', qty: 1 }]);
  assert.match(bodyOf(last()), /Cart: 3 items · \*₹560\*/);
  await say(tap('shop:pr:penta1:0'));
  assert.equal(shopState().cart[0].qty, 1);

  await say(tap('shop:setq:penta1:0'));
  assert.match(bodyOf(last()), /How many \*Penta Bites 120 g\* would you like \(now 1\)/);
  await say(text('600113'));
  assert.match(bodyOf(last()), /type just a number/, 'a PIN code is not taken as a quantity');
  await say(text('20 packs'));
  assert.match(bodyOf(last()), /× 12 in your cart[\s\S]*Only 12 available, so I set 12/);
  assert.equal(shopState().cart[0].qty, 12);
  await say(tap('shop:setq:penta1:0'));
  await say(text('0'));
  assert.match(bodyOf(last()), /removed from your cart/);
  assert.deepEqual(shopState().cart, [{ productId: 'ragi1', weight: '500 g', qty: 1 }]);

  await say(tap('shop:pr:penta1:0'));
  assert.match(bodyOf(last()), /isn't in your cart/);
  await say(tap('shop:pr:ragi1:1'));
  assert.match(bodyOf(last()), /Your cart is empty now/);
});

test('➕ stops at the stock; several search results come as cards (one per size), or a list without photos', async () => {
  for (let i = 0; i < 3; i += 1) await say(tap('shop:pa:ragi1:1'));
  assert.match(bodyOf(last()), /You already have 2 × \*Ragi Brownie 500 g\*/);

  db.seed('products/ragi2', {
    title: 'RAGI COOKIES', category: 'Cookies', description: 'Crunchy ragi cookies', createdAt: new Date(),
    image: 'https://cdn.example.com/ragi-cookies.jpg', variants: [{ weight: '120 g', price: 95, stock: 6 }],
  });
  invalidateProductCache();
  await say(text('search ragi'));
  assert.equal(last().interactive.type, 'list', 'a result without a photo → tap-to-open list');
  assert.deepEqual(ids(last()).sort(), ['prod:ragi1', 'prod:ragi2'], 'one row per product (row ids must be unique)');

  db.seed('products/ragi1', { ...db.read('products/ragi1'), image: 'https://cdn.example.com/ragi-brownie.jpg' });
  invalidateProductCache();
  await say(text('search ragi'));
  const car = last().interactive;
  assert.equal(car.type, 'carousel');
  assert.deepEqual(car.action.cards.map((c) => c.action.buttons[0].quick_reply.id).sort(), ['shop:pa:ragi1:0', 'shop:pa:ragi1:1', 'shop:pa:ragi2:0']);
  const inCart = car.action.cards.find((c) => c.action.buttons[0].quick_reply.id === 'shop:pa:ragi1:1');
  assert.match(inCart.body.text, /500 g · \*₹380\*\n🧺 2 in your cart/);
});

test('checkout: PIN check with the delivery fee, name, address → summary → Razorpay link', async () => {
  await say(tap('shop:qty:ragi1:0:2'));
  await say(tap('shop:checkout'));
  assert.match(bodyOf(last()), /6-digit PIN code/);
  await say(text('6001'));
  assert.match(bodyOf(last()), /doesn't look like a PIN/);
  await say(text('600113'));
  // The fee comes from the website's own delivery engine (weight slab of the packed parcel).
  const fee = Number(bodyOf(last()).match(/We deliver to \*600113\* — delivery \*₹(\d+)\*/)?.[1]);
  assert.ok(fee > 0, 'delivery fee quoted for the PIN');
  assert.deepEqual(ids(last()), ['shop:name:profile']);
  await say(tap('shop:name:profile'));
  await say(text('12, Lake View Road, MGR Nagar'));
  assert.match(bodyOf(last()), /city or town/);
  await say(text('chennai'));
  const summary = last();
  const total = 400 + fee;
  assert.match(bodyOf(summary), new RegExp(`2 × Ragi Brownie 250 g — ₹400[\\s\\S]*Delivery \\(.+\\): ₹${fee}[\\s\\S]*Total: ₹${total}[\\s\\S]*Asha[\\s\\S]*Chennai, Tamil Nadu 600113`));
  assert.deepEqual(ids(summary), ['shop:place', 'shop:addr:new', 'shop:edit']);

  await say(tap('shop:place'));
  assert.equal(razorpayCalls.paymentLinks.length, 1);
  const linkReq = razorpayCalls.paymentLinks[0];
  assert.equal(linkReq.amount, total * 100, 'charged exactly what the summary showed');
  assert.equal(linkReq.customer.contact, '+919876543210');
  const order = db.read(`orders/${linkReq.reference_id}`);
  assert.equal(order.status, 'payment_pending');
  assert.equal(order.source, 'whatsapp');
  assert.equal(order.deliveryFee, fee);
  assert.match(order.razorpayPaymentLinkId, /^plink_/);
  assert.equal(order.razorpayOrderId, null);
  assert.equal(order.userId, `wa:${CUSTOMER}`);
  assert.deepEqual([order.customerInfo.city, order.customerInfo.state, order.customerInfo.waPhone], ['Chennai', 'Tamil Nadu', CUSTOMER]);
  assert.equal(db.read('products/ragi1').variants[0].stock, 2, 'stock is held while they pay');
  const pay = last();
  assert.equal(pay.interactive.type, 'cta_url');
  assert.equal(pay.interactive.action.parameters.url, order.paymentLinkUrl);
  assert.equal(pay.interactive.action.parameters.display_text, `Pay ₹${total}`);

  await say(tap('shop:place'));
  assert.equal(razorpayCalls.paymentLinks.length, 1, 'tapping again re-sends the same link — no second order');
  assert.equal(last().interactive.action.parameters.url, order.paymentLinkUrl);
});

test('paying the link confirms the order in the chat; next time the address is one tap', async () => {
  await fillCartAndAddress();
  await say(tap('shop:place'));
  const orderId = razorpayCalls.paymentLinks[0].reference_id;
  const { razorpayPaymentLinkId, totalAmount } = db.read(`orders/${orderId}`);

  const res = await paidWebhook(orderId, razorpayPaymentLinkId);
  assert.equal(res.statusCode, 200);
  await tick();
  const order = db.read(`orders/${orderId}`);
  assert.equal(order.status, 'pending');
  assert.equal(order.paymentConfirmedBy, 'webhook:payment_link.paid');
  assert.equal(order.razorpayPaymentId, 'pay_wa_1');
  const confirm = last();
  assert.match(bodyOf(confirm), new RegExp(`Payment received — thank you, Asha![\\s\\S]*2 × Ragi Brownie 250 g[\\s\\S]*₹${totalAmount}`));
  assert.deepEqual(ids(confirm), [`order:${orderId}`, 'shop:browse']);
  assert.deepEqual(shopState().cart, [], 'cart emptied once paid');

  // Track it straight away.
  await say(text('track'));
  assert.match(bodyOf(last()), /Order #.*Status/s);

  // Next order: the saved address is offered.
  await say(tap('shop:qty:penta1:0:1'));
  await say(tap('shop:checkout'));
  assert.deepEqual(ids(last()), ['shop:addr:same', 'shop:addr:new', 'shop:cart']);
  await say(tap('shop:addr:same'));
  assert.match(bodyOf(last()), /1 × Penta Bites 120 g — ₹90[\s\S]*Total: ₹\d+[\s\S]*12, Lake View Road, MGR Nagar, Chennai/);
  assert.deepEqual(ids(last()), ['shop:place', 'shop:addr:new', 'shop:edit']);
});

test('a PIN we can’t deliver to is refused before any order is made', async () => {
  db.seed('deliveryPincodes/110001', { deliveryAvailable: false, isActive: true });
  await say(tap('shop:qty:ragi1:0:1'));
  await say(tap('shop:checkout'));
  await say(text('110001'));
  assert.match(bodyOf(last()), /Sorry — We do not deliver to this PIN code yet/);
  assert.deepEqual(ids(last()), ['shop:addr:new', 'shop:human']);
  assert.equal(shopState().stage, 'pin');
  assert.equal(razorpayCalls.paymentLinks.length, 0);
});

test('an unpaid link expires: stock is released and the customer is told; the cart stays', async () => {
  await fillCartAndAddress();
  await say(tap('shop:place'));
  const orderId = razorpayCalls.paymentLinks[0].reference_id;
  const { reservationId } = db.read(`orders/${orderId}`);
  db.write(`stockReservations/${reservationId}`, { expiresAt: new Date(Date.now() - 1000) }, 'merge');
  await orders.cleanupExpiredReservations();
  await tick();
  assert.equal(db.read(`orders/${orderId}`).status, 'cancelled');
  assert.equal(db.read('products/ragi1').variants[0].stock, 4);
  assert.match(bodyOf(last()), /payment link for order .* expired/);
  assert.equal(shopState().cart.length, 1);
});

test('a link paid just before the cleanup is confirmed, not cancelled', async () => {
  await fillCartAndAddress();
  await say(tap('shop:place'));
  const orderId = razorpayCalls.paymentLinks[0].reference_id;
  const { reservationId } = db.read(`orders/${orderId}`);
  db.write(`stockReservations/${reservationId}`, { expiresAt: new Date(Date.now() - 1000) }, 'merge');
  razorpayBehaviour.fetchPaymentLink = async (id) => ({ id, status: 'paid', payments: [{ payment_id: 'pay_late', status: 'captured' }] });
  await orders.cleanupExpiredReservations();
  await tick();
  const order = db.read(`orders/${orderId}`);
  assert.equal(order.status, 'pending');
  assert.equal(order.razorpayPaymentId, 'pay_late');
});

test('typing cancel or menu leaves the checkout questions', async () => {
  await say(tap('shop:qty:ragi1:0:1'));
  await say(tap('shop:checkout'));
  await say(text('cancel'));
  assert.match(bodyOf(last()), /stopped\. Your cart is saved/);
  assert.equal(shopState().stage, null);
  await say(tap('shop:checkout'));
  await say(text('hi'));
  assert.equal(last().interactive.type, 'list', 'menu shown');
  assert.equal(shopState().stage, null);
});

test('checkout stops when the cart has more than the stock left', async () => {
  await say(tap('shop:qty:ragi1:0:3'));
  db.write('products/ragi1', { variants: [{ weight: '250 g', price: 200, stock: 1 }, { weight: '500 g', price: 380, stock: 2 }] }, 'merge');
  invalidateProductCache();
  await say(tap('shop:checkout'));
  assert.match(bodyOf(last()), /fix your cart first: Ragi Brownie 250 g is only 1 left/);
});

test('state from the PIN code, and typed states', () => {
  const { stateFromPin, matchState } = shop._internals;
  assert.equal(stateFromPin('600113'), 'Tamil Nadu');
  assert.equal(stateFromPin('560001'), 'Karnataka');
  assert.equal(stateFromPin('403001'), 'Goa');
  assert.equal(stateFromPin('834001'), 'Jharkhand');
  assert.equal(stateFromPin('605001'), null, 'Puducherry / Tamil Nadu border — ask');
  assert.equal(matchState('tamilnadu'), 'Tamil Nadu');
  assert.equal(matchState('KA'), 'Karnataka');
  assert.equal(matchState('Pondicherry'), 'Puducherry');
  assert.equal(matchState('Narnia'), null);
});
