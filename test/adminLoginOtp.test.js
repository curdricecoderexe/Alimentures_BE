/**
 * The emailed login code (2FA) with the two sign-in doors (see loginPortal.test.js):
 *   - ops console (admin/staff): password only — ADMIN_LOGIN_OTP no longer matters
 *   - storefront (customers only): the emailed code, unless the address is in
 *     LOGIN_OTP_SKIP_EMAILS and already verified
 * Firebase's sign-in REST call is faked; no mail is sent.
 */
'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { db, mockRes, mailsSent } = require('./helpers/setup');
const users = require('../controllers/userController');
const admin = require('../lib/firebaseAdmin');

const realFetch = global.fetch;
const realAuth = admin.auth;

beforeEach(() => {
  db.reset();
  mailsSent.length = 0;
  delete process.env.ADMIN_LOGIN_OTP;
  delete process.env.LOGIN_OTP_SKIP_EMAILS;
  Object.defineProperty(admin, 'auth', { configurable: true, value: () => ({ updateUser: async () => ({}) }) });
  global.fetch = async (url, opts) => {
    const { email } = JSON.parse(opts.body);
    const uid = {
      'admin@x.in': 'u_admin', 'staff@x.in': 'u_staff', 'cust@x.in': 'u_cust',
      'listed@x.in': 'u_listed', 'listed-new@x.in': 'u_listed_new',
    }[email];
    return { ok: true, json: async () => ({ localId: uid, email, idToken: `id-${uid}`, refreshToken: `rt-${uid}`, expiresIn: '3600' }) };
  };
  db.seed('users/u_admin', { name: 'Owner', email: 'admin@x.in', role: 'admin', isActive: true, emailVerified: true });
  db.seed('users/u_staff', { name: 'Staff', email: 'staff@x.in', role: 'staff', isActive: true, emailVerified: true });
  db.seed('users/u_cust', { name: 'Cust', email: 'cust@x.in', role: 'customer', isActive: true, emailVerified: true });
  db.seed('users/u_listed', { name: 'Listed', email: 'listed@x.in', role: 'customer', isActive: true, emailVerified: true });
  db.seed('users/u_listed_new', { name: 'Listed New', email: 'listed-new@x.in', role: 'customer', isActive: true, emailVerified: false });
});

afterEach(() => {
  global.fetch = realFetch;
  Object.defineProperty(admin, 'auth', { configurable: true, value: realAuth });
  delete process.env.ADMIN_LOGIN_OTP;
  delete process.env.LOGIN_OTP_SKIP_EMAILS;
});

const login = async (email, portal) => {
  const res = mockRes();
  await users.loginUser({ body: { email, password: 'secret' }, loginPortal: portal, id: 't', ip: '127.0.0.1' }, res);
  return res;
};

test('ops door: admin and staff sign in with the password alone, whatever ADMIN_LOGIN_OTP says', async () => {
  for (const flag of [undefined, 'off', 'on']) {
    if (flag) process.env.ADMIN_LOGIN_OTP = flag; else delete process.env.ADMIN_LOGIN_OTP;
    for (const [email, uid, role] of [['admin@x.in', 'u_admin', 'admin'], ['staff@x.in', 'u_staff', 'staff']]) {
      const res = await login(email, 'ops');
      assert.equal(res.statusCode, 200, `${email} ${flag}`);
      assert.equal(res.body.otpRequired, undefined);
      assert.equal(res.body.role, role);
      assert.equal(res.cookies.alim_id.value, `id-${uid}`);
    }
  }
  assert.equal(mailsSent.length, 0, 'no code emailed to ops accounts');
});

test('storefront door refuses admin and staff, even with ADMIN_LOGIN_OTP=off or a skip-listed address', async () => {
  process.env.ADMIN_LOGIN_OTP = 'off';
  process.env.LOGIN_OTP_SKIP_EMAILS = 'admin@x.in, staff@x.in';
  for (const email of ['admin@x.in', 'staff@x.in']) {
    const res = await login(email);
    assert.equal(res.statusCode, 401, email);
    assert.equal(res.body.error, 'Invalid email or password');
    assert.equal(res.cookies.alim_id, undefined, email);
  }
  assert.equal(mailsSent.length, 0);
});

test('storefront: customers still get the emailed code (ADMIN_LOGIN_OTP has no effect on them)', async () => {
  process.env.ADMIN_LOGIN_OTP = 'OFF ';
  const res = await login('cust@x.in');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.otpRequired, true);
  assert.equal(res.cookies.alim_id, undefined, 'no session before the code');
  assert.equal(mailsSent.length, 1);
});

test('LOGIN_OTP_SKIP_EMAILS: a listed, verified customer skips the code (any case, any spacing)', async () => {
  process.env.LOGIN_OTP_SKIP_EMAILS = ' other@x.in, LISTED@x.in ';
  const res = await login('listed@x.in');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.otpRequired, undefined);
  assert.equal(res.body.uid, 'u_listed');
  assert.equal(res.cookies.alim_id.value, 'id-u_listed');
  assert.equal(res.cookies.alim_rt.value, 'rt-u_listed');
  assert.equal(mailsSent.length, 0, 'no code emailed');
  assert.equal((await db.collection('login_pending').doc('listed@x.in').get()).exists, false);
});

test('LOGIN_OTP_SKIP_EMAILS: unlisted customers and unverified listed ones still need the code', async () => {
  process.env.LOGIN_OTP_SKIP_EMAILS = 'listed@x.in,listed-new@x.in';
  for (const email of ['cust@x.in', 'listed-new@x.in']) {
    const res = await login(email);
    assert.equal(res.body.otpRequired, true, email);
    assert.equal(res.cookies.alim_id, undefined, email);
  }
  assert.equal(mailsSent.length, 2);
});
