/**
 * waBot.js — the two-way WhatsApp assistant.
 *
 * Every customer message is stored (services/waStore.js), then answered by:
 *
 *   1. the flow        welcome + main menu, the team's own steps and keywords —
 *                      all set on Admin → WhatsApp → Flow (services/waFlow.js) —
 *                      and the built-in blocks they point to: product categories →
 *                      swipeable product cards with ➕ / ➖, order list, catalogue PDF
 *   2. intents         greetings, "track", order numbers, "catalogue", PIN codes,
 *                      "talk to a person"
 *   3. keyword bot     admin FAQs, then services/faqBot.js (the website assistant, live data)
 *   4. the team        anything else is handed over: the chat is flagged in the
 *                      inbox and the bot stays quiet until a person resolves it
 *                      (or humanTimeoutHours pass with no team activity).
 *
 * Messages from one customer are handled strictly in order.
 */
'use strict';

const log = require('../lib/logger');
const api = require('./waCloudApi');
const store = require('./waStore');
const settingsSvc = require('./waSettings');
const flowSvc = require('./waFlow');
const shop = require('./waShop');
const waOrders = require('./waOrders');
const waCatalog = require('./waCatalog');
const waMedia = require('./waMedia');
const faqBot = require('./faqBot');
const whatsapp = require('./whatsappService');
const notifications = require('../controllers/notificationController');

const B = api.build;
const SITE = () => (process.env.DOMAIN || 'https://alimenture.in').replace(/\/+$/, '');
const MENU_HINT = '_Reply *menu* anytime for options._';

// ─── text intents ────────────────────────────────────────────────────────────

const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

const GREETING = /^(hi+|hello+|hey+|hai+|helo+|hlo+|hii+ there|vanakkam|vanakam|namaste|namaskaram|good (morning|afternoon|evening)|start)( (there|team|alimenture|sir|madam|mam|maam|anna|akka))?$/;
const MENU_WORDS = /^(menu|main menu|options|help|home|back|0)$/;
// Explicit requests only — "a diabetic person" or "raising agent" must not hand over.
const HUMAN = new RegExp([
  '^(human|agent|executive|representative|person|customer care|customer support|support|live chat)$',
  '\\b(talk|speak|chat|connect)( me)? (to|with)( a| an| your| the)? (human|agent|person|someone|somebody|team|executive|staff|representative|real person)\\b',
  '\\b(customer care|customer support|support team|real person|call me|call back|callback)\\b',
].join('|'));
const CATALOGUE = /\b(catalogue|catalog|catlog|brochure|price ?list|pdf)\b/;
const TRACK = /\b(track|tracking|where is my order|order status|status of my order|awb|not received|not yet received|not delivered|when will i (get|receive)|delivery status|my order|my parcel)\b/;
const POLICY_WORDS = /\b(cancel|cancellation|return|refund|replace|replacement|damaged|broken|expired|wrong item)\b/;
const BROWSE = /^(products?|shop|items|show products|show me products|all products|what do you (sell|have)|price|prices)$/;
// Problems a person should handle. Money issues and complaints go straight to the
// team; damaged / wrong items get the returns policy and are flagged too.
const MONEY_ISSUE = /\b(deducted|debited|charged (twice|two times|double)|double (charge|charged|payment)|payment (failed|issue|problem)|money (cut|taken|gone)|amount (cut|deducted)|refund (not|status|pending|still))\b/;
const COMPLAINT = /\b(complain|complaint|not happy|unhappy|disappointed|bad experience|worst|fraud|cheat|cheated)\b/;
const ORDER_PROBLEM = /\b(damaged|broken|leak|leaking|wrong item|wrong product|missing item|item missing|expired|spoiled|spoilt|fungus|insect|stale)\b/;
const PIN = /\b[1-9]\d{5}\b/;

// ─── per-customer guards (in-memory; the API runs as one instance) ───────────

const FLOOD = { windowMs: 2 * 60 * 1000, max: 20 };
const recent = new Map(); // waId → timestamps of inbound messages

function isFlooding(waId) {
  const now = Date.now();
  const ts = (recent.get(waId) || []).filter((t) => now - t < FLOOD.windowMs);
  ts.push(now);
  recent.set(waId, ts);
  if (recent.size > 5000) recent.delete(recent.keys().next().value);
  return ts.length > FLOOD.max;
}

const queues = new Map();
/** Run fn after every earlier job for the same customer. */
function enqueue(waId, fn) {
  const prev = queues.get(waId) || Promise.resolve();
  const next = prev.then(fn, fn).finally(() => { if (queues.get(waId) === next) queues.delete(waId); });
  queues.set(waId, next);
  return next;
}

// ─── sending (every message is also stored for the inbox) ────────────────────

function describe(msg) {
  switch (msg.type) {
    case 'text': return msg.text.body;
    case 'image': return msg.image.caption || '📷 Photo';
    case 'document': return `📄 ${msg.document.filename}${msg.document.caption ? ` — ${msg.document.caption}` : ''}`;
    case 'template': return `[template ${msg.template.name}]`;
    case 'interactive': {
      const i = msg.interactive;
      if (i.type === 'carousel') {
        const cards = i.action.cards.map((c) => `🖼 ${String(c.body?.text || '').replace(/\*/g, '').replace(/\n/g, ' · ')}`);
        return `${i.body?.text || ''}\n${cards.join('\n')}`;
      }
      const opts = i.type === 'list' ? i.action.sections.flatMap((s) => s.rows.map((r) => r.title))
        : i.type === 'button' ? i.action.buttons.map((b) => b.reply.title)
          : i.type === 'cta_url' ? [`${i.action.parameters.display_text} → ${i.action.parameters.url}`] : [];
      return `${i.body?.text || ''}${opts.length ? `\n[${opts.join(' | ')}]` : ''}`;
    }
    default: return msg.type;
  }
}

async function send(waId, msg, { from = 'bot' } = {}) {
  const r = await api.sendMessage(waId, msg);
  await store.recordOutbound(waId, {
    from,
    type: msg.type === 'interactive' ? `interactive_${msg.interactive.type}` : msg.type,
    text: describe(msg),
    wamid: r.wamid || null,
    error: r.ok ? null : r.error,
  });
  return r;
}

const sendText = (waId, body, opts) => send(waId, B.text(body), opts);

// ─── flows ───────────────────────────────────────────────────────────────────

const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'there';

/** The main menu, as set on Admin → WhatsApp → Flow. Row ids: "menu:<option id>". */
function mainMenu(body, flow, settings) {
  const rows = flow.menu
    .filter((m) => settings.catalogueEnabled || m.goto !== 'builtin:catalogue')
    .map((m) => ({ id: `menu:${m.id}`, title: m.title, ...(m.description ? { description: m.description } : {}) }));
  return B.list(body, flow.menuButton || 'Menu', [{ title: flow.menuTitle || 'How can we help?', rows }], flow.menuFooter ? { footer: flow.menuFooter } : {});
}

const withName = (text, conv) => String(text || '').replace(/\{name\}/g, firstName(conv.name));

function welcome(waId, conv, settings, flow) {
  return send(waId, mainMenu(withName(flow.welcome, conv), flow, settings));
}

async function productsMenu(waId) {
  const list = await waCatalog.products();
  if (!list.length) return sendText(waId, `Our shop is being restocked right now — please check ${SITE()}/shop soon.`);
  const cats = new Map();
  for (const p of list) cats.set(p.category, [...(cats.get(p.category) || []), p]);
  const rows = [];
  if (cats.size > 1) rows.push({ id: 'cat:0:__all', title: '🛍️ All products', description: `All ${list.length} products as swipeable cards` });
  if (list.some((p) => p.featured)) rows.push({ id: 'cat:0:__featured', title: '⭐ Featured favourites', description: 'Our most-loved bakes and staples' });
  for (const [cat, items] of cats) {
    const from = Math.min(...items.filter((p) => p.inStock).map((p) => p.minPrice).concat([Infinity]));
    rows.push({ id: `cat:0:${cat}`, title: cat, description: `${items.length} product${items.length === 1 ? '' : 's'}${Number.isFinite(from) ? ` · from ${waCatalog.money(from)}` : ''}` });
  }
  return send(waId, B.list('Here\'s what we bake and pack in Chennai 🍪 Pick a category:', 'Browse', [{ title: 'Categories', rows }], { footer: 'Prices include current offers' }));
}

/** A category (or all / featured) as swipeable product cards with ➕ / ➖ (services/waShop.js). */
async function categoryList(ctx, page, cat) {
  const list = await waCatalog.products();
  const items = cat === '__all' ? list : cat === '__featured' ? list.filter((p) => p.featured) : list.filter((p) => p.category === cat);
  if (!items.length) return productsMenu(ctx.waId);
  const label = cat === '__all' ? 'All products' : cat === '__featured' ? 'Featured favourites' : cat;
  return shop.showcase(ctx, { title: `*${label}*`, items, page, pageId: (n) => `cat:${n}:${cat}` });
}

/** Product photo + prices with "Add to cart" (ordering lives in services/waShop.js). */
async function productCard(waId, productId, conv) {
  return shop.productCard({ waId, conv: conv || await store.getConversation(waId) }, productId);
}

/** What the shop needs from the bot for one customer message. */
const shopCtx = (waId, conv, settings) => ({
  waId,
  conv,
  productsMenu: () => productsMenu(waId),
  handoff: (reason, opts) => handoff(waId, conv, settings, reason, opts),
});

const prettyNumber = (waId) => (/^91\d{10}$/.test(waId) ? `+91 ${waId.slice(2, 7)} ${waId.slice(7)}` : `+${waId}`);

async function trackOrder(waId, { ref, orderId } = {}) {
  const orders = await waOrders.ordersForWaId(waId, 10);
  if (orderId) {
    const o = orders.find((x) => x.id === orderId);
    return o ? sendText(waId, waOrders.orderDetail(o), { }) : sendText(waId, "I couldn't open that order. Type *track* to see your recent orders.");
  }
  if (ref) {
    const o = orders.find((x) => x.id.slice(-8).toUpperCase() === ref);
    if (o) return sendText(waId, waOrders.orderDetail(o));
    return sendText(waId, [
      `I couldn't find order *#${ref}* for this WhatsApp number (${prettyNumber(waId)}).`,
      '',
      'For your privacy I can only show orders placed with the number you\'re messaging from.',
      `You can see every order at ${SITE()}/orders after signing in — or type *agent* and our team will help.`,
    ].join('\n'));
  }
  if (!orders.length) {
    return sendText(waId, [
      `I couldn't find any orders placed with this WhatsApp number (${prettyNumber(waId)}).`,
      '',
      `If you used a different phone number at checkout, you can track it at ${SITE()}/orders after signing in — or type *agent* to talk to our team.`,
    ].join('\n'));
  }
  if (orders.length === 1) return sendText(waId, waOrders.orderDetail(orders[0]));
  return send(waId, B.list(
    `You have ${orders.length} recent orders with us. Tap one to see its status and tracking:`,
    'View orders',
    [{ title: 'Your orders', rows: orders.map(waOrders.orderRow) }],
    { footer: 'Newest first' },
  ));
}

async function sendCatalogue(waId, conv, settings) {
  if (!settings.catalogueEnabled) return sendText(waId, `You can browse our full range at ${SITE()}/shop 🛍️`);
  const { whatsappCatalogue, saveWhatsAppLead } = require('../controllers/catalogueController');
  const file = await whatsappCatalogue().catch(() => null);
  if (!file) return sendText(waId, `You can download our product catalogue from ${SITE()}/#catalogue or browse everything at ${SITE()}/shop 🛍️`);
  saveWhatsAppLead({ name: conv.name, mobile: waId }).catch(() => {});
  const r = await send(waId, B.document(file.url, file.filename, 'Our full product catalogue 📄 Reply *menu* to shop or ask me anything.'));
  if (!r.ok) return sendText(waId, `Here's our catalogue: ${SITE()}/#catalogue\nOr browse everything at ${SITE()}/shop 🛍️`);
  return r;
}

/** Keyword-bot answer → WhatsApp messages. */
async function sendKeywordAnswer(waId, kb) {
  const products = kb.products || [];
  if (products.length === 1 && /^Price:/m.test(kb.reply)) return productCard(waId, products[0].id);
  const links = (kb.links || []).map((l) => `${l.label}: ${l.url}`);
  const body = [kb.reply, links.length ? `\n${links.join('\n')}` : '', `\n${MENU_HINT}`].join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (products.length) {
    return send(waId, B.list(body, 'View products', [{
      title: 'Products',
      rows: products.slice(0, 10).map((p) => ({ id: `prod:${p.id}`, title: p.name, description: `${p.from ? 'from ' : ''}${waCatalog.money(p.price)}${p.sizes?.length ? ` · ${p.sizes.join(' / ')}` : ''}${p.inStock ? '' : ' · sold out'}` })),
    }]));
  }
  return sendText(waId, body);
}

const REASON_TEXT = {
  customer_request: 'asked to talk to a person',
  bot_unsure: "asked something the bot couldn't answer",
  media: 'sent a photo or file',
  bulk: 'has a bulk / corporate enquiry',
  bot_off: 'sent a message (bot is switched off)',
  flow: 'chose an option that goes to the team',
  payment_issue: 'has a payment problem',
  complaint: 'has a complaint',
  order_problem: 'reported a problem with an order',
};

async function notifyTeam(waId, conv, reason, lastText) {
  const who = `${conv.name || 'A customer'} (${prettyNumber(waId)})`;
  const msg = `${who} ${REASON_TEXT[reason] || 'needs help'}${lastText ? `: "${String(lastText).slice(0, 120)}"` : ''}`;
  await Promise.allSettled([
    // Emails the team inboxes (ORDER_ALERT_EMAILS) — one email covers admin and staff.
    notifications.createNotification('admin', 'WhatsApp: customer needs a person', msg),
    whatsapp.notifyHandoff({ name: conv.name, waId, text: lastText }),
  ]);
}

/** Pass the chat to the team; the bot stays quiet until they resolve it. */
async function handoff(waId, conv, settings, reason, { message, lastText, silent = false } = {}) {
  const open = settingsSvc.isOpenNow(settings);
  await store.patchConversation(waId, {
    mode: 'human', needsHuman: true, handoffReason: reason, handoffAt: new Date(), assignedTo: null, status: 'open',
  });
  store.bump({ handoffs: 1 });
  if (!silent) {
    const away = settings.awayMessage.replace(/\{hours\}/g, settingsSvc.hoursLabel(settings));
    const text = message ? (open ? message : `${message}\n\n${away}`) : (open ? settings.handoffMessage : away);
    await sendText(waId, text);
  }
  await notifyTeam(waId, conv, reason, lastText);
}

/** Admin FAQ whose question shares most words with the message. */
function matchFaq(faqs, text) {
  const stop = new Set(['the', 'and', 'you', 'your', 'are', 'for', 'can', 'what', 'how', 'does', 'have', 'with', 'this', 'that', 'there', 'any', 'please', 'tell', 'about']);
  const toks = (s) => norm(s).split(' ').filter((t) => t.length > 2 && !stop.has(t));
  const q = new Set(toks(text));
  if (!q.size) return null;
  let best = null;
  for (const f of faqs || []) {
    const ft = toks(f.question);
    const hits = ft.filter((t) => q.has(t)).length;
    const score = ft.length ? hits / ft.length : 0;
    if ((hits >= 2 || ft.length === 1) && score >= 0.6 && (!best || score > best.score)) best = { f, score };
  }
  return best ? best.f : null;
}

/** @returns {Promise<boolean>} true when the bot answered, false when it handed over. */
async function answerQuestion(waId, conv, text, settings) {
  const t = norm(text);
  if (MONEY_ISSUE.test(t)) {
    await handoff(waId, conv, settings, 'payment_issue', {
      lastText: text,
      message: "Sorry for the trouble with your payment 🙏 I've passed this to our team — they'll check it and reply right here. If you have the order number or payment reference, please send it.",
    });
    return false;
  }
  if (COMPLAINT.test(t)) {
    await handoff(waId, conv, settings, 'complaint', {
      lastText: text,
      message: "I'm really sorry to hear that 🙏 I've asked our team to look into it personally — they'll reply right here.",
    });
    return false;
  }
  const faq = matchFaq(settings.faqs, text);
  if (faq) {
    await sendText(waId, `${faq.answer}\n\n${MENU_HINT}`);
    return true;
  }

  // The keyword bot only reads Latin letters — Tamil/Hindi script goes to the team.
  const kb = norm(text) ? await faqBot.answer(text, null) : { unsure: true };
  // faqBot's "talk to a specialist" match is loose (any "person" / "phone"); explicit
  // requests were already caught by HUMAN, so treat it as unanswered.
  if (!kb.unsure && !kb.human) {
    await sendKeywordAnswer(waId, kb);
    // Answered, and flagged for the team: damaged / wrong items (returns need a
    // person) and bulk / corporate enquiries.
    if (ORDER_PROBLEM.test(t)) await handoff(waId, conv, settings, 'order_problem', { lastText: text, silent: true });
    else if (kb.handoff) await handoff(waId, conv, settings, 'bulk', { lastText: text, silent: true });
    return true;
  }
  await handoff(waId, conv, settings, 'bot_unsure', { lastText: text });
  return false;
}

async function deliveryInfo(waId) {
  const kb = await faqBot.answer('delivery charges and time', null);
  return sendText(waId, kb.reply);
}

/** One of the admin's own steps (Admin → WhatsApp → Flow). */
async function runStep(waId, conv, settings, step) {
  const text = withName(step.text, conv);
  if (step.then === 'options' && step.options?.length) {
    const opts = step.options.map((o) => ({ id: `opt:${step.id}:${o.id}`, title: o.title, description: o.description }));
    if (opts.length <= 3) return send(waId, B.buttons(text, opts));
    return send(waId, B.list(text, 'Options', [{ title: step.name, rows: opts }], { footer: 'Reply menu to go back' }));
  }
  if (step.then === 'link' && step.link?.url) {
    return send(waId, B.ctaUrl(text, step.link.label || 'Open', step.link.url, { footer: 'Reply menu for more options' }));
  }
  if (step.then === 'handoff') return handoff(waId, conv, settings, 'flow', { message: text, lastText: `Chose “${step.name}”` });
  return sendText(waId, `${text}\n\n${MENU_HINT}`);
}

/** Follow a flow target: 'menu', 'builtin:<key>' or 'step:<id>'. */
async function goTo(waId, conv, settings, flow, target, label) {
  const t = String(target || 'menu');
  const key = t.slice(t.indexOf(':') + 1);
  if (t.startsWith('builtin:')) {
    switch (key) {
      case 'products': return productsMenu(waId);
      case 'search': return shop.startSearch(shopCtx(waId, conv, settings));
      case 'cart': return shop.showCart(shopCtx(waId, conv, settings));
      case 'track': return trackOrder(waId);
      case 'catalogue': return sendCatalogue(waId, conv, settings);
      case 'delivery': return deliveryInfo(waId);
      case 'human': return handoff(waId, conv, settings, 'customer_request', { lastText: `Tapped "${label || 'Talk to our team'}"` });
      default: break;
    }
  }
  if (t.startsWith('step:')) {
    const step = flow.steps.find((s) => s.id === key);
    if (step) return runStep(waId, conv, settings, step);
  }
  return welcome(waId, conv, settings, flow); // 'menu', or a target removed since the message was sent
}

// Menus sent before the Flow page existed used these ids.
const LEGACY_MENU = { main: 'menu', products: 'builtin:products', search: 'builtin:search', cart: 'builtin:cart', track: 'builtin:track', catalogue: 'builtin:catalogue', delivery: 'builtin:delivery', human: 'builtin:human' };

async function onReplyId(waId, conv, settings, flow, id) {
  let m = id.match(/^menu:(.+)$/);
  if (m) {
    const item = flow.menu.find((x) => x.id === m[1]);
    return goTo(waId, conv, settings, flow, item ? item.goto : LEGACY_MENU[m[1]] || 'menu', item?.title);
  }
  m = id.match(/^opt:([^:]+):(.+)$/);
  if (m) {
    const opt = flow.steps.find((s) => s.id === m[1])?.options?.find((o) => o.id === m[2]);
    return goTo(waId, conv, settings, flow, opt ? opt.goto : 'menu', opt?.title);
  }
  m = id.match(/^cat:(\d+):(.+)$/);
  if (m) return categoryList(shopCtx(waId, conv, settings), Number(m[1]), m[2]);
  m = id.match(/^prod:(.+)$/);
  if (m) return productCard(waId, m[1], conv);
  m = id.match(/^order:(.+)$/);
  if (m) return trackOrder(waId, { orderId: m[1] });
  return null; // unknown (e.g. a template quick-reply) — treat as text
}

const CART_WORDS = /^(cart|my cart|view cart|show cart|basket|my basket)$/;
const CHECKOUT_WORDS = /^(checkout|check out|place order|place my order|pay|pay now|buy now)$/;
const ORDER_WORDS = /^(order|order now|i want to order|want to order|buy|i want to buy|want to buy|shopping)$/;
const SEARCH = /^(?:search|find|search for|looking for|do you have)\s+(.{2,60})$/;

async function route(waId, conv, m, settings, flow, isNew) {
  const ctx = shopCtx(waId, conv, settings);
  if (m.replyId) {
    if (m.replyId.startsWith('shop:') && await shop.onReply(ctx, m.replyId)) return;
    const handled = await onReplyId(waId, conv, settings, flow, m.replyId);
    if (handled !== null) return;
  }
  if (m.type === 'reaction') return;
  if (['image', 'document', 'video'].includes(m.type)) {
    return handoff(waId, conv, settings, 'media', {
      message: `Thanks — we've received your ${m.type === 'image' ? 'photo' : m.type === 'video' ? 'video' : 'file'}. Someone from our team will check it and reply here.`,
      lastText: m.text || `[${m.type}]`,
    });
  }
  if (m.type === 'audio') return sendText(waId, "Sorry, I can't listen to voice messages yet 🙏 Please type your question, or reply *menu* to see what I can help with.");
  const text = String(m.text || '').trim();
  if (!text || ['sticker', 'location', 'contacts', 'unsupported'].includes(m.type)) {
    return m.type === 'location'
      ? sendText(waId, 'Thanks! To check delivery to you, please send your 6-digit PIN code.')
      : welcome(waId, conv, settings, flow);
  }

  const t = norm(text);
  const menuWord = GREETING.test(t) || MENU_WORDS.test(t);
  // The answer to an open ordering question (search words, quantity, PIN, name, address…).
  if (await shop.onText(ctx, text, t, { menuWord })) return;
  if (menuWord) return welcome(waId, conv, settings, flow);
  if (HUMAN.test(t)) return handoff(waId, conv, settings, 'customer_request', { lastText: text });
  // The team's own keywords (Flow page) come before the built-in ones.
  const rule = flowSvc.matchKeyword(flow.keywords, t);
  if (rule) return goTo(waId, conv, settings, flow, rule.goto, text);
  if (CART_WORDS.test(t)) return shop.showCart(ctx);
  if (CHECKOUT_WORDS.test(t)) return shop.checkout(ctx);
  const sq = t.match(SEARCH);
  if (sq) return shop.search(ctx, sq[1]);
  if (/^(search|find)$/.test(t)) return shop.startSearch(ctx);
  if (ORDER_WORDS.test(t)) return productsMenu(waId);
  if (CATALOGUE.test(t)) return sendCatalogue(waId, conv, settings);
  const ref = waOrders.parseOrderRef(text);
  if (ref) return trackOrder(waId, { ref });
  if (TRACK.test(t) && !POLICY_WORDS.test(t)) return trackOrder(waId);
  if (BROWSE.test(t)) return productsMenu(waId);
  if (PIN.test(text) && t.split(' ').length <= 12) {
    const kb = await faqBot.answer(text, null);
    return sendKeywordAnswer(waId, kb);
  }
  const answered = await answerQuestion(waId, conv, text, settings);
  if (answered && isNew) await send(waId, mainMenu(flow.moreText, flow, settings));
}

const msSince = (t) => Date.now() - store.ms(t);

async function process_({ waId, profileName, message }) {
  const [rec, [settings, flow]] = await Promise.all([
    store.recordInbound(waId, profileName, message),
    Promise.all([settingsSvc.getSettings(), flowSvc.getFlow()]),
  ]);
  if (rec.duplicate) return;
  const flooding = isFlooding(waId);
  // Blue ticks, plus "typing…" while the bot works on a reply (not when a person has the chat).
  const botWillReply = !flooding && settings.botEnabled && rec.conversation.mode !== 'human';
  api.markRead(message.id, { typing: botWillReply }).catch(() => {});
  waMedia.warm(); // product photos uploaded in the background (at most every 6 h)
  if (flooding) {
    log.warn('whatsapp.flood', { waId: `…${waId.slice(-4)}` });
    return;
  }
  let conv = rec.conversation;
  const m = rec.message;
  const t = norm(m.text);

  // Marketing opt-out / opt-in. Order updates and replies still go through.
  if (m.type === 'text' && /^(stop|unsubscribe)$/.test(t)) {
    await store.patchConversation(waId, { optedOut: true });
    return sendText(waId, "Done — you won't receive promotional messages from us. Order updates and replies to your questions will still come here. Reply *START* anytime to subscribe again.");
  }
  if (m.type === 'text' && t === 'start' && conv.optedOut) {
    conv = await store.patchConversation(waId, { optedOut: false });
  }

  if (!settings.botEnabled) {
    if (!conv.needsHuman) await handoff(waId, conv, settings, 'bot_off', { lastText: m.text, silent: true });
    return;
  }

  if (conv.mode === 'human') {
    const lastTeam = Math.max(store.ms(conv.handoffAt), store.ms(conv.lastStaffAt));
    const expired = !lastTeam || msSince(lastTeam) > settings.humanTimeoutHours * 60 * 60 * 1000;
    const wantsBot = MENU_WORDS.test(t) || /^(menu|opt|shop):/.test(String(m.replyId || ''));
    if (!expired && !wantsBot) {
      // A person is handling this chat — just make sure it shows as waiting.
      if (!conv.needsHuman) await store.patchConversation(waId, { needsHuman: true });
      return;
    }
    conv = await store.patchConversation(waId, { mode: 'bot', needsHuman: false, assignedTo: null });
  }

  await route(waId, conv, m, settings, flow, rec.isNew);
}

/** Webhook entry point for one customer message. Never throws. */
function handleInbound(input) {
  return enqueue(input.waId, () => process_(input).catch((err) => {
    log.error('whatsapp.bot_failed', { waId: `…${String(input.waId).slice(-4)}`, err });
  }));
}

module.exports = { handleInbound, mainMenu, matchFaq, send, _internals: { norm, GREETING, HUMAN, TRACK, CATALOGUE, recent } };
