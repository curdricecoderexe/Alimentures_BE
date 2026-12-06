/**
 * realtime.js — lets services push Socket.IO events without holding `app`.
 *
 * index.js hands over the io instance at boot. Staff/admin sockets join the
 * "staff" room on connect (controllers/chatController.js), so the admin
 * WhatsApp inbox updates live. Emitting is best-effort and never throws.
 */
'use strict';

let io = null;

module.exports = {
  setIo(instance) { io = instance; },
  /** Emit to every connected staff/admin socket. */
  toStaff(event, payload) {
    try { io?.to('staff').emit(event, payload); } catch { /* best effort */ }
  },
};
