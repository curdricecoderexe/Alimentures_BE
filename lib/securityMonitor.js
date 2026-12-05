/**
 * securityMonitor.js — the blue-team telemetry engine behind Admin → Blue Team.
 *
 * Captures, in memory (the API is a single PM2 fork — see deploy/ecosystem):
 *   • every /api request (method, path without query, status, latency, IP, user)
 *   • every structured log event at warn/error, plus security-relevant info events
 *   • per-minute traffic/threat counters for the last 24 h
 *   • per-IP behaviour (status mix, failed logins, probes, user agents)
 *
 * Runs detection rules on that stream and raises alerts (brute force, scanning,
 * probe paths, denial bursts, rate-limit abuse, 5xx spikes, new-IP admin
 * sign-in). Alerts are also persisted to Firestore `security_alerts` (capped
 * per minute so an attack can't turn into a write bill) so they survive a
 * restart. An IP blocklist (`ip_blocklist`) is enforced by `blockMiddleware`.
 *
 * Nothing here may ever throw into a request: every entry point is guarded.
 */
'use strict';

const { monitorEventLoopDelay } = require('perf_hooks');
const db = require('../config/firebase');
const admin = require('./firebaseAdmin');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const CAP = { requests: 4000, events: 3000, alerts: 500, ips: 5000, ipPaths: 25, ipAgents: 5 };
const PERSIST_PER_MIN = 30;

// Paths no legitimate visitor of this site requests — a hit means a scanner.
const PROBE_RE = /(^|\/)(\.env|\.git|\.aws|\.ssh|\.DS_Store|wp-admin|wp-login|wp-content|xmlrpc\.php|phpmyadmin|pma|adminer|cgi-bin|server-status|actuator|vendor\/phpunit|boaform|HNAP1|\.well-known\/security\.txt\.bak)|\.(php|asp|aspx|jsp|cgi|bak|sql|ini|log)$/i;
const SQLI_XSS_RE = /(union(\s|%20|\+)+select|<script|%3Cscript|\.\.\/|%2e%2e%2f|\bor\b\s*1=1|sleep\(|benchmark\(|\$where|\$ne\b)/i;

// Detection rules: { key, label, severity, window, threshold }
const RULES = {
  brute_force: { label: 'Brute-force login', severity: 'critical', window: 10 * MIN, threshold: 5 },
  scanning: { label: 'Path scanning (404 burst)', severity: 'high', window: 5 * MIN, threshold: 20 },
  probe: { label: 'Vulnerability probe', severity: 'high', window: 10 * MIN, threshold: 1 },
  injection: { label: 'Injection pattern in URL', severity: 'high', window: 10 * MIN, threshold: 1 },
  denied_burst: { label: 'Access-denied burst (401/403)', severity: 'medium', window: 5 * MIN, threshold: 12 },
  rate_limited: { label: 'Rate-limit abuse (429)', severity: 'medium', window: 10 * MIN, threshold: 5 },
  server_errors: { label: 'Server error spike (5xx)', severity: 'high', window: 5 * MIN, threshold: 10 },
  otp_abuse: { label: 'OTP guessing', severity: 'high', window: 10 * MIN, threshold: 5 },
  account_locked: { label: 'Account locked out', severity: 'medium', window: 15 * MIN, threshold: 1 },
  admin_new_ip: { label: 'Admin sign-in from a new IP', severity: 'low', window: DAY, threshold: 1 },
  blocked_hit: { label: 'Blocked IP still knocking', severity: 'low', window: 30 * MIN, threshold: 25 },
};
const SEVERITY_RANK = { low: 1, medium: 2, high: 3, critical: 4 };
const SIGNIN_RE = /^\/api\/users\/(ops\/)?login(\/verify-otp)?$/;

// Info-level log events worth keeping in the security stream.
const KEEP_INFO = /^(auth\.|security\.|user\.|admin\.|otp\.|cors\.|payment\.|webhook\.)/;

// ── state ─────────────────────────────────────────────────────────────────────
const startedAt = Date.now();
let requests = [];
let events = [];
let alerts = [];
const minutes = new Map(); // minuteTs -> counters
const ips = new Map();     // ip -> profile
const adminIps = new Map(); // uid -> Set(ip)
const ruleHits = new Map(); // `${rule}|${subject}` -> [ts]
const alertDedupe = new Map(); // `${rule}|${subject}` -> ts of last alert
let blocklist = new Map(); // ip -> { id, ip, reason, expiresAt }
let persistWindow = { minute: 0, count: 0 };
let seq = 0;

const loopDelay = (() => {
  try { const h = monitorEventLoopDelay({ resolution: 20 }); h.enable(); return h; } catch { return null; }
})();

const now = () => Date.now();
const push = (arr, item, cap) => { arr.push(item); if (arr.length > cap) arr.splice(0, arr.length - cap); };
const trim = (v, n) => (typeof v === 'string' ? v.slice(0, n) : v == null ? undefined : String(v).slice(0, n));
const safe = (fn) => { try { return fn(); } catch { return undefined; } };

function minuteBucket(ts) {
  const key = Math.floor(ts / MIN) * MIN;
  let b = minutes.get(key);
  if (!b) {
    b = { t: key, total: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, s401: 0, s403: 0, s404: 0, s429: 0, denied: 0, authFail: 0, blocked: 0, slow: 0, latencySum: 0 };
    minutes.set(key, b);
    // prune > 24h
    const cutoff = key - DAY;
    for (const k of minutes.keys()) { if (k < cutoff) minutes.delete(k); else break; }
  }
  return b;
}

function ipProfile(ip) {
  if (!ip) return null;
  let p = ips.get(ip);
  if (!p) {
    if (ips.size >= CAP.ips) {
      // evict the least-recently-seen profile
      let oldestKey = null; let oldest = Infinity;
      for (const [k, v] of ips) if (v.lastSeen < oldest) { oldest = v.lastSeen; oldestKey = k; }
      if (oldestKey) ips.delete(oldestKey);
    }
    p = { ip, firstSeen: now(), lastSeen: now(), total: 0, s4xx: 0, s5xx: 0, s401: 0, s403: 0, s404: 0, s429: 0,
      authFail: 0, otpFail: 0, probes: 0, injections: 0, blocked: 0, paths: [], agents: [], users: [], emails: [], alerts: 0 };
    ips.set(ip, p);
  }
  return p;
}

const addUnique = (arr, v, cap) => { if (v && !arr.includes(v)) { arr.push(v); if (arr.length > cap) arr.shift(); } };

/** 0–100 threat score from an IP's behaviour. */
function threatScore(p) {
  const s = p.authFail * 6 + p.otpFail * 6 + p.probes * 15 + p.injections * 20 + p.s429 * 3
    + (p.s401 + p.s403) * 1.5 + p.s404 * 0.6 + p.blocked * 1 + p.alerts * 10;
  return Math.min(100, Math.round(s));
}

// ── alerts ────────────────────────────────────────────────────────────────────
function hit(rule, subject, ts = now()) {
  const r = RULES[rule];
  const key = `${rule}|${subject}`;
  const list = (ruleHits.get(key) || []).filter((t) => ts - t < r.window);
  list.push(ts);
  ruleHits.set(key, list.slice(-200));
  return list.length >= r.threshold ? list.length : 0;
}

function raise(rule, subject, details = {}) {
  const r = RULES[rule];
  const key = `${rule}|${subject}`;
  const last = alertDedupe.get(key) || 0;
  if (now() - last < r.window) return null; // one alert per rule+subject per window
  alertDedupe.set(key, now());
  if (alertDedupe.size > 5000) alertDedupe.delete(alertDedupe.keys().next().value);

  const alert = {
    id: `al_${now().toString(36)}_${(seq++).toString(36)}`,
    rule, title: r.label, severity: r.severity, subject,
    ip: details.ip || (rule === 'server_errors' ? undefined : subject),
    details, status: 'open', createdAt: new Date().toISOString(),
  };
  push(alerts, alert, CAP.alerts);
  const p = alert.ip && ips.get(alert.ip);
  if (p) p.alerts += 1;
  record('security.alert', 'warn', { rule, severity: r.severity, ip: alert.ip, subject, title: r.label });
  persistAlert(alert);
  return alert;
}

function persistAlert(alert) {
  const m = Math.floor(now() / MIN);
  if (persistWindow.minute !== m) persistWindow = { minute: m, count: 0 };
  if (persistWindow.count >= PERSIST_PER_MIN) return;
  persistWindow.count += 1;
  safe(() => db.collection('security_alerts').doc(alert.id).set({
    ...alert, createdAt: admin.firestore.FieldValue.serverTimestamp(), createdAtIso: alert.createdAt,
  }).catch(() => {}));
}

// ── recording ─────────────────────────────────────────────────────────────────
/** Add one event to the security stream (also called by the logger hook). */
function record(event, level = 'info', fields = {}) {
  safe(() => {
    const { err, ...rest } = fields || {};
    const e = {
      id: `ev_${(seq++).toString(36)}`, ts: new Date().toISOString(), level, event,
      ...Object.fromEntries(Object.entries(rest).filter(([k]) => k !== 'stack' && k !== 'componentStack')
        .map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 500) : v])),
    };
    if (err) e.err = { name: err.name, message: trim(err.message, 300), code: err.code };
    push(events, e, CAP.events);
  });
}

/** logger.js subscriber: keep warn/error and the security-relevant info events. */
function onLog(level, event, fields) {
  if (event === 'security.alert') return; // already recorded by raise()
  if (level === 'warn' || level === 'error' || (level === 'info' && KEEP_INFO.test(event))) record(event, level, fields);
}

/** Auth outcomes reported by the user controller. */
function authEvent(kind, { ip, email, uid, role, portal, userAgent } = {}) {
  safe(() => {
    const ts = now();
    const p = ipProfile(ip);
    if (p) { p.lastSeen = ts; addUnique(p.emails, email, 10); if (uid) addUnique(p.users, uid, 10); }
    const level = kind === 'login_success' || kind === 'ops_login' ? 'info' : 'warn';
    record(`auth.${kind}`, level, { ip, email, uid, role, portal, userAgent: trim(userAgent, 200) });

    if (kind === 'login_failed' || kind === 'wrong_portal') {
      minuteBucket(ts).authFail += 1;
      if (p) p.authFail += 1;
      const n = hit('brute_force', ip, ts);
      if (n) raise('brute_force', ip, { ip, attempts: n, lastEmail: email, portal });
    } else if (kind === 'otp_failed') {
      if (p) p.otpFail += 1;
      const n = hit('otp_abuse', ip, ts);
      if (n) raise('otp_abuse', ip, { ip, attempts: n, email });
    } else if (kind === 'account_locked') {
      raise('account_locked', email || ip, { ip, email });
    } else if (kind === 'ops_login' && uid) {
      const seen = adminIps.get(uid) || new Set();
      if (seen.size && ip && !seen.has(ip)) raise('admin_new_ip', `${uid}|${ip}`, { ip, uid, email, role });
      if (ip) seen.add(ip);
      adminIps.set(uid, seen);
    }
  });
}

/** Express middleware: record every /api request once the response is sent. */
function requestTap(req, res, next) {
  const start = process.hrtime.bigint();
  res.on('finish', () => safe(() => {
    const path = (req.originalUrl || req.url || '').split('?')[0].slice(0, 300);
    // The console's own polling would drown the signal.
    if (path.startsWith('/api/security') && req.method === 'GET') return;
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const status = res.statusCode;
    const ip = req.ip;
    const ts = now();
    const ua = trim(req.headers['user-agent'], 200);
    const entry = {
      id: req.id, ts: new Date(ts).toISOString(), method: req.method, path, status, ms: Math.round(ms),
      ip, uid: req.user?.uid, role: req.user?.role, ua, blocked: !!req.securityBlocked,
    };
    push(requests, entry, CAP.requests);

    const b = minuteBucket(ts);
    b.total += 1; b.latencySum += ms;
    if (ms > 2000) b.slow += 1;
    const cls = Math.floor(status / 100);
    if (cls === 2) b.s2xx += 1; else if (cls === 3) b.s3xx += 1; else if (cls === 4) b.s4xx += 1; else if (cls === 5) b.s5xx += 1;
    if (status === 401) b.s401 += 1;
    if (status === 403) b.s403 += 1;
    if (status === 404) b.s404 += 1;
    if (status === 429) b.s429 += 1;
    // "Denied" = 401/403 outside sign-in: a wrong password is already counted
    // as a failed login, and counting it twice would hide one signal behind the other.
    if ((status === 401 || status === 403) && !SIGNIN_RE.test(path)) b.denied += 1;
    if (req.securityBlocked) b.blocked += 1;

    const p = ipProfile(ip);
    if (!p) return;
    p.lastSeen = ts; p.total += 1;
    if (cls === 4) p.s4xx += 1;
    if (cls === 5) p.s5xx += 1;
    if (status === 401) p.s401 += 1;
    if (status === 403) p.s403 += 1;
    if (status === 404) p.s404 += 1;
    if (status === 429) p.s429 += 1;
    addUnique(p.paths, `${req.method} ${path}`, CAP.ipPaths);
    addUnique(p.agents, ua, CAP.ipAgents);
    if (req.user?.uid) addUnique(p.users, req.user.uid, 10);

    if (req.securityBlocked) {
      p.blocked += 1;
      if (hit('blocked_hit', ip, ts)) raise('blocked_hit', ip, { ip });
      return;
    }
    const fullUrl = decodeSafe(req.originalUrl || '');
    if (PROBE_RE.test(path)) {
      p.probes += 1;
      if (hit('probe', ip, ts)) raise('probe', ip, { ip, path, method: req.method });
    }
    if (SQLI_XSS_RE.test(fullUrl)) {
      p.injections += 1;
      if (hit('injection', ip, ts)) raise('injection', ip, { ip, path, method: req.method });
    }
    if (status === 404) { const n = hit('scanning', ip, ts); if (n) raise('scanning', ip, { ip, notFound: n }); }
    if ((status === 401 || status === 403) && !SIGNIN_RE.test(path)) { const n = hit('denied_burst', ip, ts); if (n) raise('denied_burst', ip, { ip, denied: n }); }
    if (status === 429) { const n = hit('rate_limited', ip, ts); if (n) raise('rate_limited', ip, { ip, limited: n }); }
    if (cls === 5) { const n = hit('server_errors', 'global', ts); if (n) raise('server_errors', 'global', { errors: n, lastPath: path }); }
  }));
  next();
}

function decodeSafe(s) { try { return decodeURIComponent(s); } catch { return s; } }

// ── blocklist ─────────────────────────────────────────────────────────────────
const blockId = (ip) => Buffer.from(String(ip)).toString('base64url');

async function loadBlocklist() {
  try {
    const snap = await db.collection('ip_blocklist').get();
    const next = new Map();
    snap.forEach((d) => {
      const v = d.data();
      const exp = toMillis(v.expiresAt);
      if (exp && exp < now()) return;
      next.set(v.ip, { id: d.id, ip: v.ip, reason: v.reason || '', expiresAt: exp || null, createdBy: v.createdBy || null, createdAt: toMillis(v.createdAt) || null });
    });
    blocklist = next;
  } catch { /* keep the last good list */ }
}

function toMillis(ts) {
  if (!ts) return 0;
  if (typeof ts === 'number') return ts;
  if (ts.toMillis) return ts.toMillis();
  if (ts._seconds) return ts._seconds * 1000;
  const n = Date.parse(ts);
  return Number.isNaN(n) ? 0 : n;
}

function isBlocked(ip) {
  const b = ip && blocklist.get(ip);
  if (!b) return false;
  if (b.expiresAt && b.expiresAt < now()) { blocklist.delete(ip); return false; }
  return true;
}

/** Express middleware: refuse blocked IPs before any route runs. */
function blockMiddleware(req, res, next) {
  if (isBlocked(req.ip)) {
    req.securityBlocked = true;
    return res.status(403).json({ success: false, error: 'Forbidden' });
  }
  next();
}

async function blockIp({ ip, reason, hours, by }) {
  const expiresAt = hours > 0 ? now() + hours * HOUR : null;
  const id = blockId(ip);
  await db.collection('ip_blocklist').doc(id).set({
    ip, reason: trim(reason, 300) || '', expiresAt, createdBy: by || null,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  blocklist.set(ip, { id, ip, reason: reason || '', expiresAt, createdBy: by || null, createdAt: now() });
  record('security.ip_blocked', 'warn', { ip, reason, hours, by });
  return blocklist.get(ip);
}

async function unblockIp(id, by) {
  const entry = [...blocklist.values()].find((b) => b.id === id);
  await db.collection('ip_blocklist').doc(id).delete();
  if (entry) blocklist.delete(entry.ip);
  record('security.ip_unblocked', 'info', { ip: entry?.ip, by });
  return entry || null;
}

let refreshTimer = null;
function start() {
  if (refreshTimer) return;
  loadBlocklist();
  refreshTimer = setInterval(loadBlocklist, MIN);
  refreshTimer.unref?.();
}

// ── read models (for the admin API) ──────────────────────────────────────────
const WINDOWS = { '15m': [15 * MIN, MIN], '1h': [HOUR, MIN], '6h': [6 * HOUR, 5 * MIN], '24h': [DAY, 15 * MIN] };

function overview(windowKey = '1h') {
  const [span, step] = WINDOWS[windowKey] || WINDOWS['1h'];
  const end = Math.floor(now() / MIN) * MIN;
  const from = end - span + MIN;

  const series = [];
  for (let t = Math.floor(from / step) * step; t <= end; t += step) {
    series.push({ t, total: 0, errors4xx: 0, errors5xx: 0, authFail: 0, denied: 0, limited: 0, blocked: 0, latencySum: 0 });
  }
  const totals = { total: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, s401: 0, s403: 0, s404: 0, s429: 0, denied: 0, authFail: 0, blocked: 0, slow: 0, latencySum: 0 };
  for (const b of minutes.values()) {
    if (b.t < from) continue;
    for (const k of Object.keys(totals)) totals[k] += b[k] || 0;
    const idx = Math.floor((b.t - series[0].t) / step);
    const s = series[idx];
    if (!s) continue;
    s.total += b.total; s.errors4xx += b.s4xx; s.errors5xx += b.s5xx; s.authFail += b.authFail;
    s.denied += b.denied; s.limited += b.s429; s.blocked += b.blocked; s.latencySum += b.latencySum;
  }
  const timeline = series.map(({ latencySum, ...s }) => ({ ...s, avgMs: s.total ? Math.round(latencySum / s.total) : 0 }));

  const reqs = requests.filter((r) => Date.parse(r.ts) >= from);
  const lat = reqs.map((r) => r.ms).sort((a, b) => a - b);
  const pct = (q) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(q * lat.length))] : 0);

  const pathCounts = new Map();
  for (const r of reqs) {
    if (r.status < 400) continue;
    const k = `${r.method} ${r.path}`;
    const c = pathCounts.get(k) || { route: k, count: 0, statuses: {} };
    c.count += 1; c.statuses[r.status] = (c.statuses[r.status] || 0) + 1;
    pathCounts.set(k, c);
  }

  const activeIps = [...ips.values()].filter((p) => p.lastSeen >= from);
  const openAlerts = alerts.filter((a) => a.status === 'open');
  const mem = process.memoryUsage();

  return {
    window: windowKey, stepMs: step, from, to: end + MIN,
    kpis: {
      requests: totals.total,
      errorRate: totals.total ? +(((totals.s4xx + totals.s5xx) / totals.total) * 100).toFixed(1) : 0,
      serverErrors: totals.s5xx,
      authFailures: totals.authFail,
      denied: totals.denied,
      rateLimited: totals.s429,
      blocked: totals.blocked,
      notFound: totals.s404,
      uniqueIps: activeIps.length,
      suspiciousIps: activeIps.filter((p) => threatScore(p) >= 30).length,
      openAlerts: openAlerts.length,
      criticalAlerts: openAlerts.filter((a) => SEVERITY_RANK[a.severity] >= 3).length,
      p50: pct(0.5), p95: pct(0.95), p99: pct(0.99),
      avgMs: totals.total ? Math.round(totals.latencySum / totals.total) : 0,
      slow: totals.slow,
    },
    statusMix: [
      { name: '2xx', value: totals.s2xx }, { name: '3xx', value: totals.s3xx },
      { name: '4xx', value: totals.s4xx }, { name: '5xx', value: totals.s5xx },
    ],
    timeline,
    topThreats: listIps({ since: from, limit: 8 }),
    topFailingRoutes: [...pathCounts.values()].sort((a, b) => b.count - a.count).slice(0, 8),
    recentAlerts: alerts.slice(-8).reverse(),
    system: {
      uptimeSec: Math.round(process.uptime()),
      monitorSince: new Date(startedAt).toISOString(),
      node: process.version,
      rssMb: Math.round(mem.rss / 1048576),
      heapUsedMb: Math.round(mem.heapUsed / 1048576),
      heapTotalMb: Math.round(mem.heapTotal / 1048576),
      eventLoopP99Ms: loopDelay ? +(loopDelay.percentile(99) / 1e6).toFixed(1) : null,
      loadAvg: safe(() => require('os').loadavg().map((n) => +n.toFixed(2))) || [],
      buffered: { requests: requests.length, events: events.length, alerts: alerts.length, ips: ips.size },
      blocklisted: blocklist.size,
    },
  };
}

function listIps({ since = 0, q = '', minScore = 0, limit = 100 } = {}) {
  const needle = String(q || '').toLowerCase();
  return [...ips.values()]
    .filter((p) => p.lastSeen >= since)
    .map((p) => ({ ...p, score: threatScore(p), blocked: isBlocked(p.ip) }))
    .filter((p) => p.score >= minScore)
    .filter((p) => !needle || p.ip.toLowerCase().includes(needle) || p.emails.some((e) => e.includes(needle))
      || p.agents.some((a) => a.toLowerCase().includes(needle)))
    .sort((a, b) => b.score - a.score || b.total - a.total)
    .slice(0, limit)
    .map(({ paths, agents, ...p }) => ({ ...p, topAgent: agents[agents.length - 1] || null, pathCount: paths.length }));
}

function ipDetail(ip) {
  const p = ips.get(ip);
  return {
    ip,
    profile: p ? { ...p, score: threatScore(p) } : null,
    blocked: blocklist.get(ip) || null,
    requests: requests.filter((r) => r.ip === ip).slice(-100).reverse(),
    events: events.filter((e) => e.ip === ip).slice(-100).reverse(),
    alerts: alerts.filter((a) => a.ip === ip).slice().reverse(),
  };
}

function listEvents({ level, q, since, limit = 200 } = {}) {
  const lv = level && level !== 'all' ? String(level).split(',') : null;
  const needle = String(q || '').toLowerCase();
  const after = since ? Date.parse(since) : 0;
  const out = [];
  for (let i = events.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const e = events[i];
    if (after && Date.parse(e.ts) <= after) break;
    if (lv && !lv.includes(e.level)) continue;
    if (needle && !JSON.stringify(e).toLowerCase().includes(needle)) continue;
    out.push(e);
  }
  return out;
}

function listRequests({ status, ip, q, method, minMs, limit = 300 } = {}) {
  const needle = String(q || '').toLowerCase();
  const out = [];
  for (let i = requests.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const r = requests[i];
    if (status) {
      if (/^[1-5]xx$/.test(status)) { if (Math.floor(r.status / 100) !== Number(status[0])) continue; } else if (String(r.status) !== String(status)) continue;
    }
    if (ip && r.ip !== ip) continue;
    if (method && r.method !== method) continue;
    if (minMs && r.ms < Number(minMs)) continue;
    if (needle && !(`${r.path} ${r.ip} ${r.ua || ''} ${r.uid || ''}`.toLowerCase().includes(needle))) continue;
    out.push(r);
  }
  return out;
}

async function listAlerts({ status } = {}) {
  // Merge the in-memory alerts with persisted ones (survive restarts).
  const merged = new Map(alerts.map((a) => [a.id, a]));
  try {
    const snap = await db.collection('security_alerts').orderBy('createdAt', 'desc').limit(300).get();
    snap.forEach((d) => {
      if (merged.has(d.id)) return;
      const v = d.data();
      merged.set(d.id, { ...v, id: d.id, createdAt: v.createdAtIso || new Date(toMillis(v.createdAt)).toISOString() });
    });
  } catch { /* in-memory only */ }
  return [...merged.values()]
    .filter((a) => !status || status === 'all' || a.status === status)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

async function setAlertStatus(id, status, by) {
  const a = alerts.find((x) => x.id === id);
  if (a) { a.status = status; a.updatedBy = by; a.updatedAt = new Date().toISOString(); }
  await db.collection('security_alerts').doc(id).set({ status, updatedBy: by || null, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
  return a || { id, status };
}

function listBlocklist() {
  return [...blocklist.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/** Test hook. */
function _reset() {
  requests = []; events = []; alerts = [];
  minutes.clear(); ips.clear(); adminIps.clear(); ruleHits.clear(); alertDedupe.clear();
  blocklist = new Map(); persistWindow = { minute: 0, count: 0 };
}

module.exports = {
  RULES, start, requestTap, blockMiddleware, onLog, record, authEvent,
  overview, listIps, ipDetail, listEvents, listRequests, listAlerts, setAlertStatus,
  blockIp, unblockIp, listBlocklist, isBlocked, loadBlocklist, threatScore, _reset,
};
