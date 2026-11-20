// Customer accounts: Sign in with Google, sessions, order history, saved address, synced bag/wishlist.
// Every test runs a throwaway server with its own temporary data folder (see test/helpers.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startApp, TEST_CLIENT_ID } from './helpers.js';

const DETAILS = { name: 'Asha Rao', email: 'asha.home@example.com', phone: '+91 98765 43210', line1: '12 Lake View Road', line2: '', city: 'Pune', state: 'Maharashtra', pincode: '411001', notes: '' };
const ASHA = { sub: '1000000000001', email: 'asha@example.com', name: 'Asha Rao' };
const BEN = { sub: '1000000000002', email: 'ben@example.com', name: 'Ben Thomas' };
const order = (over = {}) => ({ items: [{ id: 'berry-besties', variantId: '', qty: 2 }], details: DETAILS, expectedTotal: 2 * 199 + 60, idempotencyKey: crypto.randomUUID(), ...over });

/** Signs in as `who` and returns the Cookie header value for the new session. */
async function signIn(s, who = ASHA, previous = '') {
  const res = await s.request('POST', '/api/account/login', { body: { credential: s.google.sign(who) }, cookie: previous });
  assert.equal(res.status, 200, `sign-in as ${who.email}`);
  return s.cookieFrom(res, previous);
}

const json = async (res) => ({ status: res.status, body: await res.json() });

test('Google sign-in: success, cookie flags, session lifetime, me', async () => {
  const s = await startApp();
  try {
    const anon = await json(await s.request('GET', '/api/account/me'));
    assert.deepEqual(anon.body, { loginAvailable: true, googleClientId: TEST_CLIENT_ID, customer: null });

    const res = await s.request('POST', '/api/account/login', { body: { credential: s.google.sign({ ...ASHA, email: 'Asha@example.com' }) } });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).customer, { name: 'Asha Rao', email: 'asha@example.com' });
    const [line] = res.headers.getSetCookie();
    assert.match(line, /^bb_sid=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
    assert.equal(res.headers.get('cache-control'), 'no-store');

    const cookie = s.cookieFrom(res);
    const me = await json(await s.request('GET', '/api/account/me', { cookie }));
    assert.deepEqual(me.body.customer, { name: 'Asha Rao', email: 'asha@example.com' });

    // The session row stores a hash (never the token) with a 30-day absolute and 14-day idle limit.
    const token = cookie.split('=')[1];
    const row = s.app.db.raw.prepare("SELECT * FROM sessions WHERE kind = 'customer'").get();
    assert.notEqual(row.token_hash, token);
    const day = 24 * 3600_000;
    assert.ok(Math.abs(row.expires_at - row.created_at - 30 * day) < 5000);
    assert.ok(row.idle_expires_at - row.created_at <= 14 * day + 5000);

    // Signing in again with the same Google account reuses the same customer.
    await signIn(s, { ...ASHA, name: 'Asha R.' });
    const customers = s.app.db.raw.prepare('SELECT * FROM customers').all();
    assert.equal(customers.length, 1);
    assert.equal(customers[0].name, 'Asha R.', 'name refreshed from Google');
  } finally { await s.stop(); }
});

test('production cookie uses __Host- prefix and Secure', async () => {
  const s = await startApp({ config: { isProd: true } });
  try {
    const res = await s.request('POST', '/api/account/login', { body: { credential: s.google.sign(ASHA) } });
    assert.equal(res.status, 200);
    assert.match(res.headers.getSetCookie()[0], /^__Host-bb_sid=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
  } finally { await s.stop(); }
});

test('forged, expired, replayed and other-app tokens are rejected with a generic message', async () => {
  const s = await startApp();
  try {
    const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const t = Math.floor(Date.now() / 1000);
    const bad = {
      forged: s.google.sign(ASHA, { key: other }),
      expired: s.google.sign({ ...ASHA, exp: t - 600 }),
      'other audience': s.google.sign({ ...ASHA, aud: '999-other.apps.googleusercontent.com' }),
      'wrong issuer': s.google.sign({ ...ASHA, iss: 'https://evil.example' }),
      'unverified email': s.google.sign({ ...ASHA, email_verified: false }),
      replay: s.google.sign({ ...ASHA, iat: t - 3600, exp: t + 600 }),
      garbage: 'not.a.token',
      missing: undefined,
      number: 12345,
    };
    for (const [label, credential] of Object.entries(bad)) {
      const res = await s.request('POST', '/api/account/login', { body: { credential } });
      assert.equal(res.status, 401, label);
      const body = await res.json();
      assert.equal(body.error.code, 'LOGIN_FAILED', label);
      assert.doesNotMatch(body.error.message, /audience|issuer|expired|signature|verified|token/i, `${label}: no details leaked`);
      assert.equal(res.headers.getSetCookie().length, 0, `${label}: no cookie`);
    }
    assert.equal(s.app.db.raw.prepare('SELECT COUNT(*) n FROM customers').get().n, 0);
    assert.equal(s.app.db.raw.prepare('SELECT COUNT(*) n FROM sessions').get().n, 0);
  } finally { await s.stop(); }
});

test('login is rate limited per IP', async () => {
  const s = await startApp();
  try {
    const codes = [];
    for (let i = 0; i < 11; i += 1) codes.push((await s.request('POST', '/api/account/login', { body: { credential: 'x.y.z' } })).status);
    assert.deepEqual(codes.slice(0, 10), Array(10).fill(401));
    assert.equal(codes[10], 429);
  } finally { await s.stop(); }
});

test('session rotation on sign-in and logout ends the server session', async () => {
  const s = await startApp();
  try {
    const first = await signIn(s);
    const second = await signIn(s, ASHA, first);
    assert.notEqual(first, second);
    assert.equal((await s.request('GET', '/api/account/address', { cookie: first })).status, 401, 'old session is gone after re-login');
    assert.equal((await s.request('GET', '/api/account/address', { cookie: second })).status, 200);
    assert.equal(s.app.db.raw.prepare("SELECT COUNT(*) n FROM sessions WHERE kind = 'customer'").get().n, 1);

    // Signing in as someone else on the same browser also replaces the old session.
    const ben = await signIn(s, BEN, second);
    assert.equal((await s.request('GET', '/api/account/address', { cookie: second })).status, 401);
    assert.deepEqual((await json(await s.request('GET', '/api/account/me', { cookie: ben }))).body.customer.email, 'ben@example.com');

    const out = await s.request('POST', '/api/account/logout', { body: {}, cookie: ben });
    assert.equal(out.status, 200);
    assert.match(out.headers.getSetCookie()[0], /^bb_sid=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0$/);
    // Re-using the old cookie value after logout does not work: the server session is deleted.
    assert.equal((await s.request('GET', '/api/account/orders', { cookie: ben })).status, 401);
    assert.equal((await json(await s.request('GET', '/api/account/me', { cookie: ben }))).body.customer, null);
    assert.equal(s.app.db.raw.prepare("SELECT COUNT(*) n FROM sessions WHERE kind = 'customer'").get().n, 0);
    assert.equal((await s.request('POST', '/api/account/logout', { body: {} })).status, 200, 'signing out twice is harmless');
  } finally { await s.stop(); }
});

test('every account endpoint except me/login answers 401 when signed out', async () => {
  const s = await startApp();
  try {
    const calls = [
      ['GET', '/api/account/orders'], ['GET', '/api/account/orders/BB-23456789'],
      ['GET', '/api/account/address'], ['PUT', '/api/account/address', DETAILS], ['DELETE', '/api/account/address'],
      ['GET', '/api/account/lists'], ['PUT', '/api/account/lists', { cart: [], wishlist: [] }],
    ];
    const junk = ['', 'bb_sid=', `bb_sid=${'A'.repeat(43)}`, 'bb_sid=<script>', `bb_sid=${'x'.repeat(300)}`];
    for (const cookie of junk) {
      for (const [method, url, body] of calls) {
        const res = await s.request(method, url, { body, cookie });
        assert.equal(res.status, 401, `${method} ${url} with cookie "${cookie.slice(0, 20)}"`);
      }
    }
    assert.equal((await s.request('GET', '/api/account/nope')).status, 404);
  } finally { await s.stop(); }
});

test('customers only ever see their own orders, address and lists', async () => {
  const s = await startApp();
  try {
    const asha = await signIn(s, ASHA);
    const ben = await signIn(s, BEN);

    // Asha orders while signed in (typing a different email), Ben orders as himself.
    const a1 = await (await s.request('POST', '/api/orders', { body: order(), cookie: asha })).json();
    const b1 = await (await s.request('POST', '/api/orders', { body: order({ details: { ...DETAILS, name: 'Ben Thomas', email: 'ben@example.com' } }), cookie: ben })).json();
    // A guest order using Asha's email in capitals, placed while signed out, and a stranger's order.
    const guest = await (await s.request('POST', '/api/orders', { body: order({ details: { ...DETAILS, email: 'ASHA@example.com' } }) })).json();
    const stranger = await (await s.request('POST', '/api/orders', { body: order({ details: { ...DETAILS, name: 'Chitra', email: 'chitra@example.com' } }) })).json();

    const ashaId = s.app.db.raw.prepare('SELECT id FROM customers WHERE google_sub = ?').get(ASHA.sub).id;
    assert.equal(s.app.db.byRef(a1.ref).customer_id, ashaId, 'order placed while signed in stores customer_id');
    assert.equal(s.app.db.byRef(guest.ref).customer_id, null, 'guest order has no customer');
    assert.equal(s.app.db.byRef(stranger.ref).customer_id, null);

    const mine = (await json(await s.request('GET', '/api/account/orders', { cookie: asha }))).body.orders;
    assert.deepEqual(mine.map((o) => o.ref).sort(), [a1.ref, guest.ref].sort(), 'own order + guest order by the same verified email');
    const theirs = (await json(await s.request('GET', '/api/account/orders', { cookie: ben }))).body.orders;
    assert.deepEqual(theirs.map((o) => o.ref), [b1.ref]);

    // Order details contain only what the customer needs.
    const o = mine.find((x) => x.ref === a1.ref);
    assert.deepEqual(Object.keys(o).sort(), ['createdAt', 'items', 'mode', 'ref', 'shipTo', 'shipping', 'status', 'subtotal', 'total']);
    assert.deepEqual(o.shipTo, { city: 'Pune', state: 'Maharashtra', pincode: '411001' });
    assert.equal(o.total, 458);
    assert.equal(o.items[0].qty, 2);
    assert.doesNotMatch(JSON.stringify(mine), /9876543210|Lake View|token|razorpay|idem|payload/i);

    // One order by reference: only your own.
    assert.equal((await s.request('GET', `/api/account/orders/${a1.ref}`, { cookie: asha })).status, 200);
    assert.equal((await s.request('GET', `/api/account/orders/${guest.ref}`, { cookie: asha })).status, 200);
    assert.equal((await s.request('GET', `/api/account/orders/${b1.ref}`, { cookie: asha })).status, 404, "Ben's order");
    assert.equal((await s.request('GET', `/api/account/orders/${stranger.ref}`, { cookie: asha })).status, 404);
    assert.equal((await s.request('GET', `/api/account/orders/${a1.ref}`, { cookie: ben })).status, 404, "Asha's order");
    for (const ref of ["BB-' OR 1=1 --", 'bb-23456789', '%27%20OR%201%3D1', 'BB-00000000']) {
      assert.equal((await s.request('GET', `/api/account/orders/${ref}`, { cookie: asha })).status, 404, ref);
    }

    // Addresses and lists are separate per customer.
    assert.equal((await s.request('PUT', '/api/account/address', { body: DETAILS, cookie: asha })).status, 200);
    assert.equal((await s.request('PUT', '/api/account/lists', { body: { cart: [{ id: 'berry-besties', variantId: '', qty: 3 }], wishlist: ['sunny-side'] }, cookie: asha })).status, 200);
    assert.equal((await json(await s.request('GET', '/api/account/address', { cookie: ben }))).body.address, null);
    assert.deepEqual((await json(await s.request('GET', '/api/account/lists', { cookie: ben }))).body, { cart: [], wishlist: [], updatedAt: null });
    // Fields that try to point at another customer are ignored: writes always go to the signed-in customer.
    const benId = s.app.db.raw.prepare('SELECT id FROM customers WHERE google_sub = ?').get(BEN.sub).id;
    await s.request('PUT', '/api/account/lists', { body: { cart: [], wishlist: ['shell-yeah'], customerId: ashaId, customer_id: ashaId }, cookie: ben });
    await s.request('PUT', '/api/account/address', { body: { ...DETAILS, name: 'Ben Thomas', id: ashaId, customerId: ashaId }, cookie: ben });
    assert.deepEqual((await json(await s.request('GET', '/api/account/lists', { cookie: asha }))).body.wishlist, ['sunny-side']);
    assert.equal((await json(await s.request('GET', '/api/account/address', { cookie: asha }))).body.address.name, 'Asha Rao');
    assert.equal((await json(await s.request('GET', '/api/account/address', { cookie: ben }))).body.address.name, 'Ben Thomas');
    assert.ok(benId !== ashaId);
  } finally { await s.stop(); }
});

test('saved address: same validation as checkout, XSS-looking input rejected, removable', async () => {
  const s = await startApp();
  try {
    const cookie = await signIn(s);
    assert.deepEqual((await json(await s.request('GET', '/api/account/address', { cookie }))).body, { address: null });

    const ok = await json(await s.request('PUT', '/api/account/address', { body: { ...DETAILS, email: 'Asha.Home@Example.com', notes: 'ring twice' }, cookie }));
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.address, { name: 'Asha Rao', email: 'asha.home@example.com', phone: '9876543210', line1: '12 Lake View Road', line2: '', city: 'Pune', state: 'Maharashtra', pincode: '411001' });
    assert.equal('notes' in ok.body.address, false, 'order notes are never saved');
    // The typed email is stored for deliveries; the Google login email stays as it was.
    assert.equal((await json(await s.request('GET', '/api/account/me', { cookie }))).body.customer.email, 'asha@example.com');

    const attacks = [
      [{ ...DETAILS, name: '<script>alert(1)</script>' }, ['name']],
      [{ ...DETAILS, line1: '12 <img src=x onerror=alert(1)>' }, ['line1']],
      [{ ...DETAILS, city: 'Pune{{constructor}}' }, ['city']],
      [{ ...DETAILS, line2: '`whoami`' }, ['line2']],
      [{ ...DETAILS, email: '"><svg onload=alert(1)>@x.com' }, ['email']],
      [{ ...DETAILS, phone: '123', pincode: '0123', state: 'Atlantis' }, ['phone', 'pincode', 'state']],
      [{ ...DETAILS, name: { toString: 'x' } }, ['name']],
      [{}, ['city', 'email', 'line1', 'name', 'phone', 'pincode', 'state']],
    ];
    for (const [body, fields] of attacks) {
      const res = await json(await s.request('PUT', '/api/account/address', { body, cookie }));
      assert.equal(res.status, 422, JSON.stringify(body));
      assert.deepEqual(Object.keys(res.body.error.fields).sort(), fields);
    }
    assert.equal((await json(await s.request('GET', '/api/account/address', { cookie }))).body.address.name, 'Asha Rao', 'bad updates changed nothing');

    // Transport guards.
    assert.equal((await s.request('PUT', '/api/account/address', { body: JSON.stringify(DETAILS), cookie, headers: { 'Content-Type': 'text/plain' } })).status, 415);
    assert.equal((await s.request('PUT', '/api/account/address', { body: { ...DETAILS, line1: 'x'.repeat(5000) }, cookie })).status, 413);
    assert.equal((await s.request('PUT', '/api/account/address', { body: '[1]', cookie, headers: { 'Content-Type': 'application/json' } })).status, 400);

    assert.equal((await s.request('DELETE', '/api/account/address', { cookie })).status, 200);
    assert.equal((await json(await s.request('GET', '/api/account/address', { cookie }))).body.address, null);
  } finally { await s.stop(); }
});

test('bag and wishlist are sanitised against the live catalogue', async () => {
  // Extra products so the 30-line bag limit can actually be reached.
  const s = await startApp({
    mutate: (c) => {
      for (let i = 1; i <= 35; i += 1) c.products.push({ ...c.products[0], id: `extra-${i}`, name: `Extra ${i}`, variants: [] });
      c.products.find((p) => p.id === 'shell-yeah').inStock = false;
    },
  });
  try {
    const cookie = await signIn(s);
    const put = (body) => s.request('PUT', '/api/account/lists', { body, cookie });
    const max = JSON.parse((await (await s.request('GET', '/api/catalog')).text())).store.maxQtyPerItem;

    const res = await json(await put({
      cart: [
        { id: 'berry-besties', variantId: '', qty: 2 },
        { id: 'berry-besties', variantId: '', qty: 1 }, // merged with the line above
        { id: 'flutter-friends', variantId: 'pink', qty: 1 },
        { id: 'flutter-friends', variantId: 'tartan', qty: 1 }, // unknown variant
        { id: 'flutter-friends', qty: 1 }, // variant required
        { id: 'sunny-side', variantId: 'pink', qty: 1 }, // product has no variants
        { id: 'no-such-thing', variantId: '', qty: 1 },
        { id: '__proto__', variantId: '', qty: 1 },
        { id: 'shell-yeah', variantId: '', qty: 1 }, // sold out
        { id: 'little-blooms', variantId: '', qty: 0 },
        { id: 'little-blooms', variantId: '', qty: -3 },
        { id: 'little-blooms', variantId: '', qty: 1.5 },
        { id: 'little-blooms', variantId: '', qty: '2' },
        { id: 'little-blooms', variantId: '', qty: null },
        { id: 'citrus-cuties', variantId: 'lime', qty: 999 }, // capped at the per-item limit
        null, 'text', 42, [], { id: 7, qty: 1 },
      ],
      wishlist: ['sunny-side', 'sunny-side', 'shell-yeah', 'no-such-thing', '__proto__', 7, null, { id: 'x' }],
    }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.cart, [
      { id: 'berry-besties', variantId: '', qty: 3 },
      { id: 'flutter-friends', variantId: 'pink', qty: 1 },
      { id: 'citrus-cuties', variantId: 'lime', qty: max },
    ]);
    assert.deepEqual(res.body.wishlist, ['sunny-side', 'shell-yeah'], 'sold-out items may stay on the wishlist');
    assert.deepEqual((await json(await s.request('GET', '/api/account/lists', { cookie }))).body.cart, res.body.cart, 'stored as sanitised');

    // Too many bag lines: only the first 30 are kept. Wishlist holds at most 200 ids.
    const many = Array.from({ length: 35 }, (_, i) => ({ id: `extra-${i + 1}`, variantId: '', qty: 1 }));
    const capped = await json(await put({ cart: many, wishlist: many.map((l) => l.id) }));
    assert.equal(capped.body.cart.length, 30);
    assert.equal(capped.body.cart[29].id, 'extra-30');
    assert.equal(capped.body.wishlist.length, 35);
    const bigWish = await json(await put({ cart: [], wishlist: Array.from({ length: 260 }, (_, i) => `extra-${(i % 35) + 1}`) }));
    assert.equal(bigWish.body.wishlist.length, 35, 'duplicates removed');

    // Wrong shapes and oversized bodies are refused outright (nothing is wiped).
    for (const body of [{ cart: 'x', wishlist: [] }, { cart: [], wishlist: {} }, { wishlist: [] }, {}]) {
      assert.equal((await put(body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await put({ cart: Array(3000).fill({ id: 'berry-besties', variantId: '', qty: 1 }), wishlist: [] })).status, 413);
    assert.equal((await json(await s.request('GET', '/api/account/lists', { cookie }))).body.wishlist.length, 35);
  } finally { await s.stop(); }
});

test('the 200-id wishlist limit holds', async () => {
  const s = await startApp({
    mutate: (c) => { for (let i = 1; i <= 230; i += 1) c.products.push({ ...c.products[0], id: `w-${i}`, name: `W ${i}`, variants: [] }); },
  });
  try {
    const cookie = await signIn(s);
    const res = await json(await s.request('PUT', '/api/account/lists', { body: { cart: [], wishlist: Array.from({ length: 230 }, (_, i) => `w-${i + 1}`) }, cookie }));
    assert.equal(res.status, 200);
    assert.equal(res.body.wishlist.length, 200);
    assert.equal(res.body.wishlist[199], 'w-200');
  } finally { await s.stop(); }
});

test('cross-site requests are blocked', async () => {
  const s = await startApp();
  try {
    const cookie = await signIn(s);
    const evil = { Origin: 'https://evil.example' };
    const login = await s.request('POST', '/api/account/login', { body: { credential: s.google.sign(BEN) }, headers: evil });
    assert.equal(login.status, 403, 'login CSRF');
    assert.equal(login.headers.getSetCookie().length, 0);
    assert.equal((await s.request('POST', '/api/account/logout', { body: {}, cookie, headers: evil })).status, 403);
    assert.equal((await s.request('PUT', '/api/account/address', { body: DETAILS, cookie, headers: evil })).status, 403);
    assert.equal((await s.request('DELETE', '/api/account/address', { cookie, headers: evil })).status, 403);
    assert.equal((await s.request('PUT', '/api/account/lists', { body: { cart: [], wishlist: ['sunny-side'] }, cookie, headers: evil })).status, 403);
    assert.equal((await s.request('PUT', '/api/account/lists', { body: { cart: [], wishlist: [] }, cookie, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    // Nothing changed, and the session still works.
    assert.equal((await json(await s.request('GET', '/api/account/address', { cookie }))).body.address, null);
    assert.equal((await json(await s.request('GET', '/api/account/me', { cookie }))).body.customer.email, 'asha@example.com');
    assert.equal(s.app.db.raw.prepare('SELECT COUNT(*) n FROM customers').get().n, 1, 'Ben was never created');
  } finally { await s.stop(); }
});

test('sign-in is switched off cleanly when no Google client id is set', async () => {
  const s = await startApp({ google: false });
  try {
    assert.deepEqual((await json(await s.request('GET', '/api/account/me'))).body, { loginAvailable: false, googleClientId: '', customer: null });
    const calls = [
      ['POST', '/api/account/login', { credential: s.google.sign(ASHA) }], ['POST', '/api/account/logout', {}],
      ['GET', '/api/account/orders'], ['GET', '/api/account/orders/BB-23456789'], ['GET', '/api/account/address'],
      ['PUT', '/api/account/address', DETAILS], ['GET', '/api/account/lists'], ['PUT', '/api/account/lists', { cart: [], wishlist: [] }],
    ];
    for (const [method, url, body] of calls) assert.equal((await s.request(method, url, { body })).status, 503, `${method} ${url}`);
    // The shop itself still works: guest orders are placed as before, with no customer.
    const placed = await s.request('POST', '/api/orders', { body: order() });
    assert.equal(placed.status, 201);
    assert.equal(s.app.db.byRef((await placed.json()).ref).customer_id, null);
    assert.equal((await s.request('GET', '/account')).status, 200);
  } finally { await s.stop(); }
});

test('an order placed with an expired or deleted session is a guest order', async () => {
  const s = await startApp();
  try {
    const cookie = await signIn(s);
    s.app.db.raw.prepare("UPDATE sessions SET idle_expires_at = ? WHERE kind = 'customer'").run(Date.now() - 1000);
    const placed = await (await s.request('POST', '/api/orders', { body: order(), cookie })).json();
    assert.equal(s.app.db.byRef(placed.ref).customer_id, null);
    assert.equal((await s.request('GET', '/api/account/orders', { cookie })).status, 401);
  } finally { await s.stop(); }
});

test('a customer can delete their account: data and sessions go, orders stay unlinked', async () => {
  const s = await startApp();
  try {
    const cookie = await signIn(s);
    const laptop = await signIn(s); // a second device
    const saved = await s.request('PUT', '/api/account/address', { body: { ...DETAILS, line1: '77 Quiet Secret Garden Lane' }, cookie });
    assert.equal(saved.status, 200);
    assert.equal((await s.request('PUT', '/api/account/lists', { body: { cart: [{ id: 'berry-besties', variantId: '', qty: 1 }], wishlist: ['sunny-side'] }, cookie })).status, 200);
    const placed = await s.request('POST', '/api/orders', { body: order(), cookie });
    assert.equal(placed.status, 201);
    const { ref } = await placed.json();

    // Needs to be signed in, and needs the confirmation word.
    assert.equal((await s.request('DELETE', '/api/account/me', { body: { confirm: 'DELETE' } })).status, 401);
    assert.equal((await s.request('DELETE', '/api/account/me', { body: {}, cookie })).status, 400);
    assert.equal((await s.request('DELETE', '/api/account/me', { body: { confirm: 'delete please' }, cookie })).status, 400);

    const gone = await s.request('DELETE', '/api/account/me', { body: { confirm: 'DELETE' }, cookie });
    assert.equal(gone.status, 200);
    assert.match(gone.headers.getSetCookie().join(';'), /bb_sid=; .*Max-Age=0/);

    const raw = s.app.db.raw;
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM customers').get().n, 0);
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM customer_lists').get().n, 0);
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM customer_activity WHERE customer_id IS NOT NULL').get().n, 0);
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE kind = 'customer'").get().n, 0, 'signed out on every device');
    // Both devices are signed out.
    for (const c of [cookie, laptop]) assert.equal((await s.request('GET', '/api/account/orders', { cookie: c })).status, 401);
    // The order stays (the shop's sales record) but belongs to no account.
    const o = s.app.db.byRef(ref);
    assert.equal(o.customer_id, null);
    assert.equal(o.status, 'requested');
    // The saved address is really gone from the database FILE, not just hidden (secure_delete).
    const fileBytes = fs.readFileSync(path.join(s.dataDir, 'test.db')).toString('latin1');
    assert.ok(!fileBytes.includes('77 Quiet Secret Garden Lane'), 'deleted details are overwritten on disk');
  } finally { await s.stop(); }
});
