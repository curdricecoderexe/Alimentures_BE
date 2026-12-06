/**
 * waInbox.js — what the team does from Admin → WhatsApp → Inbox: reply, send
 * an approved template, take a chat over from the bot, and resolve it.
 *
 * WhatsApp rule: free-form replies are only allowed within 24 hours of the
 * customer's last message. After that, only an approved template can be sent.
 */
'use strict';

const api = require('./waCloudApi');
const store = require('./waStore');
const waOrders = require('./waOrders');

const WINDOW_MS = 24 * 60 * 60 * 1000;
const SAFETY_MS = 60 * 1000; // don't race the window's last minute

const staffOf = (user) => ({ uid: user.uid, name: user.name || user.email || 'Team' });

function windowInfo(conv) {
  const last = store.ms(conv?.lastInboundAt);
  const closesAt = last ? last + WINDOW_MS : 0;
  return { open: !!last && Date.now() < closesAt - SAFETY_MS, closesAt: closesAt ? new Date(closesAt).toISOString() : null };
}

class InboxError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

async function requireConversation(waId) {
  const conv = await store.getConversation(waId);
  if (!conv) throw new InboxError(404, 'Conversation not found', 'not_found');
  return conv;
}

/** Conversation + messages + this number's orders, for the thread view. */
async function detail(waId) {
  const conv = await requireConversation(waId);
  const [messages, orders] = await Promise.all([
    store.listMessages(waId, 200),
    waOrders.ordersForWaId(waId, 10).catch(() => []),
  ]);
  return {
    conversation: store.serializeConversation(conv),
    window: windowInfo(conv),
    messages: messages.map((m) => store.serializeMessage(m, m.id)),
    orders: orders.map((o) => ({
      id: o.id,
      ref: waOrders.shortId(o.id),
      status: o.status || null,
      statusText: waOrders.statusText(o),
      total: Number(o.totalAmount) || 0,
      createdAt: store.iso(o.createdAt),
      items: (o.items || []).map((it) => `${it.name || it.title || 'Item'}${it.selectedWeight ? ` ${it.selectedWeight}` : ''} × ${Number(it.quantity) || 1}`),
      awb: o.shipment?.awb || null,
      courier: o.shipment?.courierName || null,
      trackUrl: o.shipment?.trackUrl || (o.shipment?.awb ? `https://shiprocket.co/tracking/${o.shipment.awb}` : null),
    })),
  };
}

/** A team member's free-form reply (24-hour window only). */
async function reply(waId, body, user) {
  const conv = await requireConversation(waId);
  if (!windowInfo(conv).open) {
    throw new InboxError(409, "It's been more than 24 hours since this customer last wrote, so WhatsApp only allows an approved template now.", 'window_closed');
  }
  const r = await api.sendMessage(waId, api.build.text(body));
  const message = await store.recordOutbound(waId, {
    from: 'staff', type: 'text', text: body, wamid: r.wamid || null, error: r.ok ? null : r.error, staff: staffOf(user),
  });
  if (!r.ok) throw new InboxError(502, r.error || 'WhatsApp did not accept the message', 'send_failed');
  await store.patchConversation(waId, {
    mode: 'human', needsHuman: false, assignedTo: staffOf(user), lastStaffAt: new Date(), status: 'open', unread: 0,
  });
  return store.serializeMessage(message, message.id);
}

/** Send an approved template (works outside the 24-hour window). */
async function sendTemplate(waId, { name, language, params = [] }, user) {
  await requireConversation(waId);
  const msg = api.build.template(name, language, params);
  const r = await api.sendMessage(waId, msg);
  const message = await store.recordOutbound(waId, {
    from: 'staff',
    type: 'template',
    text: `[${name}] ${params.join(' · ')}`.trim(),
    wamid: r.wamid || null,
    error: r.ok ? null : r.error,
    staff: staffOf(user),
    template: { name, language, params },
  });
  if (!r.ok) throw new InboxError(502, r.error || 'WhatsApp did not accept the template', 'send_failed');
  await store.patchConversation(waId, { mode: 'human', assignedTo: staffOf(user), lastStaffAt: new Date(), status: 'open' });
  return store.serializeMessage(message, message.id);
}

/** Team takes the chat: the bot stops replying to this customer. */
async function takeOver(waId, user) {
  await requireConversation(waId);
  const conv = await store.patchConversation(waId, { mode: 'human', assignedTo: staffOf(user), lastStaffAt: new Date(), status: 'open' });
  return store.serializeConversation(conv);
}

/** Done: hand the chat back to the bot and mark it resolved. */
async function resolve(waId) {
  await requireConversation(waId);
  const conv = await store.patchConversation(waId, { mode: 'bot', needsHuman: false, assignedTo: null, status: 'closed', unread: 0 });
  return store.serializeConversation(conv);
}

async function markRead(waId) {
  await requireConversation(waId);
  const conv = await store.patchConversation(waId, { unread: 0 });
  return store.serializeConversation(conv);
}

module.exports = { detail, reply, sendTemplate, takeOver, resolve, markRead, windowInfo, InboxError };
