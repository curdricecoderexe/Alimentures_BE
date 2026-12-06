/**
 * waOrders.js — find and describe a WhatsApp customer's orders.
 *
 * Privacy rule: the bot only ever shows orders whose phone number matches the
 * WhatsApp number writing to us (WhatsApp has already verified the sender owns
 * it). An order number alone never unlocks an order.
 *
 * New orders carry customerInfo.waPhone ("91XXXXXXXXXX", set at checkout).
 * Older orders only have the free-text customerInfo.phone, so we also match
 * the common ways a 10-digit mobile gets typed.
 */
'use strict';

const db = require('../config/firebase');
const { toWaNumber } = require('./whatsappService');

const SITE = () => (process.env.DOMAIN || 'https://alimenture.in').replace(/\/+$/, '');
const HIDDEN_STATES = new Set(['payment_pending', 'cancelled']); // never-paid checkouts

const STATUS_LABEL = {
  pending: 'Confirmed — being prepared',
  payment_successful_no_stock: 'Paid — awaiting stock (our team will contact you)',
  processing: 'Being prepared',
  packed: 'Packed — handing to courier',
  shipped: 'Shipped',
  out_for_delivery: 'Out for delivery',
  delivered: 'Delivered',
  refunded: 'Refunded',
};
const STATUS_EMOJI = { delivered: '✅', out_for_delivery: '🛵', shipped: '🚚', packed: '📦', refunded: '↩️' };

const shortId = (id) => `#${String(id || '').slice(-8).toUpperCase()}`;
const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;
const tsMs = (t) => (t?.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : t?._seconds ? t._seconds * 1000 : 0);
const fmtDate = (t) => {
  const v = tsMs(t);
  return v ? new Date(v).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '';
};

/** The spellings a 10-digit mobile commonly has in a free-text phone field. */
function phoneVariants(ten) {
  const a = ten.slice(0, 5);
  const b = ten.slice(5);
  return [...new Set([
    ten, `0${ten}`, `91${ten}`, `+91${ten}`, `+91 ${ten}`, `+91-${ten}`, `91 ${ten}`, `91-${ten}`,
    `${a} ${b}`, `+91 ${a} ${b}`, `+91${a} ${b}`, `0${a} ${b}`, `${a}-${b}`, `+91 ${a}-${b}`,
  ])];
}

/** Paid orders placed with this WhatsApp number, newest first. */
async function ordersForWaId(waId, limit = 5) {
  const wa = toWaNumber(waId);
  if (!wa) return [];
  const ten = wa.slice(2);
  const [byWa, byPhone] = await Promise.all([
    db.collection('orders').where('customerInfo.waPhone', '==', wa).limit(25).get(),
    db.collection('orders').where('customerInfo.phone', 'in', phoneVariants(ten)).limit(25).get(),
  ]);
  const seen = new Map();
  for (const d of [...byWa.docs, ...byPhone.docs]) if (!seen.has(d.id)) seen.set(d.id, { id: d.id, ...d.data() });
  return [...seen.values()]
    .filter((o) => !HIDDEN_STATES.has(String(o.status || '').toLowerCase()))
    .sort((x, y) => tsMs(y.createdAt) - tsMs(x.createdAt))
    .slice(0, limit);
}

/** Does this order belong to this WhatsApp number? */
function belongsTo(order, waId) {
  const wa = toWaNumber(waId);
  return !!wa && (order?.customerInfo?.waPhone === wa || toWaNumber(order?.customerInfo?.phone) === wa);
}

const statusText = (o) => STATUS_LABEL[String(o.status || '').toLowerCase()] || String(o.status || 'Processing').replace(/_/g, ' ');

/** One-line summary for a list row: "Shipped · ₹450 · 12 Nov 2026". */
function orderRow(o) {
  return {
    id: `order:${o.id}`,
    title: shortId(o.id),
    description: [statusText(o).split(' — ')[0], money(o.totalAmount), fmtDate(o.createdAt)].filter(Boolean).join(' · '),
  };
}

function itemsLine(items = []) {
  const parts = items.map((it) => `${it.name || it.title || 'Item'}${it.selectedWeight ? ` ${it.selectedWeight}` : ''} × ${Number(it.quantity) || 1}`);
  const s = parts.join(', ');
  return s.length > 300 ? `${s.slice(0, 297)}…` : s;
}

/** Full WhatsApp-formatted status for one order. */
function orderDetail(o) {
  const status = String(o.status || '').toLowerCase();
  const sh = o.shipment || {};
  const lines = [
    `${STATUS_EMOJI[status] || '🧾'} *Order ${shortId(o.id)}*`,
    `Status: *${statusText(o)}*`,
    o.createdAt ? `Placed: ${fmtDate(o.createdAt)}` : null,
    o.items?.length ? `Items: ${itemsLine(o.items)}` : null,
    `Total: ${money(o.totalAmount)}`,
  ];
  if (sh.awb) {
    lines.push('', `Courier: ${sh.courierName || 'Courier partner'}`, `AWB: ${sh.awb}`);
    if (sh.etd && !['delivered', 'refunded'].includes(status)) lines.push(`Expected delivery: ${sh.etd}`);
    const last = Array.isArray(sh.activities) && sh.activities.length ? sh.activities[0] : null;
    if (last && (last.activity || last.status)) lines.push(`Latest update: ${[last.activity || last.status, last.location].filter(Boolean).join(' — ')}`);
    lines.push(`Track: ${sh.trackUrl || `https://shiprocket.co/tracking/${sh.awb}`}`);
  } else if (['pending', 'processing', 'packed', 'payment_successful_no_stock'].includes(status)) {
    lines.push('', "We'll send the courier tracking number here as soon as it's dispatched (usually within 1–2 working days).");
  }
  lines.push('', `All orders: ${SITE()}/orders`);
  return lines.filter((l) => l !== null).join('\n');
}

/** "#AB12CD34" / "ab12cd34" / "order 12cd34ab" → "AB12CD34", or null. */
function parseOrderRef(text) {
  const m = String(text || '').toUpperCase().match(/#\s?([A-Z0-9]{8})\b|\bORDER\s*(?:NO\.?|NUMBER|ID)?\s*[:#-]?\s*([A-Z0-9]{8})\b/);
  const ref = m ? (m[1] || m[2]) : null;
  return ref && /\d/.test(ref) ? ref : null; // order ids always contain a digit; avoids words like "DELIVERY"
}

module.exports = { ordersForWaId, belongsTo, orderRow, orderDetail, parseOrderRef, phoneVariants, shortId, statusText };
