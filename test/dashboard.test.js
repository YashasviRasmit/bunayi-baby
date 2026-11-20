// Tests for the admin Dashboard (insights), live visitors and the customer sign-in log.
// Every test uses its own server with temporary folders - nothing touches the real data/.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startApp, totp, ADMIN_TOTP_SECRET } from './helpers.js';
import { cleanPage, createPresence, ONLINE_MS } from '../server/lib/presence.js';

const DETAILS = { name: 'Asha Rao', email: 'asha@gmail.com', phone: '9876543210', line1: '12 Lake View Road', line2: '', city: 'Pune', state: 'Maharashtra', pincode: '411001', notes: '' };
const VISITOR_A = 'visitorAAAAAAAAAAAAAAAA1';
const VISITOR_B = 'visitorBBBBBBBBBBBBBBBB2';

async function adminCookie(s, stepOffset = 0) {
  const r = await s.request('POST', '/api/admin/login', { body: { credential: s.google.signAdmin() } });
  assert.equal(r.status, 200);
  const cookie = s.cookieFrom(r);
  const v = await s.request('POST', '/api/admin/verify-code', { body: { code: totp(ADMIN_TOTP_SECRET, { stepOffset }) }, cookie });
  assert.equal(v.status, 200, 'admin signed in');
  return s.cookieFrom(v, cookie);
}

async function customerCookie(s, claims = {}) {
  const r = await s.request('POST', '/api/account/login', { body: { credential: s.google.sign({ email: 'asha@gmail.com', ...claims }) } });
  assert.equal(r.status, 200);
  return s.cookieFrom(r);
}

async function placeOrder(s, { items, details = DETAILS, cookie }) {
  const cat = await (await s.request('GET', '/api/catalog')).json();
  const byId = new Map(cat.products.map((p) => [p.id, p]));
  const subtotal = items.reduce((n, it) => n + byId.get(it.id).price * it.qty, 0);
  const total = subtotal + (subtotal >= 500 ? 0 : 60);
  const r = await s.request('POST', '/api/orders', { body: { items, details, expectedTotal: total, idempotencyKey: crypto.randomUUID() }, cookie });
  assert.equal(r.status, 201);
  return (await r.json()).ref;
}

const getJson = async (s, url, cookie) => {
  const r = await s.request('GET', url, { cookie });
  assert.equal(r.status, 200, url);
  return r.json();
};

test('page addresses are cleaned before they are kept (no order secrets, no query strings)', () => {
  assert.equal(cleanPage('/'), '/');
  assert.equal(cleanPage('/shop?q=rose'), '/shop');
  assert.equal(cleanPage('/product/sunny-side'), '/product/sunny-side');
  for (const p of ['/keychains', '/floral-collection', '/cute-characters']) assert.equal(cleanPage(`${p}?sort=name`), p);
  assert.equal(cleanPage(`/order/${'x'.repeat(43)}`), '/order');
  assert.equal(cleanPage('/admin'), '/other');
  assert.equal(cleanPage('<script>'), '/other');
  assert.equal(cleanPage(42), '/other');
});

test('presence: visitors drop off after the online window, bad ids are ignored', () => {
  let t = 1_000_000;
  const p = createPresence({ now: () => t });
  assert.equal(p.ping('short', { page: '/' }), false);
  assert.equal(p.ping('<script>alert(1)</script>xxxxxxxx', { page: '/' }), false);
  assert.equal(p.ping(VISITOR_A, { page: '/shop' }), true);
  p.ping(VISITOR_B, { page: '/', customerId: 7 });
  assert.equal(p.online().length, 2);
  p.leave(VISITOR_B);
  assert.equal(p.online().length, 1);
  t += ONLINE_MS + 1;
  assert.equal(p.online().length, 0, 'gone after the window');
});

test('live visitors: anonymous and signed-in visitors, names only for signed-in customers', async () => {
  const s = await startApp();
  try {
    const admin = await adminCookie(s);
    const asha = await customerCookie(s);
    const ping = (body, cookie, headers) => s.request('POST', '/api/account/ping', { body, cookie, headers });

    assert.equal((await ping({ visitor: VISITOR_A, page: '/product/sunny-side' })).status, 204);
    assert.equal((await ping({ visitor: VISITOR_B, page: `/order/${'y'.repeat(43)}` }, asha)).status, 204);
    assert.equal((await ping({ visitor: 'bad' })).status, 204, 'ignored quietly');
    assert.equal((await ping({ visitor: VISITOR_A, page: '/' }, undefined, { Origin: 'https://evil.example' })).status, 403, 'cross-site ping refused');

    let live = await getJson(s, '/api/admin/live', admin);
    assert.deepEqual([live.total, live.signedIn, live.guests], [2, 1, 1]);
    assert.equal(live.customers[0].name, 'Asha Rao');
    assert.equal(live.customers[0].email, 'asha@gmail.com');
    assert.equal(live.customers[0].page, 'Order confirmation');
    assert.ok(live.pages.some((p) => p.label === 'Product: Sunny Side'));
    assert.doesNotMatch(JSON.stringify(live), /yyyy/, 'order secret never stored or shown');

    assert.equal((await ping({ visitor: VISITOR_B, leaving: true })).status, 204);
    live = await getJson(s, '/api/admin/live', admin);
    assert.deepEqual([live.total, live.signedIn], [1, 0]);

    // A forged / expired customer cookie just counts as a guest.
    await ping({ visitor: VISITOR_B, page: '/' }, 'bb_sid=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    live = await getJson(s, '/api/admin/live', admin);
    assert.deepEqual([live.total, live.signedIn], [2, 0]);

    // Pings are rate limited per IP (1,200 a minute: many shoppers can share one mobile-network address).
    let statuses = [];
    for (let batch = 0; batch < 1210; batch += 50) {
      statuses = statuses.concat((await Promise.all(Array.from({ length: 50 }, () => ping({ visitor: VISITOR_A, page: '/' })))).map((r) => r.status));
    }
    const allowed = statuses.filter((x) => x === 204).length;
    assert.ok(allowed >= 1190 && allowed < 1200, `about 1,200 allowed in a minute (earlier pings in this test count too), got ${allowed}`);
    assert.equal(statuses.at(-1), 429);
  } finally { await s.stop(); }
});

test('pings work even when customer sign-in is not configured', async () => {
  const s = await startApp({ google: false, admin: false });
  try {
    assert.equal((await s.request('POST', '/api/account/ping', { body: { visitor: VISITOR_A, page: '/' } })).status, 204);
  } finally { await s.stop(); }
});

test('the live panel refreshing does not keep the admin signed in', async () => {
  const s = await startApp();
  try {
    const admin = await adminCookie(s);
    const idleOf = () => s.app.db.raw.prepare("SELECT idle_expires_at AS t FROM sessions WHERE kind = 'admin'").get().t;
    const before = idleOf();
    await new Promise((r) => setTimeout(r, 30));
    await getJson(s, '/api/admin/live', admin);
    assert.equal(idleOf(), before, 'passive refresh did not extend the idle timeout');
    await getJson(s, '/api/admin/insights', admin);
    assert.ok(idleOf() > before, 'a real action does extend it');
  } finally { await s.stop(); }
});

test('customer sign-ins and sign-outs are logged and the activity can be filtered', async () => {
  const s = await startApp();
  try {
    const admin = await adminCookie(s);
    const asha = await customerCookie(s);
    await s.request('POST', '/api/account/logout', { body: {}, cookie: asha });
    const bad = await s.request('POST', '/api/account/login', { body: { credential: s.google.sign({ aud: '999-other.apps.googleusercontent.com' }) } });
    assert.equal(bad.status, 401);

    const customers = await getJson(s, '/api/admin/activity?who=customers', admin);
    assert.deepEqual(customers.events.map((e) => e.event), ['customer_sign_in_failed', 'customer_sign_out', 'customer_sign_in']);
    assert.ok(customers.events.every((e) => e.source === 'customer'));
    assert.equal(customers.events[2].actor, 'Asha Rao · asha@gmail.com');
    assert.equal(customers.events[0].actor, '', 'a refused attempt has no customer');

    const adminOnly = await getJson(s, '/api/admin/activity?who=admin', admin);
    assert.ok(adminOnly.events.length >= 1);
    assert.ok(adminOnly.events.every((e) => e.source === 'admin'));

    const all = await getJson(s, '/api/admin/activity', admin);
    assert.equal(all.events.length, customers.events.length + adminOnly.events.length);
    const times = all.events.map((e) => e.at);
    assert.deepEqual(times, [...times].sort().reverse(), 'newest first');

    assert.equal((await s.request('GET', '/api/admin/activity?who=everyone', { cookie: admin })).status, 400);
  } finally { await s.stop(); }
});

test('dashboard numbers: sales, customers, products and places', async () => {
  const s = await startApp();
  try {
    const admin = await adminCookie(s);
    const asha = await customerCookie(s);
    const ravi = await customerCookie(s, { sub: '1000000000009', email: 'ravi@gmail.com', name: 'Ravi K' });

    // Asha: 2 orders (one paid later), Ravi: 1 order, a guest in Mumbai: 1 order that gets cancelled.
    const a1 = await placeOrder(s, { items: [{ id: 'sunny-side', variantId: '', qty: 2 }], cookie: asha });
    const a2 = await placeOrder(s, { items: [{ id: 'sunny-side', variantId: '', qty: 1 }, { id: 'berry-besties', variantId: '', qty: 4 }], cookie: asha });
    const r1 = await placeOrder(s, { items: [{ id: 'flutter-friends', variantId: 'pink', qty: 1 }], details: { ...DETAILS, name: 'Ravi K', email: 'ravi@gmail.com', city: 'Bengaluru', state: 'Karnataka', pincode: '560001' }, cookie: ravi });
    const g1 = await placeOrder(s, { items: [{ id: 'daisy-dreams', variantId: '', qty: 1 }], details: { ...DETAILS, name: 'Guest', email: 'guest@example.com', city: 'Mumbai', pincode: '400001' } });
    const setStatus = (ref, from, to) => s.request('POST', `/api/admin/orders/${ref}/status`, { body: { status: to, from }, cookie: admin });
    for (const ref of [a1, a2, r1]) assert.equal((await setStatus(ref, 'requested', 'confirmed')).status, 200);
    assert.equal((await setStatus(g1, 'requested', 'cancelled')).status, 200);
    const pending = await placeOrder(s, { items: [{ id: 'choco-pops', variantId: '', qty: 1 }], details: { ...DETAILS, email: 'later@example.com' } }); // stays "requested"
    assert.ok(pending);

    // Wishlists and bags of signed-in customers.
    await s.request('PUT', '/api/account/lists', { body: { cart: [{ id: 'rosy-whispers', variantId: '', qty: 2 }], wishlist: ['rosy-whispers', 'shell-yeah'] }, cookie: asha });
    await s.request('PUT', '/api/account/lists', { body: { cart: [], wishlist: ['rosy-whispers'] }, cookie: ravi });

    const d = await getJson(s, '/api/admin/insights?days=30', admin);
    const price = 199;
    const a1Total = 2 * price + 60; const a2Total = 5 * price; const r1Total = price + 60; // a2 is 995: free shipping
    assert.equal(d.sales.orders, 3, 'only confirmed orders count as sales');
    assert.equal(d.sales.revenue, a1Total + a2Total + r1Total);
    assert.equal(d.sales.averageOrder, Math.round((a1Total + a2Total + r1Total) / 3));
    assert.equal(d.sales.requested, 1);
    assert.equal(d.sales.series.unit, 'day');
    assert.equal(d.sales.series.points.length, 31, '30 days back to today, gaps filled');
    assert.equal(d.sales.series.points.reduce((n, p) => n + p.total, 0), d.sales.revenue);

    assert.equal(d.customers.total, 2);
    assert.equal(d.customers.newInPeriod, 2);
    assert.equal(d.customers.buyers, 2);
    assert.equal(d.customers.repeatBuyers, 1);
    assert.equal(d.customers.top[0].email, 'asha@gmail.com');
    assert.equal(d.customers.top[0].orders, 2);

    const sunny = d.products.bestSellers.find((p) => p.id === 'sunny-side');
    assert.deepEqual([sunny.qty, sunny.name], [3, 'Sunny Side']);
    assert.equal(d.products.bestSellers[0].id, 'berry-besties', 'most pieces sold first (4 vs 3)');
    assert.ok(!d.products.bestSellers.some((p) => p.id === 'daisy-dreams'), 'cancelled orders are not sales');
    assert.deepEqual(d.products.mostWishlisted[0], { id: 'rosy-whispers', name: 'Rosy Whispers', customers: 2 });
    assert.deepEqual(d.products.inBags[0], { id: 'rosy-whispers', name: 'Rosy Whispers', customers: 1, qty: 2 });

    assert.deepEqual(d.places.states.map((x) => [x.state, x.orders]), [['Maharashtra', 2], ['Karnataka', 1]]);
    assert.ok(!d.places.cities.some((x) => x.city === 'Mumbai'), 'cancelled guest order not counted');

    const all = await getJson(s, '/api/admin/insights?days=0', admin);
    assert.equal(all.sales.series.unit, 'month');
    assert.equal(all.sales.revenue, d.sales.revenue);
    for (const bad of ['5', '-1', 'abc', '1000', '30.5']) {
      assert.equal((await s.request('GET', `/api/admin/insights?days=${bad}`, { cookie: admin })).status, 400, bad);
    }
  } finally { await s.stop(); }
});
