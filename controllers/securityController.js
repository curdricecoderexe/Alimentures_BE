/**
 * securityController.js — Admin → Blue Team console API.
 * Read models come from lib/securityMonitor (in-memory telemetry) plus the
 * Firestore collections that already hold security state (audit_logs,
 * loginAttempts). Every response action (block, unblock, unlock, alert triage,
 * forced sign-out) is itself written to the audit trail.
 */
'use strict';

const net = require('net');
const db = require('../config/firebase');
const admin = require('../lib/firebaseAdmin');
const log = require('../lib/logger');
const security = require('../lib/securityMonitor');
const { createAuditLog } = require('../services/auditService');
const { invalidateUser } = require('../utils/firebaseAuth');

const ok = (res, data) => res.status(200).json({ success: true, data });
const fail = (res, status, error) => res.status(status).json({ success: false, error });
const clampInt = (v, min, max, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
const audit = (req, action, resourceId, prev, next) => createAuditLog({
  adminId: req.user?.uid, adminEmail: req.user?.email, action, resourceId,
  previousState: prev || null, newState: next || null, ipAddress: req.ip,
});
const toIso = (ts) => {
  if (!ts) return null;
  if (ts.toDate) return ts.toDate().toISOString();
  if (ts._seconds) return new Date(ts._seconds * 1000).toISOString();
  const n = typeof ts === 'number' ? ts : Date.parse(ts);
  return Number.isNaN(n) ? null : new Date(n).toISOString();
};
const toMs = (ts) => { const iso = toIso(ts); return iso ? Date.parse(iso) : 0; };

// GET /api/security/overview?window=15m|1h|6h|24h
exports.overview = (req, res) => ok(res, security.overview(String(req.query.window || '1h')));

// GET /api/security/events?level=warn,error&q=&since=&limit=
exports.events = (req, res) => ok(res, security.listEvents({
  level: req.query.level, q: req.query.q, since: req.query.since, limit: clampInt(req.query.limit, 1, 1000, 250),
}));

// GET /api/security/requests?status=4xx&ip=&q=&method=&minMs=&limit=
exports.requests = (req, res) => ok(res, security.listRequests({
  status: req.query.status, ip: req.query.ip, q: req.query.q, method: req.query.method,
  minMs: req.query.minMs, limit: clampInt(req.query.limit, 1, 1000, 300),
}));

// GET /api/security/ips?q=&minScore=&limit=
exports.ips = (req, res) => ok(res, security.listIps({
  q: req.query.q, minScore: clampInt(req.query.minScore, 0, 100, 0), limit: clampInt(req.query.limit, 1, 500, 150),
}));

// GET /api/security/ips/:ip
exports.ipDetail = (req, res) => {
  const ip = String(req.params.ip || '');
  if (!net.isIP(ip)) return fail(res, 400, 'Invalid IP address');
  return ok(res, security.ipDetail(ip));
};

// GET /api/security/alerts?status=open|acknowledged|resolved|all
exports.alerts = async (req, res) => ok(res, await security.listAlerts({ status: req.query.status }));

// PATCH /api/security/alerts/:id  { status }
exports.updateAlert = async (req, res) => {
  const status = String(req.body?.status || '');
  if (!['open', 'acknowledged', 'resolved'].includes(status)) return fail(res, 400, 'Invalid status');
  const id = String(req.params.id || '').slice(0, 80);
  try {
    const a = await security.setAlertStatus(id, status, req.user?.email || req.user?.uid);
    audit(req, 'SECURITY_ALERT_STATUS', id, null, { status });
    return ok(res, a);
  } catch (err) {
    log.error('security.alert_update_failed', { requestId: req.id, err });
    return fail(res, 500, 'Failed to update alert');
  }
};

// GET /api/security/blocklist
exports.blocklist = (req, res) => ok(res, security.listBlocklist());

// POST /api/security/blocklist  { ip, reason, hours }  (hours 0 = permanent)
exports.blockIp = async (req, res) => {
  const ip = String(req.body?.ip || '').trim();
  if (!net.isIP(ip)) return fail(res, 400, 'Enter a valid IPv4 or IPv6 address');
  if (ip === req.ip) return fail(res, 400, "You can't block your own current IP address");
  if (/^(127\.|::1$|::ffff:127\.)/.test(ip)) return fail(res, 400, "Loopback addresses can't be blocked");
  const hours = clampInt(req.body?.hours, 0, 24 * 365, 24);
  try {
    const entry = await security.blockIp({ ip, reason: req.body?.reason, hours, by: req.user?.email || req.user?.uid });
    audit(req, 'SECURITY_BLOCK_IP', ip, null, { reason: entry.reason, hours });
    return ok(res, entry);
  } catch (err) {
    log.error('security.block_failed', { requestId: req.id, err });
    return fail(res, 500, 'Failed to block IP');
  }
};

// DELETE /api/security/blocklist/:id
exports.unblockIp = async (req, res) => {
  try {
    const entry = await security.unblockIp(String(req.params.id || '').slice(0, 200), req.user?.email || req.user?.uid);
    audit(req, 'SECURITY_UNBLOCK_IP', entry?.ip || req.params.id, entry, null);
    return ok(res, entry);
  } catch (err) {
    log.error('security.unblock_failed', { requestId: req.id, err });
    return fail(res, 500, 'Failed to unblock IP');
  }
};

const emailFromLoginKey = (id) => {
  try { return Buffer.from(String(id).replace(/^login_/, ''), 'base64url').toString('utf8'); } catch { return null; }
};

// GET /api/security/lockouts — accounts with failed attempts or an active lock
exports.lockouts = async (req, res) => {
  try {
    const snap = await db.collection('loginAttempts').get();
    const nowMs = Date.now();
    const rows = [];
    snap.forEach((d) => {
      const v = d.data() || {};
      const lockedUntil = toMs(v.lockedUntil);
      const locked = lockedUntil > nowMs;
      if (!locked && !(v.failCount > 0)) return;
      rows.push({
        id: d.id, email: v.email || emailFromLoginKey(d.id), failCount: v.failCount || 0,
        locked, lockedUntil: locked ? new Date(lockedUntil).toISOString() : null, updatedAt: toIso(v.updatedAt),
      });
    });
    rows.sort((a, b) => Number(b.locked) - Number(a.locked) || (Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0)));
    return ok(res, rows);
  } catch (err) {
    log.error('security.lockouts_failed', { requestId: req.id, err });
    return fail(res, 500, 'Failed to load lockouts');
  }
};

// DELETE /api/security/lockouts/:id — clear failures / lift a lock
exports.clearLockout = async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^login_[A-Za-z0-9_-]+$/.test(id)) return fail(res, 400, 'Invalid lockout id');
  try {
    await db.collection('loginAttempts').doc(id).delete();
    audit(req, 'SECURITY_CLEAR_LOCKOUT', emailFromLoginKey(id) || id, null, null);
    security.record('security.lockout_cleared', 'info', { email: emailFromLoginKey(id), by: req.user?.email });
    return ok(res, { id });
  } catch (err) {
    log.error('security.lockout_clear_failed', { requestId: req.id, err });
    return fail(res, 500, 'Failed to clear lockout');
  }
};

// GET /api/security/audit?limit=&action=&q=
exports.audit = async (req, res) => {
  const limit = clampInt(req.query.limit, 1, 1000, 300);
  try {
    const snap = await db.collection('audit_logs').orderBy('timestamp', 'desc').limit(limit).get();
    const action = String(req.query.action || '');
    const needle = String(req.query.q || '').toLowerCase();
    const rows = [];
    snap.forEach((d) => {
      const v = d.data() || {};
      const row = {
        id: d.id, action: v.action, adminEmail: v.adminEmail, adminId: v.adminId, resourceId: v.resourceId,
        ipAddress: v.ipAddress, previousState: v.previousState, newState: v.newState, timestamp: toIso(v.timestamp),
      };
      if (action && row.action !== action) return;
      if (needle && !JSON.stringify(row).toLowerCase().includes(needle)) return;
      rows.push(row);
    });
    return ok(res, rows);
  } catch (err) {
    log.error('security.audit_failed', { requestId: req.id, err });
    return fail(res, 500, 'Failed to load audit trail');
  }
};

// GET /api/security/privileged — admin & staff accounts (who can reach the console)
exports.privileged = async (req, res) => {
  try {
    const snap = await db.collection('users').where('role', 'in', ['admin', 'staff']).get();
    const rows = [];
    snap.forEach((d) => {
      const v = d.data() || {};
      rows.push({
        uid: d.id, name: v.name || null, email: v.email || null, role: v.role, isActive: v.isActive !== false,
        emailVerified: v.emailVerified === true, tokensValidAfter: toIso(v.tokensValidAfter), createdAt: toIso(v.createdAt),
      });
    });
    rows.sort((a, b) => String(a.role).localeCompare(String(b.role)) || String(a.email).localeCompare(String(b.email)));
    return ok(res, rows);
  } catch (err) {
    log.error('security.privileged_failed', { requestId: req.id, err });
    return fail(res, 500, 'Failed to load privileged accounts');
  }
};

// POST /api/security/sessions/:uid/revoke — force sign-out everywhere
exports.revokeSessions = async (req, res) => {
  const uid = String(req.params.uid || '');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return fail(res, 400, 'Invalid user id');
  if (uid === req.user?.uid) return fail(res, 400, 'Use Sign out to end your own session');
  try {
    const ref = db.collection('users').doc(uid);
    const snap = await ref.get();
    if (!snap.exists) return fail(res, 404, 'User not found');
    await Promise.all([
      ref.update({ tokensValidAfter: admin.firestore.FieldValue.serverTimestamp() }),
      admin.auth().revokeRefreshTokens(uid).catch(() => {}),
    ]);
    invalidateUser(uid);
    audit(req, 'SECURITY_REVOKE_SESSIONS', uid, null, { email: snap.data()?.email || null });
    security.record('security.sessions_revoked', 'warn', { uid, email: snap.data()?.email, by: req.user?.email });
    return ok(res, { uid });
  } catch (err) {
    log.error('security.revoke_failed', { requestId: req.id, err });
    return fail(res, 500, 'Failed to revoke sessions');
  }
};

// GET /api/security/rules — the detection rules (shown in the console)
exports.rules = (req, res) => ok(res, Object.entries(security.RULES).map(([key, r]) => ({
  key, ...r, windowMin: Math.round(r.window / 60000),
})));
