/**
 * Separate sign-in doors: the storefront login only admits customers, the
 * hidden ops console login only admits admin/staff. A mismatch looks exactly
 * like a wrong password. Customers must pass the emailed OTP; ops sign in
 * with the password alone.
 */
'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { db, mockRes } = require('./helpers/setup');
const ctrl = require('../controllers/userController');
const { issueOtp } = require('../utils/otp');
const admin = require('../lib/firebaseAdmin');

const realFetch = global.fetch;
const realAuth = admin.auth;
const UIDS = { 'cust@example.com': 'c1', 'boss@example.com': 'a1', 'desk@example.com': 's1' };

beforeEach(() => {
  db.reset();
  db.seed('users/c1', { email: 'cust@example.com', role: 'customer', isActive: true });
  db.seed('users/a1', { email: 'boss@example.com', role: 'admin', isActive: true });
  db.seed('users/s1', { email: 'desk@example.com', role: 'staff', isActive: true });
  Object.defineProperty(admin, 'auth', { configurable: true, value: () => ({ updateUser: async () => ({}) }) });
  // Firebase signInWithPassword stub: every password is correct.
  global.fetch = async (_url, opts) => {
    const { email } = JSON.parse(opts.body);
    return { ok: true, json: async () => ({ localId: UIDS[email], email, idToken: `tok.${UIDS[email]}`, expiresIn: '3600' }) };
  };
});
afterEach(() => {
  global.fetch = realFetch;
  Object.defineProperty(admin, 'auth', { configurable: true, value: realAuth });
});

const login = async (email, portal) => {
  const res = mockRes();
  await ctrl.loginUser({ body: { email, password: 'pw' }, loginPortal: portal, id: 't', ip: '::1' }, res);
  return res;
};

test('storefront login admits customers and refuses ops accounts generically', async () => {
  assert.equal((await login('cust@example.com')).body.otpRequired, true);
  for (const email of ['boss@example.com', 'desk@example.com']) {
    const res = await login(email);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, 'Invalid email or password');
  }
});

test('ops login signs admin and staff in directly, without an OTP', async () => {
  for (const [email, role] of [['boss@example.com', 'admin'], ['desk@example.com', 'staff']]) {
    const res = await login(email, 'ops');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.otpRequired, undefined);
    assert.equal(res.body.role, role);
    assert.ok(res.cookies.alim_id?.value, 'session cookie set');
  }
  assert.equal((await db.collection('users').doc('a1').get()).data().emailVerified, true);
});

test('ops login refuses customers generically', async () => {
  const res = await login('cust@example.com', 'ops');
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.error, 'Invalid email or password');
  assert.equal(res.cookies.alim_id, undefined);
});

test('customer login still requires the OTP before any session is issued', async () => {
  const res = await login('cust@example.com');
  assert.equal(res.body.otpRequired, true);
  assert.equal(res.cookies.alim_id, undefined);
  const otp = await issueOtp('login_otps', 'cust@example.com');
  const ok = mockRes();
  await ctrl.verifyLoginOtp({ body: { email: 'cust@example.com', otp }, id: 't' }, ok);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.role, 'customer');
  assert.ok(ok.cookies.alim_id?.value);
});
