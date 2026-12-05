/**
 * Blue Team telemetry: request capture, detection rules, the IP blocklist and
 * the admin console's guard rails.
 */
'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { db, mockRes } = require('./helpers/setup');
const security = require('../lib/securityMonitor');
const ctrl = require('../controllers/securityController');

beforeEach(() => { db.reset(); security._reset(); });

/** Drive requestTap with a fake request/response pair. */
function hitApi({ ip = '203.0.113.9', method = 'GET', url = '/api/products', status = 200, user } = {}) {
  const req = { ip, method, originalUrl: url, headers: { 'user-agent': 'test-agent' }, id: 'r', user };
  const res = new EventEmitter();
  res.statusCode = status;
  security.requestTap(req, res, () => {});
  res.emit('finish');
}

test('requests are captured without their query string and counted per IP', () => {
  hitApi({ url: '/api/orders?token=secret', status: 200 });
  hitApi({ url: '/api/nope', status: 404 });
  const reqs = security.listRequests({});
  assert.equal(reqs.length, 2);
  assert.ok(reqs.every((r) => !r.path.includes('secret')));
  const [ip] = security.listIps({});
  assert.equal(ip.total, 2);
  assert.equal(ip.s404, 1);
  const ov = security.overview('15m');
  assert.equal(ov.kpis.requests, 2);
  assert.equal(ov.kpis.notFound, 1);
});

test('the console\'s own polling is not recorded', () => {
  hitApi({ url: '/api/security/overview' });
  assert.equal(security.listRequests({}).length, 0);
});

test('a probe path raises a high-severity alert once per window', async () => {
  hitApi({ url: '/.env', status: 404 });
  hitApi({ url: '/wp-admin/install.php', status: 404 });
  const alerts = await security.listAlerts({ status: 'open' });
  const probes = alerts.filter((a) => a.rule === 'probe');
  assert.equal(probes.length, 1);
  assert.equal(probes[0].severity, 'high');
  assert.equal(probes[0].ip, '203.0.113.9');
});

test('injection patterns in the URL are flagged', async () => {
  hitApi({ url: '/api/products?q=1%20UNION%20SELECT%20password', status: 400 });
  const alerts = await security.listAlerts({});
  assert.ok(alerts.some((a) => a.rule === 'injection'));
});

test('five failed logins from one IP raise a brute-force alert', async () => {
  for (let i = 0; i < 5; i += 1) security.authEvent('login_failed', { ip: '198.51.100.7', email: `x${i}@example.com` });
  const alerts = await security.listAlerts({});
  const bf = alerts.find((a) => a.rule === 'brute_force');
  assert.ok(bf);
  assert.equal(bf.severity, 'critical');
  const [p] = security.listIps({ q: '198.51.100.7' });
  assert.equal(p.authFail, 5);
  assert.ok(p.score >= 30);
});

test('an admin signing in from a second IP raises a new-IP alert', async () => {
  security.authEvent('ops_login', { ip: '192.0.2.1', uid: 'a1', role: 'admin' });
  security.authEvent('ops_login', { ip: '192.0.2.1', uid: 'a1', role: 'admin' });
  assert.equal((await security.listAlerts({})).filter((a) => a.rule === 'admin_new_ip').length, 0);
  security.authEvent('ops_login', { ip: '192.0.2.99', uid: 'a1', role: 'admin' });
  assert.equal((await security.listAlerts({})).filter((a) => a.rule === 'admin_new_ip').length, 1);
});

test('blocked IPs are refused before any route, and can be unblocked', async () => {
  await security.blockIp({ ip: '203.0.113.50', reason: 'scanner', hours: 1, by: 'admin@example.com' });
  const res = mockRes();
  let passed = false;
  security.blockMiddleware({ ip: '203.0.113.50' }, res, () => { passed = true; });
  assert.equal(passed, false);
  assert.equal(res.statusCode, 403);

  const [entry] = security.listBlocklist();
  await security.unblockIp(entry.id, 'admin@example.com');
  passed = false;
  security.blockMiddleware({ ip: '203.0.113.50' }, mockRes(), () => { passed = true; });
  assert.equal(passed, true);
});

test('expired blocks lapse on their own', async () => {
  db.seed('ip_blocklist/x', { ip: '203.0.113.60', reason: 'old', expiresAt: Date.now() - 1000 });
  await security.loadBlocklist();
  assert.equal(security.isBlocked('203.0.113.60'), false);
});

test('admins cannot block their own IP or an invalid address', async () => {
  const user = { uid: 'a1', email: 'admin@example.com', role: 'admin' };
  const self = mockRes();
  await ctrl.blockIp({ body: { ip: '192.0.2.5' }, ip: '192.0.2.5', user, id: 'r' }, self);
  assert.equal(self.statusCode, 400);
  const bad = mockRes();
  await ctrl.blockIp({ body: { ip: 'not-an-ip' }, ip: '192.0.2.5', user, id: 'r' }, bad);
  assert.equal(bad.statusCode, 400);
  const good = mockRes();
  await ctrl.blockIp({ body: { ip: '198.51.100.20', reason: 'abuse', hours: 2 }, ip: '192.0.2.5', user, id: 'r' }, good);
  assert.equal(good.statusCode, 200);
  assert.equal(security.isBlocked('198.51.100.20'), true);
});

test('lockouts list decodes the account and clearing one is audited', async () => {
  const id = `login_${Buffer.from('victim@example.com').toString('base64url')}`;
  db.seed(`loginAttempts/${id}`, { failCount: 0, lockedUntil: Date.now() + 600000 });
  const res = mockRes();
  await ctrl.lockouts({ id: 'r' }, res);
  assert.equal(res.body.data[0].email, 'victim@example.com');
  assert.equal(res.body.data[0].locked, true);

  const del = mockRes();
  await ctrl.clearLockout({ params: { id }, user: { uid: 'a1', email: 'admin@example.com' }, ip: '192.0.2.5', id: 'r' }, del);
  assert.equal(del.statusCode, 200);
  assert.equal(db.read(`loginAttempts/${id}`), undefined);
  await new Promise((r) => setImmediate(r));
  assert.ok(db.list('audit_logs').some((a) => a.action === 'SECURITY_CLEAR_LOCKOUT'));
});

test('an admin cannot force-sign-out themselves', async () => {
  const res = mockRes();
  await ctrl.revokeSessions({ params: { uid: 'a1' }, user: { uid: 'a1' }, id: 'r' }, res);
  assert.equal(res.statusCode, 400);
});

test('logger events flow into the security stream', () => {
  const log = require('../lib/logger');
  log.subscribe(security.onLog);
  log.warn('cors.blocked_origin', { ip: '203.0.113.77', origin: 'https://evil.example' });
  log.info('order.created', { orderId: 'o1' }); // not security-relevant
  const evs = security.listEvents({});
  assert.ok(evs.some((e) => e.event === 'cors.blocked_origin'));
  assert.ok(!evs.some((e) => e.event === 'order.created'));
});
