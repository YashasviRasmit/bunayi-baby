// Tests for the admin page (server/routes/admin*.js). Every test uses its own server with temporary
// data / photos / public folders - nothing here touches the real data/, photos/ or public/ folders.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import sharp from 'sharp';
import { startApp, totp, ADMIN_EMAIL, ADMIN_SUB, ADMIN_TOTP_SECRET, ROOT } from './helpers.js';
import { csvCell, TRANSITIONS } from '../server/routes/admin.js';
import { matchStep, base32Decode, base32Encode, newSecret, codeForStep, stepAt } from '../server/routes/admin-totp.js';
import { ORDER_STATUSES } from '../server/lib/db.js';

const DETAILS = { name: 'Asha Rao', email: 'asha@example.com', phone: '9876543210', line1: '12 Lake View Road', line2: '', city: 'Pune', state: 'Maharashtra', pincode: '411001', notes: '' };

/** Every route that returns or changes shop data. Each must refuse anyone without a full admin session. */
const DATA_ROUTES = [
  ['GET', '/api/admin/me'],
  ['GET', '/api/admin/orders'],
  ['GET', '/api/admin/orders/BB-ABCDEFGH'],
  ['POST', '/api/admin/orders/BB-ABCDEFGH/status'],
  ['GET', '/api/admin/catalog'],
  ['PUT', '/api/admin/store'],
  ['PUT', '/api/admin/custom-reviews'],
  ['POST', '/api/admin/products'],
  ['PUT', '/api/admin/products/berry-besties'],
  ['DELETE', '/api/admin/products/berry-besties'],
  ['PUT', '/api/admin/products/berry-besties/stock'],
  ['GET', '/api/admin/products/berry-besties/photos'],
  ['POST', '/api/admin/products/berry-besties/photos'],
  ['POST', '/api/admin/products/berry-besties/photos/order'],
  ['DELETE', '/api/admin/products/berry-besties/photos/berry-besties'],
  ['GET', '/api/admin/subscribers'],
  ['GET', '/api/admin/subscribers.csv'],
  ['GET', '/api/admin/activity'],
  ['GET', '/api/admin/activity?who=customers'],
  ['GET', '/api/admin/insights'],
  ['GET', '/api/admin/insights?days=0'],
  ['GET', '/api/admin/live'],
  ['GET', '/api/admin/health'],
  ['GET', '/api/admin/no-such-route'],
];

const code = (stepOffset = 0) => totp(ADMIN_TOTP_SECRET, { stepOffset });

async function login(s, credential = s.google.signAdmin()) {
  const r = await s.request('POST', '/api/admin/login', { body: { credential } });
  return { r, cookie: s.cookieFrom(r) };
}

/** Full two-step sign-in. Use a different stepOffset for each sign-in in one test (codes work once). */
async function signIn(s, { stepOffset = 0, credential } = {}) {
  const { r, cookie } = await login(s, credential);
  assert.equal(r.status, 200);
  const v = await s.request('POST', '/api/admin/verify-code', { body: { code: code(stepOffset) }, cookie });
  assert.equal(v.status, 200, 'code accepted');
  return s.cookieFrom(v, cookie);
}

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bunayi-admin-'));
/** Announces a 16 MB upload; the server must refuse it before reading the body. */
function declaredTooLarge(s, url, cookie) {
  return new Promise((resolve, reject) => {
    const req = http.request(s.base + url, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'image/png', 'Content-Length': String(16 * 1024 * 1024) } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.write(Buffer.alloc(1024));
  });
}
const pngOf = (w = 400, h = 500, color = '#D96868') => sharp({ create: { width: w, height: h, channels: 3, background: color } }).png().toBuffer();

test('TOTP: RFC 6238 codes, +-1 step window, base32', () => {
  // RFC 6238 test vector (SHA-1, secret "12345678901234567890", T = 59 s -> 94287082, 6 digits = 287082).
  const rfcKey = base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(codeForStep(base32Decode(rfcKey), stepAt(59_000)), '287082');
  assert.equal(matchStep(rfcKey, '287082', 59_000), 1);
  const now = Date.now();
  assert.equal(matchStep(ADMIN_TOTP_SECRET, totp(ADMIN_TOTP_SECRET, { at: now }), now), stepAt(now));
  assert.equal(matchStep(ADMIN_TOTP_SECRET, totp(ADMIN_TOTP_SECRET, { at: now, stepOffset: -1 }), now), stepAt(now) - 1);
  assert.equal(matchStep(ADMIN_TOTP_SECRET, totp(ADMIN_TOTP_SECRET, { at: now, stepOffset: 1 }), now), stepAt(now) + 1);
  assert.equal(matchStep(ADMIN_TOTP_SECRET, totp(ADMIN_TOTP_SECRET, { at: now, stepOffset: 3 }), now), null);
  for (const bad of ['', '12345', '1234567', 'abcdef', null, 123456]) assert.equal(matchStep(ADMIN_TOTP_SECRET, bad, now), null);
  const secret = newSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/);
  assert.equal(base32Decode(secret).length, 20, '160-bit secret');
});

test('admin sign-in is switched off when anything is missing', async () => {
  for (const opts of [{ admin: false }, { google: false }, { config: { admin: { email: ADMIN_EMAIL, totpSecret: '' } } }]) {
    const s = await startApp(opts);
    try {
      const st = await (await s.request('GET', '/api/admin/status')).json();
      assert.equal(st.configured, false);
      assert.ok(st.missing.length > 0);
      assert.equal(st.googleClientId, '');
      const r = await s.request('POST', '/api/admin/login', { body: { credential: s.google.signAdmin() } });
      assert.equal(r.status, 503);
      assert.equal(s.cookieFrom(r), '', 'no session is created');
      assert.equal((await s.request('POST', '/api/admin/verify-code', { body: { code: code() } })).status, 503);
      assert.equal((await s.request('GET', '/api/admin/orders')).status, 503);
    } finally { await s.stop(); }
  }
});

test('every admin data route needs a full two-step session', async () => {
  const s = await startApp();
  try {
    const st = await (await s.request('GET', '/api/admin/status')).json();
    assert.deepEqual([st.configured, st.stage], [true, 'none']);

    const { cookie: pending } = await login(s);
    assert.match(pending, /^bb_admin=/);
    assert.equal((await (await s.request('GET', '/api/admin/status', { cookie: pending })).json()).stage, 'pending');
    for (const [method, url] of DATA_ROUTES) {
      for (const [who, cookie] of [['nobody', undefined], ['pending', pending], ['forged', 'bb_admin=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA']]) {
        const body = method === 'GET' ? undefined : {};
        const r = await s.request(method, url, { body, cookie });
        assert.equal(r.status, 401, `${method} ${url} as ${who}`);
        assert.equal(r.headers.get('cache-control'), 'no-store');
      }
    }
  } finally { await s.stop(); }
});

test('sign-in: right Google account + code works, session is rotated and locked down', async () => {
  const s = await startApp();
  try {
    const { r, cookie: pending } = await login(s);
    const setCookie = r.headers.getSetCookie()[0];
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /Max-Age=300/, 'pending session lasts 5 minutes');

    const wrong = await s.request('POST', '/api/admin/verify-code', { body: { code: code() === '000000' ? '111111' : '000000' }, cookie: pending });
    assert.equal(wrong.status, 401);
    const wrongMsg = (await wrong.json()).error;

    const v = await s.request('POST', '/api/admin/verify-code', { body: { code: code() }, cookie: pending });
    assert.equal(v.status, 200);
    const full = s.cookieFrom(v, pending);
    assert.notEqual(full, pending, 'a new session token after the code (rotation)');
    assert.match(v.headers.getSetCookie()[0], /Max-Age=28800/);

    // The pending token is gone.
    assert.equal((await s.request('GET', '/api/admin/me', { cookie: pending })).status, 401);
    assert.equal((await s.request('POST', '/api/admin/verify-code', { body: { code: code(1) }, cookie: pending })).status, 401);

    const me = await s.request('GET', '/api/admin/me', { cookie: full });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).email, ADMIN_EMAIL);
    assert.equal(me.headers.get('cache-control'), 'no-store');
    assert.equal(me.headers.get('x-robots-tag'), 'noindex');
    assert.equal((await (await s.request('GET', '/api/admin/status', { cookie: full })).json()).stage, 'full');

    // Only hashes are stored.
    const token = full.split('=')[1];
    assert.equal(s.app.db.raw.prepare('SELECT COUNT(*) n FROM sessions WHERE token_hash = ?').get(token).n, 0);

    // Wrong-account and wrong-code failures look exactly the same.
    const other = await login(s, s.google.sign({ email: 'someone.else@example.com', sub: '3000000000003' }));
    assert.equal(other.r.status, 200, 'same next step for any Google account');
    const otherV = await s.request('POST', '/api/admin/verify-code', { body: { code: code(1) }, cookie: other.cookie });
    assert.equal(otherV.status, 401);
    assert.deepEqual((await otherV.json()).error, wrongMsg);

    const events = s.app.db.raw.prepare('SELECT event FROM admin_audit').all().map((e) => e.event);
    assert.ok(events.includes('sign_in') && events.includes('sign_in_failed'));
  } finally { await s.stop(); }
});

test('wrong Gmail is rejected even with a correct code, and cannot read data', async () => {
  const s = await startApp();
  try {
    for (const claims of [{ email: 'asha@example.com', sub: '1000000000001' }, { email: 'OWNER.BUNAYI@example.com.evil.com' }, { email: ADMIN_EMAIL, email_verified: false }]) {
      const { r, cookie } = await login(s, s.google.sign(claims));
      if (r.status !== 200) { assert.equal(r.status, 401); continue; } // unverified email: refused straight away
      const v = await s.request('POST', '/api/admin/verify-code', { body: { code: code() }, cookie });
      assert.equal(v.status, 401, JSON.stringify(claims));
      assert.equal((await s.request('GET', '/api/admin/orders', { cookie: s.cookieFrom(v, cookie) })).status, 401);
    }
    // A forged Google token is refused at once.
    assert.equal((await s.request('POST', '/api/admin/login', { body: { credential: 'a.b.c' } })).status, 401);
    // The wrong account did not use up the code: the owner can still use it.
    await signIn(s);
  } finally { await s.stop(); }
});

test('locked out after 5 wrong codes', async () => {
  const s = await startApp();
  try {
    const { cookie } = await login(s);
    const bad = code() === '123456' ? '654321' : '123456';
    let last;
    for (let i = 0; i < 5; i += 1) last = await s.request('POST', '/api/admin/verify-code', { body: { code: bad }, cookie });
    assert.equal(last.status, 401);
    assert.equal((await last.json()).error.code, 'ADMIN_LOCKED');
    const after = await s.request('POST', '/api/admin/verify-code', { body: { code: code() }, cookie });
    assert.equal(after.status, 401, 'even the right code no longer works for this attempt');
    assert.ok(s.app.db.raw.prepare("SELECT COUNT(*) n FROM admin_audit WHERE event = 'sign_in_locked'").get().n === 1);
  } finally { await s.stop(); }
});

test('a code cannot be used twice, and older codes are refused after a newer one', async () => {
  const s = await startApp();
  try {
    await signIn(s, { stepOffset: 0 });
    const again = await login(s);
    assert.equal((await s.request('POST', '/api/admin/verify-code', { body: { code: code(0) }, cookie: again.cookie })).status, 401, 'replay');
    assert.equal((await s.request('POST', '/api/admin/verify-code', { body: { code: code(-1) }, cookie: again.cookie })).status, 401, 'older step');
    assert.equal((await s.request('POST', '/api/admin/verify-code', { body: { code: code(1) }, cookie: again.cookie })).status, 200, 'next code works');
  } finally { await s.stop(); }
});

test('the admin Google account is pinned after the first sign-in', async () => {
  const s = await startApp();
  try {
    await signIn(s);
    assert.equal(s.app.db.raw.prepare('SELECT value FROM admin_state WHERE key = ?').get(`google_sub:${ADMIN_EMAIL}`).value, ADMIN_SUB);
    const impostor = await login(s, s.google.signAdmin({ sub: '9999999999999' }));
    assert.equal(impostor.r.status, 200);
    const v = await s.request('POST', '/api/admin/verify-code', { body: { code: code(1) }, cookie: impostor.cookie });
    assert.equal(v.status, 401, 'same email, different Google account');
    await signIn(s, { stepOffset: 1 }); // the real one still works with that (unused) code
  } finally { await s.stop(); }
});

test('logout, idle timeout and a changed ADMIN_EMAIL all end the session', async () => {
  const s = await startApp();
  try {
    let cookie = await signIn(s, { stepOffset: -1 });
    const out = await s.request('POST', '/api/admin/logout', { body: {}, cookie });
    assert.equal(out.status, 200);
    assert.match(out.headers.getSetCookie()[0], /Max-Age=0/);
    assert.equal((await s.request('GET', '/api/admin/me', { cookie })).status, 401, 'destroyed on the server, not just in the browser');

    cookie = await signIn(s, { stepOffset: 0 });
    s.app.db.raw.prepare("UPDATE sessions SET idle_expires_at = ? WHERE kind = 'admin'").run(Date.now() - 1);
    assert.equal((await s.request('GET', '/api/admin/me', { cookie })).status, 401, 'idle for too long');

    cookie = await signIn(s, { stepOffset: 1 });
    assert.equal((await s.request('GET', '/api/admin/me', { cookie })).status, 200);
    s.app.config.admin = { email: 'new.owner@example.com', totpSecret: ADMIN_TOTP_SECRET };
    assert.equal((await s.request('GET', '/api/admin/me', { cookie })).status, 401, 'old admin locked out');
    s.app.config.admin = { email: ADMIN_EMAIL, totpSecret: ADMIN_TOTP_SECRET };
    assert.equal((await s.request('GET', '/api/admin/me', { cookie })).status, 401, 'and the session is gone for good');
  } finally { await s.stop(); }
});

test('cross-site requests are blocked', async () => {
  const s = await startApp();
  try {
    const cookie = await signIn(s);
    assert.equal((await s.request('GET', '/api/admin/orders', { cookie, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await s.request('GET', '/api/admin/subscribers.csv', { cookie, headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403);
    assert.equal((await s.request('POST', '/api/admin/login', { body: { credential: s.google.signAdmin() }, headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await s.request('PUT', '/api/admin/store', { body: {}, cookie, headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await s.request('GET', '/api/admin/orders', { cookie, headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
  } finally { await s.stop(); }
});

test('orders: list, search, detail and status changes', async () => {
  const s = await startApp();
  try {
    const place = (name) => s.request('POST', '/api/orders', { body: { items: [{ id: 'berry-besties', variantId: '', qty: 1 }], details: { ...DETAILS, name }, expectedTotal: 199 + 60, idempotencyKey: crypto.randomUUID() } });
    const a = await (await place('Asha Rao')).json();
    await place('Meera Shah');
    const cookie = await signIn(s);

    const list = await (await s.request('GET', '/api/admin/orders', { cookie })).json();
    assert.equal(list.total, 2);
    assert.equal(list.orders[0].name, 'Meera Shah', 'newest first');
    assert.equal((await (await s.request('GET', '/api/admin/orders?q=meera', { cookie })).json()).total, 1);
    assert.equal((await (await s.request('GET', `/api/admin/orders?q=${a.ref}`, { cookie })).json()).orders[0].ref, a.ref);
    assert.equal((await (await s.request('GET', '/api/admin/orders?q=%25', { cookie })).json()).total, 0, 'LIKE wildcards are literal');
    assert.equal((await (await s.request('GET', '/api/admin/orders?status=shipped', { cookie })).json()).total, 0);
    assert.equal((await s.request('GET', '/api/admin/orders?status=bogus', { cookie })).status, 400);

    const detail = (await (await s.request('GET', `/api/admin/orders/${a.ref}`, { cookie })).json()).order;
    assert.equal(detail.contact.phone, '9876543210');
    assert.equal(detail.address.city, 'Pune');
    assert.equal(detail.items[0].qty, 1);
    assert.deepEqual(detail.nextStatuses, ['confirmed', 'cancelled']);
    assert.equal((await s.request('GET', '/api/admin/orders/BB-NOTFOUND', { cookie })).status, 404);

    const set = (status, from) => s.request('POST', `/api/admin/orders/${a.ref}/status`, { body: { status, from }, cookie });
    assert.equal((await set('exploded')).status, 422, 'not a status');
    assert.equal((await set('delivered')).status, 422, 'not allowed from "requested"');
    assert.equal((await set('confirmed', 'paid')).status, 409, 'stale view');
    const ok = await set('confirmed', 'requested');
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).order.status, 'confirmed');
    assert.equal((await set('requested')).status, 422, 'cannot go back');
    assert.equal(s.app.db.byRef(a.ref).status, 'confirmed');
    const audit = s.app.db.raw.prepare("SELECT detail FROM admin_audit WHERE event = 'order_status'").get();
    assert.deepEqual(JSON.parse(audit.detail), { ref: a.ref, from: 'requested', to: 'confirmed' });

    // A paid order can never go back to waiting for payment.
    for (const st of ORDER_STATUSES) assert.ok(!TRANSITIONS[st].includes('pending_payment') && !TRANSITIONS[st].includes('requested'));
    assert.ok(!TRANSITIONS.paid.includes('paid'));
  } finally { await s.stop(); }
});

test('stock counts and order emails from the admin page', async () => {
  const sent = [];
  const s = await startApp({ mailer: async (m) => { sent.push(m); } });
  try {
    const cookie = await signIn(s);
    const { stock, mail } = s.app;
    const put = (id, qty) => s.request('PUT', `/api/admin/products/${id}/stock`, { body: { qty }, cookie });

    // Setting, reading and removing a count.
    for (const bad of [-1, 2.5, '4', 100001, undefined]) assert.equal((await put('berry-besties', bad)).status, 422, String(bad));
    assert.equal((await put('no-such-product', 3)).status, 404);
    const set = await put('berry-besties', 2);
    assert.equal(set.status, 200);
    assert.deepEqual((await set.json()).stock, { 'berry-besties': 2 });
    assert.deepEqual((await (await s.request('GET', '/api/admin/catalog', { cookie })).json()).stock, { 'berry-besties': 2 });
    const audit = JSON.parse(s.app.db.raw.prepare("SELECT detail FROM admin_audit WHERE event = 'stock_edit'").get().detail);
    assert.deepEqual(audit, { id: 'berry-besties', from: null, to: 2 });

    // An order request takes the items and emails the customer once.
    const place = () => s.request('POST', '/api/orders', { body: { items: [{ id: 'berry-besties', variantId: '', qty: 1 }], details: DETAILS, expectedTotal: 199 + 60, idempotencyKey: crypto.randomUUID() } });
    const a = await (await place()).json();
    const b = await (await place()).json();
    assert.equal(stock.get('berry-besties'), 0);
    assert.equal((await place()).status, 409, 'sold out');
    await mail.drain();
    assert.deepEqual(sent.map((m) => m.subject), [`We got your order request ${a.ref}`, `We got your order request ${b.ref}`]);

    // Cancelling an order puts its item back on sale (once).
    const move = (ref, status) => s.request('POST', `/api/admin/orders/${ref}/status`, { body: { status }, cookie });
    assert.equal((await move(b.ref, 'cancelled')).status, 200);
    assert.equal(stock.get('berry-besties'), 1);
    assert.equal(stock.release(s.app.db.byRef(b.ref).id), false);
    assert.equal(stock.get('berry-besties'), 1);

    // Delivered = complete: the invoice goes out with the PDF attached, exactly once.
    for (const st of ['confirmed', 'shipped']) assert.equal((await move(a.ref, st)).status, 200);
    await mail.drain();
    assert.equal(sent.length, 2, 'no email for confirmed / shipped');
    assert.equal((await move(a.ref, 'delivered')).status, 200);
    await mail.drain();
    assert.equal(sent.length, 3);
    const invoice = sent[2];
    assert.equal(invoice.subject, `Your invoice for order ${a.ref}`);
    assert.equal(invoice.to, 'asha@example.com');
    assert.equal(invoice.attachments[0].filename, `invoice-${a.ref}.pdf`);
    assert.ok(invoice.attachments[0].content.toString('latin1').includes(`(Invoice no. ${a.ref})`));
    assert.equal(stock.get('berry-besties'), 1, 'a delivered order keeps its item');

    // The order page tells the owner what was emailed.
    const detail = (await (await s.request('GET', `/api/admin/orders/${a.ref}`, { cookie })).json()).order;
    assert.deepEqual(detail.emails.map((e) => [e.kind, e.sentAt !== '', e.gaveUp]), [['confirmation', true, false], ['invoice', true, false]]);
    assert.equal(detail.oversold, false);

    // Deleting a product removes its count.
    const cat = await (await s.request('GET', '/api/admin/catalog', { cookie })).json();
    assert.equal((await s.request('DELETE', '/api/admin/products/berry-besties', { body: { version: cat.version }, cookie })).status, 200);
    assert.equal(stock.get('berry-besties'), null);
  } finally { await s.stop(); }
});

test('catalogue edits are validated, conflict-checked, atomic and backed up', async () => {
  const s = await startApp();
  try {
    const cookie = await signIn(s);
    const cat = await (await s.request('GET', '/api/admin/catalog', { cookie })).json();
    assert.match(cat.version, /^[0-9a-f]{64}$/);
    const p = cat.products.find((x) => x.id === 'berry-besties');
    const before = fs.readFileSync(s.catalogFile, 'utf8');

    const bad = await s.request('PUT', '/api/admin/products/berry-besties', { body: { version: cat.version, product: { ...p, price: -5 } }, cookie });
    assert.equal(bad.status, 422);
    assert.match((await bad.json()).error.message, /price/);
    for (const product of [{ ...p, tags: ['weapons'] }, { ...p, name: '' }, { ...p, price: '199' }, { ...p, collection: 'nope' }, { ...p, variants: [{ label: 'Red', swatch: 'red' }] }]) {
      assert.equal((await s.request('PUT', '/api/admin/products/berry-besties', { body: { version: cat.version, product }, cookie })).status, 422, JSON.stringify(product).slice(0, 80));
    }
    assert.equal(fs.readFileSync(s.catalogFile, 'utf8'), before, 'invalid edits change nothing');

    const save = await s.request('PUT', '/api/admin/products/berry-besties', { body: { version: cat.version, product: { ...p, price: 249, name: '  Berry Besties  ', variants: [{ label: 'Pink', swatch: '#F4D8D5' }] } }, cookie });
    assert.equal(save.status, 200);
    const saved = await save.json();
    assert.notEqual(saved.version, cat.version);
    const onDisk = JSON.parse(fs.readFileSync(s.catalogFile, 'utf8'));
    const p2 = onDisk.products.find((x) => x.id === 'berry-besties');
    assert.deepEqual([p2.price, p2.name, p2.variants], [249, 'Berry Besties', [{ id: 'pink', label: 'Pink', swatch: '#F4D8D5' }]]);
    const backups = fs.readdirSync(path.join(s.dataDir, 'catalog-backups'));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(s.dataDir, 'catalog-backups', backups[0]), 'utf8'), before, 'backup holds the previous version');
    assert.ok(!fs.readdirSync(s.dataDir).some((f) => f.endsWith('.tmp')), 'no temp files left');

    // Saving with the old version is refused (someone else changed the file meanwhile).
    const stale = await s.request('PUT', '/api/admin/products/berry-besties', { body: { version: cat.version, product: { ...p, price: 1 } }, cookie });
    assert.equal(stale.status, 409);
    assert.equal(JSON.parse(fs.readFileSync(s.catalogFile, 'utf8')).products.find((x) => x.id === 'berry-besties').price, 249);

    // Store settings.
    let v = saved.version;
    const store = { ...saved.store, pricesFinal: false, shipping: { flatFee: 50, freeAbove: 999 }, social: { instagram: 'javascript:alert(1)' } };
    assert.equal((await s.request('PUT', '/api/admin/store', { body: { version: v, store }, cookie })).status, 422, 'only https links');
    const st = await s.request('PUT', '/api/admin/store', { body: { version: v, store: { ...store, social: { instagram: 'https://instagram.com/bunayibaby', whatsapp: '+91 98765 43210' } } }, cookie });
    assert.equal(st.status, 200);
    const stBody = await st.json();
    v = stBody.version;
    assert.deepEqual([stBody.store.shipping.freeAbove, stBody.store.social.whatsapp, stBody.store.name], [999, '919876543210', 'Bunayi Baby']);

    // Add + delete a product.
    const fresh = { id: 'tiny-turtle', name: 'Tiny Turtle', subtitle: 'Keychain', price: 299, collection: 'tiny-companions', tags: ['characters'], badge: 'New Arrival', description: 'A slow and steady friend.', details: ['Handmade'], variants: [], inStock: true };
    assert.equal((await s.request('POST', '/api/admin/products', { body: { version: v, product: { ...fresh, id: 'Bad Id' } }, cookie })).status, 422);
    assert.equal((await s.request('POST', '/api/admin/products', { body: { version: v, product: { ...fresh, id: 'turtle-2' } }, cookie })).status, 422, 'would clash with photo names');
    assert.equal((await s.request('POST', '/api/admin/products', { body: { version: v, product: { ...fresh, id: 'sunny-side' } }, cookie })).status, 422, 'duplicate');
    const add = await s.request('POST', '/api/admin/products', { body: { version: v, product: fresh }, cookie });
    assert.equal(add.status, 201);
    v = (await add.json()).version;
    const del = await s.request('DELETE', '/api/admin/products/sunny-side', { body: { version: v }, cookie });
    assert.equal(del.status, 200);
    const ids = JSON.parse(fs.readFileSync(s.catalogFile, 'utf8')).products.map((x) => x.id);
    assert.ok(ids.includes('tiny-turtle') && !ids.includes('sunny-side'));

    // Custom-order reviews: checked like everything else, unknown fields dropped, stale saves refused.
    v = (await del.json()).version;
    const putReviews = (reviews, version = v) => s.request('PUT', '/api/admin/custom-reviews', { body: { version, reviews }, cookie });
    for (const bad of ['nope', [null], [{ name: 'A' }], [{ name: '', text: 'x' }], [{ name: 'A', text: 'x'.repeat(601) }], [{ name: 'A', text: 'x', piece: 5 }], Array(51).fill({ name: 'A', text: 'x' })]) {
      assert.equal((await putReviews(bad)).status, 422, JSON.stringify(bad).slice(0, 60));
    }
    assert.equal((await putReviews([{ name: 'A', text: 'x' }], cat.version)).status, 409);
    const rv = await putReviews([{ name: '  Meera K. ', text: ' <b>So cute</b> ', piece: 'Name keychain', stars: 5 }, { name: 'Ravi', text: 'Lovely', piece: '' }]);
    assert.equal(rv.status, 200);
    const want = [{ name: 'Meera K.', text: '<b>So cute</b>', piece: 'Name keychain' }, { name: 'Ravi', text: 'Lovely' }];
    assert.deepEqual((await rv.json()).customReviews, want);
    assert.deepEqual(JSON.parse(fs.readFileSync(s.catalogFile, 'utf8')).customReviews, want);

    // The shop picks the change up by itself.
    await new Promise((r) => { setTimeout(r, 2100); });
    const pub = await (await s.request('GET', '/api/catalog')).json();
    assert.deepEqual(pub.customReviews.map((r) => r.name), ['Meera K.', 'Ravi']);
    assert.equal(pub.products.find((x) => x.id === 'berry-besties').price, 249);
    assert.ok(pub.products.some((x) => x.id === 'tiny-turtle'));

    const events = s.app.db.raw.prepare('SELECT event FROM admin_audit').all().map((e) => e.event);
    for (const e of ['product_edit', 'store_edit', 'product_add', 'product_delete']) assert.ok(events.includes(e), e);

    // Backups are capped.
    for (let i = 0; i < 22; i += 1) {
      const c = await (await s.request('GET', '/api/admin/catalog', { cookie })).json();
      assert.equal((await s.request('PUT', '/api/admin/store', { body: { version: c.version, store: { ...c.store, careNote: `note ${i}` } }, cookie })).status, 200);
    }
    assert.equal(fs.readdirSync(path.join(s.dataDir, 'catalog-backups')).length, 20);
  } finally { await s.stop(); }
});

test('photos: real images are accepted and converted; fake, SVG and oversized files are refused', async () => {
  const publicDir = tmpDir();
  const s = await startApp({ config: { publicDir } });
  try {
    const cookie = await signIn(s);
    const url = '/api/admin/products/berry-besties/photos';
    const up = (body, type = 'image/png') => s.request('POST', url, { body, cookie, headers: { 'Content-Type': type } });

    const first = await up(await pngOf());
    assert.equal(first.status, 201, await first.clone().text());
    assert.ok(fs.existsSync(path.join(s.photosDir, 'berry-besties.png')), 'original saved');
    for (const sub of ['', 'md', 'sm']) assert.ok(fs.existsSync(path.join(publicDir, 'images', 'products', sub, 'berry-besties.webp')), `webp ${sub}`);

    const jpeg = await sharp({ create: { width: 600, height: 600, channels: 3, background: '#B9C9A8' } }).jpeg().toBuffer();
    // The browser's Content-Type is not trusted: the real format decides the file name.
    assert.equal((await up(jpeg, 'image/webp')).status, 201);
    assert.ok(fs.existsSync(path.join(s.photosDir, 'berry-besties-2.jpg')));

    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><script>alert(1)</script></svg>');
    assert.equal((await up(svg, 'image/svg+xml')).status, 415);
    assert.equal((await up(svg, 'image/png')).status, 415);
    assert.equal((await up(Buffer.from('this is not a picture at all, honestly'), 'image/jpeg')).status, 415);
    const truncated = (await pngOf()).subarray(0, 120);
    assert.equal((await up(truncated)).status, 422, 'damaged image');
    const gif = await sharp({ create: { width: 300, height: 300, channels: 3, background: '#000' } }).gif().toBuffer();
    assert.equal((await up(gif, 'image/png')).status, 415, 'GIF not accepted');
    assert.equal((await up(await pngOf(50, 50))).status, 422, 'too small');
    assert.equal(await declaredTooLarge(s, url, cookie), 413, 'over 15 MB');
    assert.equal((await s.request('POST', '/api/admin/products/no-such-product/photos', { body: await pngOf(), cookie, headers: { 'Content-Type': 'image/png' } })).status, 404);

    let list = (await (await s.request('GET', url, { cookie })).json()).photos;
    assert.deepEqual(list.map((p) => [p.slug, p.main, p.ready]), [['berry-besties', true, true], ['berry-besties-2', false, true]]);
    assert.match(list[0].thumb, /^\/images\/products\/sm\/berry-besties\.webp\?v=/);
    const firstOriginal = fs.readFileSync(path.join(s.photosDir, 'berry-besties.png'));

    // Reorder: the second photo becomes the main one.
    assert.equal((await s.request('POST', `${url}/order`, { body: { order: ['berry-besties'] }, cookie })).status, 409, 'must list every photo');
    assert.equal((await s.request('POST', `${url}/order`, { body: { order: ['berry-besties', '../../evil'] }, cookie })).status, 409);
    const re = await s.request('POST', `${url}/order`, { body: { order: ['berry-besties-2', 'berry-besties'] }, cookie });
    assert.equal(re.status, 200);
    assert.ok(fs.existsSync(path.join(s.photosDir, 'berry-besties.jpg')));
    assert.deepEqual(fs.readFileSync(path.join(s.photosDir, 'berry-besties-2.png')), firstOriginal);
    assert.equal((await sharp(path.join(publicDir, 'images', 'products', 'berry-besties.webp')).metadata()).width, 600, 'WebP files moved with their originals');

    // Delete: removes the original and every generated size; the next photo moves up.
    assert.equal((await s.request('DELETE', `${url}/..%2F..%2Fdata`, { cookie })).status, 404);
    const d = await s.request('DELETE', `${url}/berry-besties`, { cookie });
    assert.equal(d.status, 200);
    list = (await d.json()).photos;
    assert.deepEqual(list.map((p) => p.slug), ['berry-besties']);
    assert.deepEqual(fs.readdirSync(s.photosDir).filter((f) => f !== 'gallery'), ['berry-besties.png']);
    for (const sub of ['', 'md', 'sm']) {
      assert.deepEqual(fs.readdirSync(path.join(publicDir, 'images', 'products', sub)).filter((f) => f.endsWith('.webp')), ['berry-besties.webp']);
    }

    // The shop shows the photo.
    await new Promise((r) => { setTimeout(r, 3100); });
    const pub = await (await s.request('GET', '/api/catalog')).json();
    assert.equal(pub.products.find((x) => x.id === 'berry-besties').images.length, 1);

    const events = s.app.db.raw.prepare('SELECT event FROM admin_audit').all().map((e) => e.event);
    for (const e of ['photo_upload', 'photo_reorder', 'photo_delete']) assert.ok(events.includes(e), e);
  } finally {
    await s.stop();
    fs.rmSync(publicDir, { recursive: true, force: true });
  }
});

test('newsletter list and CSV download (spreadsheet formulas neutralised)', async () => {
  assert.equal(csvCell('a@b.com'), '"a@b.com"');
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  for (const c of ['+1', '-1', '@SUM(A1)', '\tx', '\rx']) assert.ok(csvCell(c).startsWith('"\''), JSON.stringify(c));

  const s = await startApp();
  try {
    s.app.db.addSubscriber('asha@example.com');
    s.app.db.addSubscriber('=cmd|"/c calc"!A1@evil.com');
    const cookie = await signIn(s);
    const list = await (await s.request('GET', '/api/admin/subscribers', { cookie })).json();
    assert.equal(list.count, 2);
    const csv = await s.request('GET', '/api/admin/subscribers.csv', { cookie });
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type'), /^text\/csv/);
    assert.match(csv.headers.get('content-disposition'), /^attachment; filename="bunayi-newsletter-\d{4}-\d{2}-\d{2}\.csv"$/);
    assert.equal(csv.headers.get('cache-control'), 'no-store');
    const text = await csv.text();
    assert.match(text, /"'=cmd\|""\/c calc""!A1@evil\.com"/);
    assert.match(text, /"asha@example\.com"/);
    assert.ok(!/(^|,)=/m.test(text.replace(/^﻿/, '')), 'no cell starts with =');
  } finally { await s.stop(); }
});

test('the /admin page: no-index, security headers, robots.txt, no caching', async () => {
  const s = await startApp();
  try {
    const r = await s.request('GET', '/admin');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/html/);
    assert.match(r.headers.get('x-robots-tag'), /noindex/);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    const html = await r.text();
    assert.match(html, /<meta name="robots" content="noindex, nofollow">/);
    assert.ok(!/<script>|<script(?![^>]*\bsrc=)[^>]*>/.test(html), 'no inline scripts');
    assert.ok(!/\sstyle=/.test(html), 'no inline styles');
    assert.equal((await s.request('GET', '/admin/')).status, 200);
    const missing = await s.request('GET', '/admin/secret-page');
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get('x-robots-tag'), /noindex/);
    assert.equal((await s.request('GET', '/admin/admin.js')).status, 200);
    assert.match(await (await s.request('GET', '/robots.txt')).text(), /^Disallow: \/admin$/m);
    // The admin script never puts server text into HTML.
    const js = fs.readFileSync(path.join(ROOT, 'public', 'admin', 'admin.js'), 'utf8');
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(js.replace(/^\/\/.*$/gm, '')));
  } finally { await s.stop(); }
});

test('code entry is paused for everyone after 10 wrong codes from the admin account', async () => {
  const s = await startApp();
  try {
    const bad = code() === '123456' ? '654321' : '123456';
    // A stranger's wrong codes are never counted, so they cannot pause the owner's sign-in.
    const stranger = await login(s, s.google.sign({ email: 'asha@example.com', sub: '1000000000001' }));
    for (let i = 0; i < 4; i += 1) await s.request('POST', '/api/admin/verify-code', { body: { code: bad }, cookie: stranger.cookie });
    // Two rounds of 5 wrong codes with the real admin Google account.
    for (let round = 0; round < 2; round += 1) {
      const { cookie } = await login(s);
      for (let i = 0; i < 5; i += 1) await s.request('POST', '/api/admin/verify-code', { body: { code: bad }, cookie });
    }
    assert.equal(s.app.db.raw.prepare("SELECT COUNT(*) n FROM admin_audit WHERE event = 'sign_in_paused'").get().n, 1);
    // Now even a fresh sign-in with the RIGHT code is refused.
    const { cookie } = await login(s);
    const v = await s.request('POST', '/api/admin/verify-code', { body: { code: code() }, cookie });
    assert.equal(v.status, 429);
    assert.equal((await v.json()).error.code, 'ADMIN_PAUSED');
    assert.equal((await s.request('GET', '/api/admin/orders', { cookie: s.cookieFrom(v, cookie) })).status, 401);
  } finally { await s.stop(); }
});

test('missing admin settings are only named to the computer the site runs on', async () => {
  const local = await startApp({ admin: false });
  try {
    const st = await (await local.request('GET', '/api/admin/status')).json();
    assert.ok(st.missing.includes('ADMIN_EMAIL'));
  } finally { await local.stop(); }
  // On the live site (production mode, or behind a proxy) the names stay private.
  for (const config of [{ trustProxy: true }, { isProd: true }]) {
    const live = await startApp({ admin: false, config });
    try {
      const st = await (await live.request('GET', '/api/admin/status')).json();
      assert.equal(st.configured, false);
      assert.deepEqual(st.missing, [], JSON.stringify(config));
      assert.equal(st.googleClientId, '');
    } finally { await live.stop(); }
  }
});
