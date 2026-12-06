/**
 * waShop.js — order on WhatsApp: swipeable product cards (➕ / ➖ on each, or type
 * a quantity) or search → cart → checkout (PIN code first: delivery check + fee) →
 * name / address → summary → Razorpay payment link → confirmation → tracking.
 *
 * Orders go through the website's own checkout core (orderController.placeOrder),
 * so stock, delivery fees, Shiprocket, emails to the team and Admin → Orders all
 * work exactly as for website orders. The customer pays on a Razorpay payment
 * link; the Razorpay webhook (payment_link.paid) confirms the order and calls
 * onOrderPaid() below.
 *
 * Conversation state lives on waConversations/{waId}.shop:
 *   stage         what the next typed message is ('search' | 'qty' | 'pin' | 'name' | 'address' | 'city' | 'state')
 *   cart          [{ productId, weight, qty }]
 *   pending       { productId, vi, mode } — product waiting for a typed quantity
 *                 (mode 'set' = the number replaces the cart quantity, else it is added)
 *   checkout      address + delivery quote being collected
 *   savedAddress  last address used (offered next time)
 *   pendingOrder  the unpaid order + its payment link (re-sent instead of a duplicate order)
 *
 * Reply ids: "shop:<action>[:args]".
 */
'use strict';

const db = require('../config/firebase');
const log = require('../lib/logger');
const api = require('./waCloudApi');
const store = require('./waStore');
const waCatalog = require('./waCatalog');
const waMedia = require('./waMedia');
const { computeDeliveryFee, DeliveryError, getPincodeRule, partnerOf, courierRateFor, isValidPincode } = require('./deliveryService');
const { variantShipping, quotePackage, OVERSIZE_MESSAGE } = require('./packageService');
const locations = require('./locationService');
const whatsapp = require('./whatsappService');
const { titleCase } = require('./faqBot');

/** "2 × Ragi Brownie 250 g" for an order line (product names are stored in capitals). */
const itemLabel = (it) => `${titleCase(it.name)}${it.selectedWeight && it.selectedWeight !== 'Standard' ? ` ${it.selectedWeight}` : ''}`;

const B = api.build;
const money = waCatalog.money;
const MAX_LINES = 10;
const MAX_QTY = 50;
const PAY_MINUTES = 30;
const STAGE_TTL_MS = 2 * 60 * 60 * 1000;

// Lazy: waBot requires this module.
const bot = () => require('./waBot');
const send = (waId, msg) => bot().send(waId, msg);
const sendText = (waId, text) => send(waId, B.text(text));

// ─── state ───────────────────────────────────────────────────────────────────

const CHECKOUT_KEYS = ['pincode', 'city', 'state', 'name', 'address', 'fee', 'eta'];
const fixed = (obj, keys) => (obj ? Object.fromEntries(keys.map((k) => [k, obj[k] ?? null])) : null);

function shopOf(conv) {
  const s = conv?.shop || {};
  const stale = s.stageAt && Date.now() - store.ms(s.stageAt) > STAGE_TTL_MS;
  return {
    stage: stale ? null : s.stage || null,
    stageAt: stale ? null : s.stageAt || null,
    cart: Array.isArray(s.cart) ? s.cart.filter((l) => l && l.productId && l.qty > 0) : [],
    pending: s.pending || null,
    checkout: s.checkout || null,
    savedAddress: s.savedAddress || null,
    pendingOrder: s.pendingOrder || null,
  };
}

/** Write the whole shop state (fixed keys, so merges never leave stale fields). */
async function saveShop(ctx, shop) {
  const clean = {
    stage: shop.stage || null,
    stageAt: shop.stage ? new Date() : null,
    cart: shop.cart.slice(0, MAX_LINES).map((l) => ({ productId: l.productId, weight: l.weight || '', qty: l.qty })),
    pending: shop.pending ? { productId: shop.pending.productId, vi: shop.pending.vi, mode: shop.pending.mode || null } : null,
    checkout: fixed(shop.checkout, CHECKOUT_KEYS),
    savedAddress: fixed(shop.savedAddress, ['name', 'address', 'city', 'state', 'pincode']),
    pendingOrder: fixed(shop.pendingOrder, ['orderId', 'url', 'total', 'cartKey', 'expiresAt']),
  };
  ctx.conv = await store.patchConversation(ctx.waId, { shop: clean });
  return clean;
}

const cartKey = (cart) => cart.map((l) => `${l.productId}|${l.weight}|${l.qty}`).sort().join(',');
const cartCount = (cart) => cart.reduce((s, l) => s + l.qty, 0);
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';
const shortId = (id) => `#${String(id).slice(-8).toUpperCase()}`;
const prettyNumber = (waId) => (/^91\d{10}$/.test(waId) ? `+91 ${waId.slice(2, 7)} ${waId.slice(7)}` : `+${waId}`);

async function catalogMap() {
  return new Map((await waCatalog.products()).map((p) => [p.id, p]));
}

/** Cart lines with live names, prices and stock problems. */
function viewCart(cart, catalog) {
  let subtotal = 0;
  const lines = cart.map((l) => {
    const p = catalog.get(l.productId);
    const v = p?.variants.find((x) => x.weight === l.weight);
    const label = p ? `${p.name}${l.weight ? ` ${l.weight}` : ''}` : 'Unavailable product';
    if (!p || !v) return { ...l, label, problem: 'no longer available', total: 0 };
    const total = v.price * l.qty;
    subtotal += total;
    const problem = v.stock <= 0 ? 'sold out' : v.stock < l.qty ? `only ${v.stock} left` : null;
    return { ...l, label, price: v.price, stock: v.stock, total, problem };
  });
  return { lines, subtotal };
}

const linesText = (lines) => lines.map((l) => `${l.qty} × ${l.label} — ${money(l.total)}${l.problem ? ` ⚠ ${l.problem}` : ''}`).join('\n');

// ─── PIN → state (Indian postal circles) ─────────────────────────────────────

const PIN2 = {
  11: 'Delhi', 12: 'Haryana', 13: 'Haryana', 14: 'Punjab', 15: 'Punjab', 16: 'Punjab', 17: 'Himachal Pradesh',
  18: 'Jammu and Kashmir', 19: 'Jammu and Kashmir', 20: 'Uttar Pradesh', 21: 'Uttar Pradesh', 22: 'Uttar Pradesh',
  23: 'Uttar Pradesh', 25: 'Uttar Pradesh', 27: 'Uttar Pradesh', 28: 'Uttar Pradesh',
  30: 'Rajasthan', 31: 'Rajasthan', 32: 'Rajasthan', 33: 'Rajasthan', 34: 'Rajasthan',
  36: 'Gujarat', 37: 'Gujarat', 38: 'Gujarat', 39: 'Gujarat',
  40: 'Maharashtra', 41: 'Maharashtra', 42: 'Maharashtra', 43: 'Maharashtra', 44: 'Maharashtra',
  45: 'Madhya Pradesh', 46: 'Madhya Pradesh', 47: 'Madhya Pradesh', 48: 'Madhya Pradesh', 49: 'Chhattisgarh',
  50: 'Telangana', 51: 'Andhra Pradesh', 52: 'Andhra Pradesh', 53: 'Andhra Pradesh',
  56: 'Karnataka', 57: 'Karnataka', 58: 'Karnataka', 59: 'Karnataka',
  60: 'Tamil Nadu', 61: 'Tamil Nadu', 62: 'Tamil Nadu', 63: 'Tamil Nadu', 64: 'Tamil Nadu',
  67: 'Kerala', 68: 'Kerala', 69: 'Kerala',
  70: 'West Bengal', 71: 'West Bengal', 72: 'West Bengal', 73: 'West Bengal', 74: 'West Bengal',
  75: 'Odisha', 76: 'Odisha', 77: 'Odisha', 78: 'Assam', 80: 'Bihar', 84: 'Bihar', 85: 'Bihar',
};
const PIN3 = {
  160: 'Chandigarh', 194: 'Ladakh', 246: 'Uttarakhand', 248: 'Uttarakhand', 249: 'Uttarakhand', 263: 'Uttarakhand',
  403: 'Goa', 737: 'Sikkim', 744: 'Andaman and Nicobar Islands',
  790: 'Arunachal Pradesh', 791: 'Arunachal Pradesh', 792: 'Arunachal Pradesh', 793: 'Meghalaya', 794: 'Meghalaya',
  795: 'Manipur', 796: 'Mizoram', 797: 'Nagaland', 798: 'Nagaland', 799: 'Tripura',
  814: 'Jharkhand', 815: 'Jharkhand', 816: 'Jharkhand', 822: 'Jharkhand', 825: 'Jharkhand', 826: 'Jharkhand',
  827: 'Jharkhand', 828: 'Jharkhand', 829: 'Jharkhand', 831: 'Jharkhand', 832: 'Jharkhand', 833: 'Jharkhand',
  834: 'Jharkhand', 835: 'Jharkhand', 800: 'Bihar', 801: 'Bihar', 802: 'Bihar', 803: 'Bihar', 804: 'Bihar',
  805: 'Bihar', 811: 'Bihar', 812: 'Bihar', 813: 'Bihar', 821: 'Bihar', 823: 'Bihar', 824: 'Bihar',
};
const AMBIGUOUS3 = new Set([244, 247, 262, 396, 605]); // straddle two states — ask

function stateFromPin(pin) {
  const p3 = Number(String(pin).slice(0, 3));
  if (AMBIGUOUS3.has(p3)) return null;
  return PIN3[p3] || PIN2[Number(String(pin).slice(0, 2))] || null;
}

const STATE_ALIASES = {
  tn: 'Tamil Nadu', tamilnadu: 'Tamil Nadu', ka: 'Karnataka', kl: 'Kerala', ap: 'Andhra Pradesh', ts: 'Telangana', tg: 'Telangana',
  mh: 'Maharashtra', dl: 'Delhi', newdelhi: 'Delhi', wb: 'West Bengal', up: 'Uttar Pradesh', mp: 'Madhya Pradesh', gj: 'Gujarat',
  rj: 'Rajasthan', pb: 'Punjab', hr: 'Haryana', hp: 'Himachal Pradesh', jk: 'Jammu and Kashmir', br: 'Bihar', jh: 'Jharkhand',
  or: 'Odisha', od: 'Odisha', orissa: 'Odisha', as: 'Assam', ga: 'Goa', py: 'Puducherry', pondicherry: 'Puducherry',
  uk: 'Uttarakhand', ut: 'Uttarakhand', uttaranchal: 'Uttarakhand', cg: 'Chhattisgarh', ch: 'Chandigarh',
};
const squash = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');

function matchState(text) {
  const t = squash(text);
  if (!t) return null;
  if (STATE_ALIASES[t]) return STATE_ALIASES[t];
  return locations.listStates().find((s) => squash(s) === t) || null;
}

// ─── product card, size, quantity ────────────────────────────────────────────

const CARDS = 10; // WhatsApp's carousel limit

const lineQty = (cart, productId, weight) => cart.filter((l) => l.productId === productId && l.weight === weight).reduce((s, l) => s + l.qty, 0);
const plusMinus = (productId, vi) => [{ id: `shop:pa:${productId}:${vi}`, title: '➕ Add' }, { id: `shop:pr:${productId}:${vi}`, title: '➖ Remove' }];

/** Card text: name / size · price / how many are already in the cart (≤160 chars, 3 lines). */
function cardText(p, v, inCart) {
  const price = `${v.mrp ? `~${money(v.mrp)}~ ` : ''}*${money(v.price)}*`;
  const second = `${v.weight ? `${v.weight} · ` : ''}${price}`;
  const third = inCart ? `🧺 ${inCart} in your cart` : '';
  const room = 160 - second.length - third.length - 8;
  const name = p.name.length > room ? `${p.name.slice(0, Math.max(10, room - 1))}…` : p.name;
  return [`*${name}*`, second, third].filter(Boolean).join('\n');
}

/**
 * Products as swipeable cards (photo, name, price, ➕ / ➖), one card per in-stock
 * size, 10 per message; "Show more" follows when there are more. Falls back to a
 * tap-to-open list when a card has no photo or WhatsApp rejects the carousel.
 *   pageId(n) → reply id that opens page n of the same set (omit: no paging)
 */
async function showcase(ctx, { title, items, page = 0, pageId = null }) {
  const shop = shopOf(ctx.conv);
  const entries = items.flatMap((p) => p.variants.map((v, vi) => ({ p, v, vi })).filter((e) => e.v.inStock));
  if (!entries.length) {
    return send(ctx.waId, B.buttons(`${title}\n\nEverything here is sold out right now — please check back soon.`, [{ id: 'shop:browse', title: '🛍️ Shop products' }, { id: 'shop:search', title: '🔎 Search' }]));
  }
  if (entries.length === 1 && page === 0) return productCard(ctx, entries[0].p.id);
  const from = pageId ? page * CARDS : 0;
  const slice = entries.slice(from, from + CARDS);
  const more = pageId && entries.length > from + CARDS;
  const soldOut = page === 0 ? items.filter((p) => !p.inStock).length : 0;
  const head = [
    title,
    entries.length > CARDS && pageId ? `Showing ${from + 1}–${from + slice.length} of ${entries.length}.` : null,
    'Swipe ➡️ to see them all · tap *➕ Add* to put one in your cart.',
    soldOut ? `_${soldOut} more ${soldOut === 1 ? 'is' : 'are'} sold out right now._` : null,
  ].filter(Boolean).join('\n');

  let r = null;
  if (slice.length >= 2 && slice.every((e) => e.p.imageUrl)) {
    const urls = slice.map((e) => e.p.imageUrl);
    const ids = await waMedia.idsFor(urls); // uploaded photos deliver in seconds, links take a minute
    const cards = (useIds) => slice.map((e) => ({
      imageUrl: e.p.imageUrl,
      imageId: useIds ? ids.get(e.p.imageUrl) || null : null,
      text: cardText(e.p, e.v, lineQty(shop.cart, e.p.id, e.v.weight)),
      buttons: plusMinus(e.p.id, e.vi),
    }));
    r = await send(ctx.waId, B.carousel(head, cards(true)));
    if (!r?.ok && urls.some((u) => ids.get(u))) { // a stale media id? forget them and use the links once
      waMedia.forget(urls);
      r = await send(ctx.waId, B.carousel(head, cards(false)));
    }
  }
  if (!r?.ok) {
    const products = [...new Map(slice.map((e) => [e.p.id, e.p])).values()]; // list row ids must be unique
    const rows = products.map((p) => ({ id: `prod:${p.id}`, title: p.name, description: waCatalog.priceLine(p) }));
    r = await send(ctx.waId, B.list(`${title} — tap a product for its photo and to add it:`, 'View products', [{ title: 'Products', rows }], { footer: 'Reply menu to go back' }));
  }
  if (more) {
    r = await send(ctx.waId, B.buttons(`${entries.length - from - slice.length} more to see.`, [
      { id: pageId(page + 1), title: '➡️ Show more' },
      shop.cart.length ? { id: 'shop:cart', title: `🧺 View cart (${cartCount(shop.cart)})` } : { id: 'shop:browse', title: '🛍️ Categories' },
    ]));
  }
  return r; // never null: the bot treats null as "not handled"
}

/** ➕ / ➖ on a card: one more or one less of that size in the cart. */
async function quickAdd(ctx, productId, vi, delta) {
  const catalog = await catalogMap();
  const p = catalog.get(productId);
  const v = p?.variants[vi];
  if (!p || !v) return sendText(ctx.waId, 'Sorry, that product isn\'t available any more. Type *menu* to browse our range.');
  const shop = shopOf(ctx.conv);
  shop.stage = null;
  shop.pending = null;
  const label = `${p.name}${v.weight ? ` ${v.weight}` : ''}`;
  let line = shop.cart.find((l) => l.productId === productId && l.weight === v.weight);
  if (delta > 0) {
    if (!v.inStock) return send(ctx.waId, B.buttons(`Sorry, *${label}* is sold out right now.`, [{ id: 'shop:browse', title: '🛍️ Shop products' }, { id: 'shop:cart', title: '🧺 View cart' }]));
    const cap = Math.min(v.stock, MAX_QTY);
    if (line && line.qty >= cap) {
      return send(ctx.waId, B.buttons(`You already have ${line.qty} × *${label}* in your cart — that's the most we can send right now.`, [{ id: 'shop:checkout', title: '✅ Checkout' }, { id: 'shop:cart', title: '🧺 View cart' }]));
    }
    if (line) line.qty += 1;
    else if (shop.cart.length >= MAX_LINES) {
      return send(ctx.waId, B.buttons(`Your cart already has ${MAX_LINES} different items — please check out first.`, [{ id: 'shop:checkout', title: '✅ Checkout' }, { id: 'shop:cart', title: '🧺 View cart' }]));
    } else {
      line = { productId, weight: v.weight, qty: 1 };
      shop.cart.push(line);
    }
  } else {
    if (!line) return send(ctx.waId, B.buttons(`*${label}* isn't in your cart.`, [{ id: `shop:pa:${productId}:${vi}`, title: '➕ Add one' }, { id: 'shop:cart', title: '🧺 View cart' }]));
    line.qty -= 1;
    if (line.qty <= 0) shop.cart.splice(shop.cart.indexOf(line), 1);
  }
  await saveShop(ctx, shop);
  return cartUpdate(ctx, shop, catalog, line && line.qty > 0 ? `✅ *${label}* × ${line.qty} in your cart` : `🗑️ *${label}* removed from your cart`, productId, vi);
}

/** After a cart change: what changed, the cart total and the next steps. */
async function cartUpdate(ctx, shop, catalog, what, productId, vi) {
  if (!shop.cart.length) {
    return send(ctx.waId, B.buttons(`${what}\n\nYour cart is empty now.`, [{ id: 'shop:browse', title: '🛍️ Shop products' }, { id: 'shop:search', title: '🔎 Search' }]));
  }
  const { subtotal } = viewCart(shop.cart, catalog);
  const n = cartCount(shop.cart);
  return send(ctx.waId, B.buttons(
    `${what}\n🧺 Cart: ${n} item${n === 1 ? '' : 's'} · *${money(subtotal)}*\n\n_Tap ➕ again for more, or *Change qty* to type how many._`,
    [{ id: 'shop:checkout', title: '✅ Checkout' }, { id: 'shop:cart', title: '🧺 View cart' }, { id: `shop:setq:${productId}:${vi}`, title: '🔢 Change qty' }],
  ));
}

/** "Change qty": the next number typed becomes that size's cart quantity (0 removes it). */
async function askSetQty(ctx, productId, vi) {
  const p = (await catalogMap()).get(productId);
  const v = p?.variants[vi];
  if (!v) return sendText(ctx.waId, 'Sorry, that product isn\'t available any more. Type *menu* to browse our range.');
  const shop = shopOf(ctx.conv);
  shop.stage = 'qty';
  shop.pending = { productId, vi, mode: 'set' };
  await saveShop(ctx, shop);
  const now = lineQty(shop.cart, productId, v.weight);
  return sendText(ctx.waId, `How many *${p.name}${v.weight ? ` ${v.weight}` : ''}* would you like${now ? ` (now ${now})` : ''}? Type a number — *0* removes it.`);
}

async function setQty(ctx, productId, vi, n) {
  const catalog = await catalogMap();
  const p = catalog.get(productId);
  const v = p?.variants[vi];
  const shop = shopOf(ctx.conv);
  shop.stage = null;
  shop.pending = null;
  if (!p || !v) {
    await saveShop(ctx, shop);
    return sendText(ctx.waId, 'Sorry, that product isn\'t available any more. Type *menu* to browse our range.');
  }
  const label = `${p.name}${v.weight ? ` ${v.weight}` : ''}`;
  const cap = Math.min(v.stock, MAX_QTY);
  const want = Math.max(0, n);
  const qty = Math.min(want, cap);
  let line = shop.cart.find((l) => l.productId === productId && l.weight === v.weight);
  if (qty <= 0) {
    if (line) shop.cart.splice(shop.cart.indexOf(line), 1);
    line = null;
  } else if (line) line.qty = qty;
  else if (shop.cart.length >= MAX_LINES) {
    await saveShop(ctx, shop);
    return send(ctx.waId, B.buttons(`Your cart already has ${MAX_LINES} different items — please check out first.`, [{ id: 'shop:checkout', title: '✅ Checkout' }, { id: 'shop:cart', title: '🧺 View cart' }]));
  } else {
    line = { productId, weight: v.weight, qty };
    shop.cart.push(line);
  }
  await saveShop(ctx, shop);
  const note = want > cap && cap > 0 ? `\n_Only ${cap} available, so I set ${cap}._` : want > 0 && cap <= 0 ? '\n_Sorry, it just sold out._' : '';
  return cartUpdate(ctx, shop, catalog, `${line ? `✅ *${label}* × ${line.qty} in your cart` : `🗑️ *${label}* removed from your cart`}${note}`, productId, vi);
}

/** One product: photo, prices, ➕ / ➖ (a "Choose size" button when it comes in several sizes). */
async function productCard(ctx, productId) {
  const catalog = await catalogMap();
  const p = catalog.get(productId);
  if (!p) return sendText(ctx.waId, 'Sorry, that product isn\'t available any more. Type *menu* to browse our range.');
  const shop = shopOf(ctx.conv);
  const sizes = p.variants.map((v, vi) => ({ v, vi })).filter(({ v }) => v.inStock);
  const buttons = [];
  if (sizes.length === 1) buttons.push(...plusMinus(p.id, sizes[0].vi));
  else if (sizes.length > 1) buttons.push({ id: `shop:add:${p.id}`, title: '🛒 Choose size' });
  buttons.push(shop.cart.length ? { id: 'shop:cart', title: `🧺 View cart (${cartCount(shop.cart)})` } : { id: 'shop:browse', title: '🛍️ More products' });
  if (buttons.length < 3) buttons.push({ id: 'shop:search', title: '🔎 Search' });
  const body = waCatalog.productText(p);
  const imageId = p.imageUrl ? await waMedia.idFor(p.imageUrl) : null;
  let r = await send(ctx.waId, B.buttons(body, buttons, { imageUrl: p.imageUrl || undefined, imageId: imageId || undefined, footer: 'Reply menu for more options' }));
  if (!r.ok && imageId) { // a stale media id? forget it and try the photo link once
    waMedia.forget([p.imageUrl]);
    r = await send(ctx.waId, B.buttons(body, buttons, { imageUrl: p.imageUrl, footer: 'Reply menu for more options' }));
  }
  // Meta rejects the whole message if it can't fetch the photo — retry without it.
  if (!r.ok && p.imageUrl) return send(ctx.waId, B.buttons(body, buttons, { footer: 'Reply menu for more options' }));
  return r;
}

async function chooseSize(ctx, productId) {
  const p = (await catalogMap()).get(productId);
  if (!p || !p.inStock) return sendText(ctx.waId, 'Sorry, that product is sold out right now. Type *menu* to see what else we have.');
  const sizes = p.variants.map((v, vi) => ({ v, vi })).filter(({ v }) => v.inStock);
  if (sizes.length === 1) return chooseQty(ctx, productId, sizes[0].vi);
  return send(ctx.waId, B.list(`Which size of *${p.name}*?`, 'Choose size', [{
    title: 'Sizes',
    rows: sizes.map(({ v, vi }) => ({ id: `shop:var:${p.id}:${vi}`, title: v.weight || p.name, description: `${money(v.price)}${v.mrp ? ` (MRP ${money(v.mrp)})` : ''}` })),
  }]));
}

async function chooseQty(ctx, productId, vi) {
  const p = (await catalogMap()).get(productId);
  const v = p?.variants[vi];
  if (!v || !v.inStock) return sendText(ctx.waId, 'Sorry, that size just sold out. Type *menu* to see what else we have.');
  const inCart = shopOf(ctx.conv).cart.filter((l) => l.productId === productId && l.weight === v.weight).reduce((s, l) => s + l.qty, 0);
  const max = Math.min(v.stock - inCart, MAX_QTY - inCart);
  if (max <= 0) return send(ctx.waId, B.buttons(`You already have all ${inCart} we can send of *${p.name} ${v.weight}* in your cart.`, [{ id: 'shop:cart', title: '🧺 View cart' }, { id: 'shop:checkout', title: '✅ Checkout' }]));
  const rows = [];
  for (let n = 1; n <= Math.min(max, 9); n += 1) rows.push({ id: `shop:qty:${productId}:${vi}:${n}`, title: `${n}`, description: money(v.price * n) });
  if (max > 9) rows.push({ id: `shop:qtyx:${productId}:${vi}`, title: 'More than 9', description: `Type any number up to ${max}` });
  return send(ctx.waId, B.list(`How many *${p.name}${v.weight ? ` ${v.weight}` : ''}*? (${money(v.price)} each)`, 'Choose quantity', [{ title: 'Quantity', rows }]));
}

async function addToCart(ctx, productId, vi, qty) {
  const catalog = await catalogMap();
  const p = catalog.get(productId);
  const v = p?.variants[vi];
  if (!v || !v.inStock) return sendText(ctx.waId, 'Sorry, that just sold out. Type *menu* to see what else we have.');
  const shop = shopOf(ctx.conv);
  const line = shop.cart.find((l) => l.productId === productId && l.weight === v.weight);
  const already = line ? line.qty : 0;
  const allowed = Math.min(v.stock, MAX_QTY) - already;
  if (allowed <= 0) return chooseQty(ctx, productId, vi);
  const add = Math.min(qty, allowed);
  if (line) line.qty += add;
  else if (shop.cart.length >= MAX_LINES) return send(ctx.waId, B.buttons(`Your cart already has ${MAX_LINES} different items — please check out first.`, [{ id: 'shop:checkout', title: '✅ Checkout' }, { id: 'shop:cart', title: '🧺 View cart' }]));
  else shop.cart.push({ productId, weight: v.weight, qty: add });
  shop.stage = null;
  shop.pending = null;
  await saveShop(ctx, shop);
  const { subtotal } = viewCart(shop.cart, catalog);
  const note = add < qty ? `\n_Only ${add} more available, so I added ${add}._` : '';
  return send(ctx.waId, B.buttons(
    `✅ Added ${add} × *${p.name}${v.weight ? ` ${v.weight}` : ''}*${note}\n\n🧺 Cart: ${cartCount(shop.cart)} item${cartCount(shop.cart) === 1 ? '' : 's'} · ${money(subtotal)}`,
    [{ id: 'shop:checkout', title: '✅ Checkout' }, { id: 'shop:browse', title: '🛍️ Add more' }, { id: 'shop:cart', title: '🧺 View cart' }],
  ));
}

// ─── cart ────────────────────────────────────────────────────────────────────

async function showCart(ctx, prefix = '') {
  const shop = shopOf(ctx.conv);
  if (!shop.cart.length) {
    return send(ctx.waId, B.buttons(`${prefix}Your cart is empty. Browse our range or search for a product to add something.`, [{ id: 'shop:browse', title: '🛍️ Shop products' }, { id: 'shop:search', title: '🔎 Search' }]));
  }
  const { lines, subtotal } = viewCart(shop.cart, await catalogMap());
  const body = `${prefix}🧺 *Your cart*\n\n${linesText(lines)}\n\nSubtotal: *${money(subtotal)}*\n_Delivery is added at checkout, after your PIN code._`;
  return send(ctx.waId, B.buttons(body, [{ id: 'shop:checkout', title: '✅ Checkout' }, { id: 'shop:browse', title: '🛍️ Add more' }, { id: 'shop:edit', title: '✏️ Edit cart' }]));
}

async function editCart(ctx) {
  const shop = shopOf(ctx.conv);
  if (!shop.cart.length) return showCart(ctx);
  const { lines } = viewCart(shop.cart, await catalogMap());
  const rows = lines.map((l, i) => ({ id: `shop:rm:${i}`, title: `Remove ${l.label}`, description: `${l.qty} × ${money(l.price || 0)}` })).slice(0, 9);
  rows.push({ id: 'shop:clear', title: 'Empty the cart', description: 'Remove everything' });
  return send(ctx.waId, B.list('Tap an item to remove it. To change a quantity, remove it and add it again.', 'Edit cart', [{ title: 'Your cart', rows }]));
}

async function removeLine(ctx, i) {
  const shop = shopOf(ctx.conv);
  if (i >= 0 && i < shop.cart.length) shop.cart.splice(i, 1);
  await saveShop(ctx, shop);
  return showCart(ctx, 'Removed. ');
}

async function clearCart(ctx) {
  const shop = shopOf(ctx.conv);
  shop.cart = [];
  shop.stage = null;
  await saveShop(ctx, shop);
  return showCart(ctx, '🗑️ Cart emptied. ');
}

// ─── search ──────────────────────────────────────────────────────────────────

async function startSearch(ctx) {
  const shop = shopOf(ctx.conv);
  shop.stage = 'search';
  await saveShop(ctx, shop);
  return sendText(ctx.waId, '🔎 What are you looking for? Type a product name — e.g. *ragi cookies*, *ghee* or *honey*.');
}

const words = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 1);

async function search(ctx, query) {
  const shop = shopOf(ctx.conv);
  if (shop.stage === 'search') { shop.stage = null; await saveShop(ctx, shop); }
  const q = words(query).filter((w) => !['the', 'and', 'for', 'some', 'want', 'need', 'buy', 'show', 'me', 'any', 'do', 'you', 'have'].includes(w));
  const list = await waCatalog.products();
  const scored = list.map((p) => {
    const name = words(p.name);
    const rest = words(`${p.category} ${p.tagline} ${p.ingredients}`);
    let score = 0;
    for (const w of q) {
      const stem = w.replace(/(es|s)$/, '');
      if (name.some((n) => n === w || n.replace(/(es|s)$/, '') === stem)) score += 3;
      else if (name.some((n) => n.startsWith(stem) && stem.length >= 3)) score += 2;
      else if (rest.some((n) => n === w || n.startsWith(stem) && stem.length >= 3)) score += 1;
    }
    return { p, score: score + (p.inStock ? 0.5 : 0) };
  }).filter((x) => x.score >= 1).sort((a, b) => b.score - a.score);
  if (!scored.length) {
    return send(ctx.waId, B.buttons(`I couldn't find anything for “${String(query).slice(0, 40)}”. Try another word, or browse everything.`, [{ id: 'shop:search', title: '🔎 Search again' }, { id: 'shop:browse', title: '🛍️ Shop products' }]));
  }
  if (scored.length === 1) return productCard(ctx, scored[0].p.id);
  return showcase(ctx, { title: `🔎 Found for “${String(query).slice(0, 40)}”:`, items: scored.slice(0, CARDS).map((x) => x.p) });
}

// ─── checkout ────────────────────────────────────────────────────────────────

/** The same delivery check + fee the website checkout uses. Throws DeliveryError. */
async function quoteDelivery(cart, pincode) {
  const ids = [...new Set(cart.map((l) => l.productId))];
  const docs = await db.getAll(...ids.map((id) => db.collection('products').doc(id)));
  const products = new Map(docs.filter((d) => d.exists).map((d) => [d.id, d.data()]));
  let subtotal = 0;
  const items = [];
  for (const l of cart) {
    const p = products.get(l.productId);
    const variants = p?.variants || [];
    const vi = variants.findIndex((v) => String(v.weight || '').trim() === l.weight);
    if (vi === -1) continue;
    subtotal += Number(variants[vi].price || 0) * l.qty;
    items.push({ productId: l.productId, selectedWeight: variants[vi].weight, quantity: l.qty, ...variantShipping(variants[vi]), ...(p.requiresBox === true ? { requiresBox: true } : {}) });
  }
  const partner = partnerOf(await getPincodeRule(pincode));
  const pkg = await quotePackage(items, { rateLookup: partner === 'shiprocket' ? (kg) => courierRateFor(pincode, kg, 'standard') : undefined });
  const delivery = await computeDeliveryFee({ pincode, method: 'standard', subtotal, weightKg: pkg?.chargeableKg ?? null });
  if (pkg?.oversize && delivery.partner !== 'local') throw new DeliveryError('PARCEL_TOO_LARGE', OVERSIZE_MESSAGE);
  return { fee: delivery.fee, eta: delivery.eta, subtotal, items };
}

async function checkout(ctx) {
  const shop = shopOf(ctx.conv);
  if (!/^91[6-9]\d{9}$/.test(ctx.waId)) {
    return sendText(ctx.waId, `WhatsApp ordering works for Indian mobile numbers. Please order on our website instead: ${(process.env.DOMAIN || 'https://alimenture.in').replace(/\/+$/, '')}/shop`);
  }
  if (!shop.cart.length) return showCart(ctx);
  const { lines } = viewCart(shop.cart, await catalogMap());
  const bad = lines.filter((l) => l.problem);
  if (bad.length) return showCart(ctx, `⚠ Please fix your cart first: ${bad.map((l) => `${l.label} is ${l.problem}`).join('; ')}. Use *Edit cart* to remove it.\n\n`);
  shop.checkout = null;
  if (shop.savedAddress?.pincode) {
    shop.stage = null;
    await saveShop(ctx, shop);
    const a = shop.savedAddress;
    return send(ctx.waId, B.buttons(`📍 Deliver to this address?\n\n*${a.name}*\n${a.address}, ${a.city}, ${a.state} ${a.pincode}`, [
      { id: 'shop:addr:same', title: '📍 Yes, this one' }, { id: 'shop:addr:new', title: '✏️ New address' }, { id: 'shop:cart', title: '🧺 View cart' },
    ]));
  }
  return askPin(ctx, shop);
}

async function askPin(ctx, shop = shopOf(ctx.conv)) {
  shop.stage = 'pin';
  shop.checkout = {};
  await saveShop(ctx, shop);
  return sendText(ctx.waId, '📍 Please send the *6-digit PIN code* for delivery — I\'ll check we deliver there and work out the delivery charge.\n\n_Type *cancel* anytime to stop._');
}

async function onPin(ctx, text) {
  const pin = String(text).replace(/\D/g, '');
  const shop = shopOf(ctx.conv);
  if (!isValidPincode(pin)) return sendText(ctx.waId, 'That doesn\'t look like a PIN code — please send the 6 digits, e.g. *600113*.');
  let quote;
  try {
    quote = await quoteDelivery(shop.cart, pin);
  } catch (err) {
    if (!(err instanceof DeliveryError)) throw err;
    return send(ctx.waId, B.buttons(`😔 Sorry — ${err.publicMessage || 'we can\'t deliver to this PIN code yet.'} (${pin})\n\nYou can try another PIN code, or our team can help.`, [
      { id: 'shop:addr:new', title: '📍 Another PIN' }, { id: 'shop:human', title: '💬 Talk to our team' },
    ]));
  }
  const rule = await getPincodeRule(pin);
  shop.checkout = { pincode: pin, fee: quote.fee, eta: quote.eta, city: rule?.city || null, state: (rule?.state && matchState(rule.state)) || stateFromPin(pin) };
  shop.stage = 'name';
  await saveShop(ctx, shop);
  const where = shop.checkout.city ? ` (${shop.checkout.city})` : '';
  const known = ctx.conv.name ? [{ id: 'shop:name:profile', title: `Use ${firstName(ctx.conv.name)}`.slice(0, 20) }] : [];
  const body = `✅ We deliver to *${pin}*${where} — delivery *${money(quote.fee)}*, ${quote.eta}.\n\nWhat *name* should we deliver to? Type the full name${known.length ? ', or tap below' : ''}.`;
  return known.length ? send(ctx.waId, B.buttons(body, known)) : sendText(ctx.waId, body);
}

async function onName(ctx, name) {
  const n = String(name || '').replace(/\s+/g, ' ').trim();
  if (n.length < 2 || n.length > 80 || !/[a-z]/i.test(n)) return sendText(ctx.waId, 'Please type the name for the delivery (2–80 letters).');
  const shop = shopOf(ctx.conv);
  shop.checkout = { ...shop.checkout, name: n };
  shop.stage = 'address';
  await saveShop(ctx, shop);
  return sendText(ctx.waId, '🏠 Your *house / flat number, street and area*?\n\n_e.g. 12, Lake View Road, MGR Nagar_');
}

async function onAddress(ctx, text) {
  const a = String(text || '').replace(/\s+/g, ' ').trim();
  if (a.length < 8 || a.length > 300) return sendText(ctx.waId, 'Please send the full address — house / flat number, street and area (at least 8 characters).');
  const shop = shopOf(ctx.conv);
  shop.checkout = { ...shop.checkout, address: a };
  return nextAddressStep(ctx, shop);
}

async function nextAddressStep(ctx, shop) {
  const c = shop.checkout || {};
  if (!c.city) {
    shop.stage = 'city';
    await saveShop(ctx, shop);
    return sendText(ctx.waId, '🏙️ Which *city or town*?');
  }
  if (!c.state) {
    shop.stage = 'state';
    await saveShop(ctx, shop);
    return sendText(ctx.waId, 'Which *state*? (e.g. Tamil Nadu)');
  }
  shop.stage = null;
  await saveShop(ctx, shop);
  return summary(ctx);
}

async function onCity(ctx, text) {
  const city = String(text || '').replace(/\s+/g, ' ').trim().replace(/\b\w/g, (ch) => ch.toUpperCase());
  if (city.length < 2 || city.length > 120) return sendText(ctx.waId, 'Please type the city or town name.');
  const shop = shopOf(ctx.conv);
  shop.checkout = { ...shop.checkout, city };
  return nextAddressStep(ctx, shop);
}

async function onState(ctx, text) {
  const state = matchState(text);
  if (!state) return sendText(ctx.waId, 'I didn\'t recognise that state — please type it in full, e.g. *Tamil Nadu* or *Karnataka*.');
  const shop = shopOf(ctx.conv);
  shop.checkout = { ...shop.checkout, state };
  return nextAddressStep(ctx, shop);
}

async function useSavedAddress(ctx) {
  const shop = shopOf(ctx.conv);
  const a = shop.savedAddress;
  if (!a?.pincode) return askPin(ctx, shop);
  try {
    const quote = await quoteDelivery(shop.cart, a.pincode);
    shop.checkout = { ...a, fee: quote.fee, eta: quote.eta };
  } catch (err) {
    if (!(err instanceof DeliveryError)) throw err;
    await sendText(ctx.waId, `😔 Sorry — ${err.publicMessage} (${a.pincode}). Let's use another address.`);
    return askPin(ctx, shop);
  }
  shop.stage = null;
  await saveShop(ctx, shop);
  return summary(ctx);
}

async function summary(ctx) {
  const shop = shopOf(ctx.conv);
  const c = shop.checkout;
  if (!c?.pincode || !c.name || !c.address || !c.city || !c.state) return askPin(ctx, shop);
  const { lines, subtotal } = viewCart(shop.cart, await catalogMap());
  const body = [
    '🧾 *Order summary*',
    '',
    linesText(lines),
    '',
    `Subtotal: ${money(subtotal)}`,
    `Delivery (${c.eta}): ${money(c.fee)}`,
    `*Total: ${money(subtotal + Number(c.fee || 0))}*`,
    '',
    `📍 *${c.name}*`,
    `${c.address}, ${c.city}, ${c.state} ${c.pincode}`,
    `📞 ${prettyNumber(ctx.waId)}`,
  ].join('\n');
  return send(ctx.waId, B.buttons(body, [
    { id: 'shop:place', title: '✅ Place order' }, { id: 'shop:addr:new', title: '✏️ Change address' }, { id: 'shop:edit', title: '🧺 Edit cart' },
  ]));
}

function payMessage({ orderId, url, total, lines, fee }) {
  const body = [
    `🎉 Order *${shortId(orderId)}* is reserved for you.`,
    '',
    lines ? linesText(lines) : null,
    fee ? `Delivery — ${money(fee)}` : null,
    `*Total: ${money(total)}*`,
    '',
    `Tap *Pay* to pay securely with UPI, card or netbanking. You'll get the confirmation right here. The items are held for ${PAY_MINUTES} minutes.`,
  ].filter((x) => x !== null).join('\n');
  return B.ctaUrl(body, `Pay ${money(total)}`, url, { footer: 'Secure payment by Razorpay' });
}

async function placeOrder(ctx) {
  const shop = shopOf(ctx.conv);
  const c = shop.checkout;
  if (!shop.cart.length) return showCart(ctx);
  if (!c?.pincode || !c.name || !c.address || !c.city || !c.state) return checkout(ctx);

  // Tapped twice, or came back to pay: re-send the same link instead of a second order.
  const po = shop.pendingOrder;
  if (po?.orderId && po.cartKey === cartKey(shop.cart) && store.ms(po.expiresAt) > Date.now() + 60 * 1000) {
    const o = (await db.collection('orders').doc(po.orderId).get()).data();
    if (o?.status === 'payment_pending') return send(ctx.waId, payMessage({ orderId: po.orderId, url: po.url, total: po.total }));
  }

  const orders = require('../controllers/orderController');
  const [first, ...rest] = c.name.split(' ');
  const customerInfo = orders.sanitizeCustomerInfo({
    firstName: first, lastName: rest.join(' '), phone: ctx.waId.slice(2), address: c.address, city: c.city, state: c.state, pincode: c.pincode,
  }, null);
  const { items } = await quoteDelivery(shop.cart, c.pincode).catch(() => ({ items: shop.cart.map((l) => ({ productId: l.productId, selectedWeight: l.weight, quantity: l.qty })) }));
  const r = await orders.placeOrder({
    items: items.map((it) => ({ productId: it.productId, selectedWeight: it.selectedWeight, quantity: it.quantity })),
    customerInfo,
    uid: `wa:${ctx.waId}`,
    deliveryMethod: 'standard',
    payment: 'link',
    reservationMinutes: PAY_MINUTES,
    source: 'whatsapp',
    idempotencyKey: `wa_${ctx.waId}_${cartKey(shop.cart).replace(/[^\w|,.-]/g, '').slice(0, 60)}_${Math.floor(Date.now() / 60000)}`,
    req: { id: `wa${ctx.waId.slice(-6)}` },
  });

  if (r.status !== 201) {
    const msg = r.body?.error || 'Something went wrong placing your order.';
    log.warn('whatsapp.shop_order_failed', { waId: `…${ctx.waId.slice(-4)}`, code: r.body?.code || null, status: r.status });
    if (r.body?.code === 'OUT_OF_STOCK' || r.body?.code === 'CART_CHANGED') return showCart(ctx, `⚠ ${msg}\n\n`);
    if (['DELIVERY_UNAVAILABLE', 'PINCODE_INVALID', 'PARCEL_TOO_LARGE'].includes(r.body?.code)) {
      return send(ctx.waId, B.buttons(`⚠ ${msg}`, [{ id: 'shop:addr:new', title: '✏️ Change address' }, { id: 'shop:human', title: '💬 Talk to our team' }]));
    }
    if (r.body?.code === 'DUPLICATE_CHECKOUT') return sendText(ctx.waId, '⏳ Your order is already being placed — the payment link will arrive in a moment.');
    return send(ctx.waId, B.buttons(`⚠ ${msg}`, [{ id: 'shop:place', title: '🔁 Try again' }, { id: 'shop:human', title: '💬 Talk to our team' }]));
  }

  const { orderId, amount, paymentLink } = r.body;
  const total = amount / 100;
  const order = (await db.collection('orders').doc(orderId).get()).data();
  shop.pendingOrder = { orderId, url: paymentLink.url, total, cartKey: cartKey(shop.cart), expiresAt: new Date(paymentLink.expiresAt) };
  shop.savedAddress = { name: c.name, address: c.address, city: c.city, state: c.state, pincode: c.pincode };
  shop.stage = null;
  await saveShop(ctx, shop);
  const lines = (order?.items || []).map((it) => ({ qty: it.quantity, label: itemLabel(it), total: it.price * it.quantity }));
  return send(ctx.waId, payMessage({ orderId, url: paymentLink.url, total, lines, fee: order?.deliveryFee }));
}

// ─── payment outcome (called by orderController) ─────────────────────────────

async function onOrderPaid(orderId) {
  const snap = await db.collection('orders').doc(orderId).get();
  if (!snap.exists) return;
  const order = snap.data();
  const waId = order.customerInfo?.waPhone || whatsapp.toWaNumber(order.customerInfo?.phone);
  if (!waId) return;
  const conv = await store.getConversation(waId);
  const ctx = { waId, conv };
  if (conv) {
    const shop = shopOf(conv);
    if (shop.pendingOrder?.orderId === orderId) {
      shop.cart = [];
      shop.pendingOrder = null;
      shop.checkout = null;
    }
    await saveShop(ctx, shop);
  }
  const inStock = order.status !== 'payment_successful_no_stock';
  const items = (order.items || []).map((it) => `${it.quantity} × ${itemLabel(it)}`).join('\n');
  const body = inStock
    ? `✅ *Payment received — thank you, ${firstName(order.customerInfo?.firstName || order.customerInfo?.name) || 'there'}!*\n\nOrder *${shortId(orderId)}* is confirmed:\n${items}\nTotal paid: *${money(order.totalAmount)}*\n\n🚚 Expected delivery: ${order.deliveryEstimate || '3–5 business days'}. We'll message you here when it ships — type *track* anytime.`
    : `✅ Payment received for order *${shortId(orderId)}* — but sorry, an item sold out while you were paying 🙏 Our team will contact you here shortly to arrange a replacement or a full refund.`;
  const r = await send(waId, B.buttons(body, [{ id: `order:${orderId}`, title: '📦 Track order' }, { id: 'shop:browse', title: '🛍️ Shop more' }]));
  if (!r.ok) {
    // Outside the 24-hour window: fall back to the approved order template.
    const tpl = String(process.env.WHATSAPP_TEMPLATE_CUSTOMER_ORDER || '').trim();
    if (tpl && inStock) await whatsapp._sendTemplate(waId, tpl, [firstName(order.customerInfo?.firstName) || 'there', shortId(orderId), money(order.totalAmount), order.deliveryEstimate || '3-5 business days'], { inbox: true });
  }
  if (!inStock && conv) {
    await store.patchConversation(waId, { mode: 'human', needsHuman: true, handoffReason: 'order_problem', handoffAt: new Date(), status: 'open' });
  }
}

async function onPaymentExpired(orderId) {
  const order = (await db.collection('orders').doc(orderId).get()).data();
  const waId = order?.customerInfo?.waPhone;
  if (!waId) return;
  const conv = await store.getConversation(waId);
  if (!conv) return;
  const ctx = { waId, conv };
  const shop = shopOf(conv);
  if (shop.pendingOrder?.orderId !== orderId) return;
  shop.pendingOrder = null;
  await saveShop(ctx, shop);
  await send(waId, B.buttons(`⏰ The payment link for order *${shortId(orderId)}* expired, so we've released the items. Your cart is still saved — check out again whenever you're ready.`, [
    { id: 'shop:checkout', title: '✅ Checkout' }, { id: 'shop:cart', title: '🧺 View cart' },
  ]));
}

// ─── entry points from the bot ───────────────────────────────────────────────

/** A "shop:*" button / list reply. Returns true when handled. */
async function onReply(ctx, id) {
  const [, action, a, b, c] = id.split(':');
  switch (action) {
    case 'pa': await quickAdd(ctx, a, Number(b) || 0, 1); return true;
    case 'pr': await quickAdd(ctx, a, Number(b) || 0, -1); return true;
    case 'setq': await askSetQty(ctx, a, Number(b) || 0); return true;
    case 'add': await chooseSize(ctx, a); return true;
    case 'var': await chooseQty(ctx, a, Number(b)); return true;
    case 'qty': await addToCart(ctx, a, Number(b), Math.max(1, Math.min(MAX_QTY, Number(c) || 1))); return true;
    case 'qtyx': {
      const shop = shopOf(ctx.conv);
      shop.stage = 'qty';
      shop.pending = { productId: a, vi: Number(b) };
      await saveShop(ctx, shop);
      await sendText(ctx.waId, 'How many would you like? Type a number.');
      return true;
    }
    case 'cart': await showCart(ctx); return true;
    case 'edit': await editCart(ctx); return true;
    case 'rm': await removeLine(ctx, Number(a)); return true;
    case 'clear': await clearCart(ctx); return true;
    case 'search': await startSearch(ctx); return true;
    case 'browse': await ctx.productsMenu(); return true;
    case 'checkout': await checkout(ctx); return true;
    case 'addr':
      if (a === 'same') await useSavedAddress(ctx);
      else await askPin(ctx);
      return true;
    case 'name':
      if (shopOf(ctx.conv).stage === 'name') await onName(ctx, ctx.conv.name || '');
      else await checkout(ctx);
      return true;
    case 'place': await placeOrder(ctx); return true;
    case 'human': await ctx.handoff('customer_request', { lastText: 'Asked for help while ordering' }); return true;
    default: return false;
  }
}

/** Typed text while a shop question is open. Returns true when it was the answer. */
async function onText(ctx, text, normalized, { menuWord = false } = {}) {
  const shop = shopOf(ctx.conv);
  if (!shop.stage) return false;
  if (menuWord && !(shop.stage === 'qty' && /^\d+$/.test(normalized))) { // "0" is a quantity here, not "menu"
    // "hi" / "menu" leaves the question; the bot shows the menu instead.
    shop.stage = null;
    shop.pending = null;
    await saveShop(ctx, shop);
    return false;
  }
  if (/^(cancel|stop order|exit|quit)$/.test(normalized)) {
    shop.stage = null;
    shop.pending = null;
    await saveShop(ctx, shop);
    await send(ctx.waId, B.buttons('No problem — stopped. Your cart is saved.', [{ id: 'shop:cart', title: '🧺 View cart' }, { id: 'shop:browse', title: '🛍️ Shop products' }]));
    return true;
  }
  switch (shop.stage) {
    case 'search': await search(ctx, text); return true;
    case 'qty': {
      if (!shop.pending) {
        shop.stage = null;
        await saveShop(ctx, shop);
        return false;
      }
      const setting = shop.pending.mode === 'set';
      const digits = String(text).trim().match(/^\D{0,12}?(\d{1,4})\D{0,20}$/);
      const n = digits ? Number(digits[1]) : NaN;
      if (!Number.isInteger(n) || n < (setting ? 0 : 1)) {
        await sendText(ctx.waId, `Please type just a number, e.g. *3*${setting ? ' (or *0* to remove it)' : ''}.`);
        return true;
      }
      if (setting) await setQty(ctx, shop.pending.productId, shop.pending.vi, n);
      else await addToCart(ctx, shop.pending.productId, shop.pending.vi, Math.min(n, MAX_QTY));
      return true;
    }
    case 'pin': await onPin(ctx, text); return true;
    case 'name': await onName(ctx, text); return true;
    case 'address': await onAddress(ctx, text); return true;
    case 'city': await onCity(ctx, text); return true;
    case 'state': await onState(ctx, text); return true;
    default: return false;
  }
}

module.exports = {
  onReply,
  onText,
  productCard,
  showcase,
  showCart,
  startSearch,
  search,
  checkout,
  onOrderPaid,
  onPaymentExpired,
  _internals: { stateFromPin, matchState, shopOf, viewCart, PAY_MINUTES },
};
