// The payment on/off switch, stock counts ("two people buy the last item") and order emails.
// Every server here uses temporary folders, a fake Razorpay and a fake mail service.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, TEST_REDIS_URL, testRedisPrefix, waitForRedis } from './helpers.js';
import { createApp } from '../server/server.js';
import { readSwitch } from '../server/lib/config.js';
import { buildInvoicePdf, pdfSafe, rupees } from '../server/lib/invoice.js';
import { buildEmail } from '../server/lib/mail.js';

const quiet = { info() {}, warn() {}, error() {} };
const DETAILS = { name: 'Asha Rao', email: 'Asha@Example.com', phone: '+91 98765 43210', line1: '12 Lake View Road', line2: '', city: 'Pune', state: 'Maharashtra', pincode: '411001', notes: '' };
const RZP = { keyId: 'rzp_test_abcdef123456', keySecret: 'test-key-secret', webhookSecret: 'test-webhook-secret', live: false };
const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');

/** A fake Razorpay "create order" API. */
function fakeRazorpay() {
  let n = 0;
  return async (url, init) => {
    n += 1;
    return new Response(JSON.stringify({ id: `order_Fake${String(n).padStart(6, '0')}`, amount: JSON.parse(init.body).amount, currency: 'INR' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
}

async function start({ razorpay = null, allowOrderRequests = false, fetchImpl, mailer = null, now, config: extra = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunayi-shop-'));
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'catalog.json'), 'utf8'));
  catalog.store.pricesFinal = true;
  catalog.store.shipping = { flatFee: 60, freeAbove: 500 };
  for (const p of catalog.products) { p.price = 199; p.inStock = true; }
  fs.writeFileSync(path.join(dataDir, 'catalog.json'), JSON.stringify(catalog));
  const config = {
    dataDir, catalogFile: path.join(dataDir, 'catalog.json'), dbFile: path.join(dataDir, 'test.db'), razorpay, allowOrderRequests,
    publicOrigin: '', isProd: false, trustProxy: false, redisUrl: TEST_REDIS_URL, redisPrefix: testRedisPrefix(),
    // Never the real shop's settings: no real emails, payments switch on, default stock hold.
    mail: null, emailsEnabled: true, paymentsEnabled: true, stockHoldMinutes: 15,
    ...extra,
  };
  const app = createApp({ log: quiet, fetch: fetchImpl, config, mailer, now });
  await waitForRedis(app, config);
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (url, body, headers = {}) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const stop = () => new Promise((r) => { app.server.closeAllConnections(); app.server.close(r); })
    .then(() => app.closeRedis())
    .then(() => { try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* harmless */ } });
  return { app, base, post, stop };
}

/** An order for `qty` of each product id, with the total the shop would show (199 each, shipping 60 under 500). */
function orderFor(ids, qty = 1) {
  const subtotal = ids.length * qty * 199;
  return { items: ids.map((id) => ({ id, variantId: '', qty })), details: DETAILS, expectedTotal: subtotal + (subtotal >= 500 ? 0 : 60), idempotencyKey: crypto.randomUUID() };
}
const payBody = (created, payId = 'pay_Fake000001') => ({
  token: created.token, razorpay_order_id: created.razorpay.orderId, razorpay_payment_id: payId,
  razorpay_signature: hmac(RZP.keySecret, `${created.razorpay.orderId}|${payId}`),
});

test('PAYMENTS_ENABLED switch: off stops new online payments without removing the keys', async () => {
  assert.deepEqual(['on', 'TRUE', '1', 'yes', 'off', 'False', '0', 'no', '', undefined].map((v) => readSwitch('X', v, true)), [true, true, true, true, false, false, false, false, true, true]);
  assert.equal(readSwitch('X', '', false), false);
  assert.throws(() => readSwitch('PAYMENTS_ENABLED', 'maybe', true), /PAYMENTS_ENABLED must be "on" or "off"/);

  const off = await start({ razorpay: RZP, fetchImpl: fakeRazorpay(), config: { paymentsEnabled: false } });
  try {
    const cat = await (await fetch(off.base + '/api/catalog')).json();
    assert.deepEqual(cat.checkout, { mode: 'disabled', reason: 'PAYMENTS_OFF' });
    const r = await off.post('/api/orders', orderFor(['berry-besties']));
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error.code, 'CHECKOUT_DISABLED');
    // A payment that was already in progress can still be checked (bad input here, but not "switched off").
    assert.equal((await off.post('/api/payments/razorpay/verify', {})).status, 400);
  } finally { await off.stop(); }

  // With order requests allowed, the shop falls back to them while payments are off.
  const calls = [];
  const req = await start({ razorpay: RZP, allowOrderRequests: true, config: { paymentsEnabled: false }, fetchImpl: async (...a) => { calls.push(a); return new Response('{}'); } });
  try {
    const created = await (await req.post('/api/orders', orderFor(['berry-besties']))).json();
    assert.deepEqual([created.status, created.mode, created.razorpay], ['requested', 'request', undefined]);
    assert.equal(calls.length, 0, 'Razorpay is never contacted while the switch is off');
  } finally { await req.stop(); }

  // Switch on (the default): online payment as before.
  const on = await start({ razorpay: RZP, fetchImpl: fakeRazorpay() });
  try {
    assert.equal((await (await fetch(on.base + '/api/catalog')).json()).checkout.mode, 'razorpay');
  } finally { await on.stop(); }
});

test('stock: two customers can never both buy the last item', async () => {
  const s = await start({ allowOrderRequests: true });
  try {
    const { stock, db } = s.app;
    stock.set('berry-besties', 1);
    const shown = async (id) => { const p = (await (await fetch(s.base + '/api/catalog')).json()).products.find((x) => x.id === id); return [p.stockLeft, p.inStock]; };
    assert.deepEqual(await shown('berry-besties'), [1, true]);
    assert.deepEqual(await shown('sunny-side'), [undefined, true], 'a product without a count is not limited');

    // Asking for more than is left is refused with the number that is left.
    const tooMany = await s.post('/api/orders', orderFor(['berry-besties'], 2));
    assert.equal(tooMany.status, 409);
    const tooManyBody = (await tooMany.json()).error;
    assert.equal(tooManyBody.code, 'OUT_OF_STOCK');
    assert.match(tooManyBody.message, /Only 1 of Berry Besties is left/);
    assert.equal(stock.get('berry-besties'), 1);

    // Two different customers order the last one at the same moment: exactly one wins.
    const a = orderFor(['berry-besties']);
    const b = orderFor(['berry-besties']);
    const results = await Promise.all([s.post('/api/orders', a), s.post('/api/orders', b)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    const loser = await results.find((r) => r.status === 409).json();
    assert.equal(loser.error.code, 'OUT_OF_STOCK');
    assert.match(loser.error.message, /just sold out/);
    assert.equal(stock.get('berry-besties'), 0);
    assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 1, 'nothing is saved for the customer who was too late');
    assert.equal(db.raw.prepare('SELECT stock_held FROM orders').get().stock_held, 1);

    // The winner sending the same order again (flaky network) does not take stock twice or fail.
    const winner = results[0].status === 201 ? a : b;
    assert.equal((await s.post('/api/orders', winner)).status, 201);
    assert.equal(stock.get('berry-besties'), 0);
    assert.deepEqual(await shown('berry-besties'), [0, false], 'the shop shows it as sold out');

    // All or nothing: if one item in the bag ran out, the other items are not taken either.
    stock.set('sunny-side', 5);
    stock.set('shell-yeah', 0);
    assert.equal((await s.post('/api/orders', orderFor(['sunny-side', 'shell-yeah']))).status, 409);
    assert.equal(stock.get('sunny-side'), 5);

    // Removing the count makes the product unlimited again; bad counts are refused.
    stock.set('berry-besties', null);
    assert.equal(stock.get('berry-besties'), null);
    assert.equal((await s.post('/api/orders', orderFor(['berry-besties'], 2))).status, 201);
    for (const bad of [-1, 1.5, '3', 100001]) assert.throws(() => stock.set('sunny-side', bad), RangeError, String(bad));
  } finally { await s.stop(); }
});

test('stock: 20 customers race for 3 items - exactly 3 orders are saved', async () => {
  const s = await start({ allowOrderRequests: true });
  try {
    s.app.stock.set('little-blooms', 3);
    const results = await Promise.all(Array.from({ length: 20 }, () => s.post('/api/orders', orderFor(['little-blooms']), { 'X-Test': '1' })));
    const codes = results.map((r) => r.status);
    assert.equal(codes.filter((c) => c === 201).length, 3);
    assert.ok(codes.every((c) => c === 201 || c === 409 || c === 429), codes.join(','));
    assert.equal(s.app.stock.get('little-blooms'), 0);
    assert.equal(s.app.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 3);
  } finally { await s.stop(); }
});

test('stock: an unpaid order gives its items back after the hold, and a late payment is handled', async () => {
  let t = Date.now();
  const s = await start({ razorpay: RZP, fetchImpl: fakeRazorpay(), now: () => t });
  try {
    const { stock, db } = s.app;
    const held = (ref) => db.raw.prepare('SELECT stock_held FROM orders WHERE ref = ?').get(ref).stock_held;
    stock.set('berry-besties', 1);

    // A starts paying and holds the last one; B is told it is sold out.
    const a = await (await s.post('/api/orders', orderFor(['berry-besties']))).json();
    assert.equal(a.status, 'pending_payment');
    assert.equal(stock.get('berry-besties'), 0);
    assert.equal((await s.post('/api/orders', orderFor(['berry-besties']))).status, 409);

    // 14 minutes later the hold is still there; after 15 it is gone and B can buy.
    t += 14 * 60_000;
    assert.equal(stock.releaseExpired(), 0);
    t += 2 * 60_000;
    const b = await (await s.post('/api/orders', orderFor(['berry-besties']))).json();
    assert.equal(b.status, 'pending_payment');
    assert.deepEqual([held(a.ref), held(b.ref), stock.get('berry-besties')], [0, 1, 0]);

    // A pays late, after B took the item: the payment still counts, and the order is flagged for the owner.
    assert.equal((await s.post('/api/payments/razorpay/verify', payBody(a))).status, 200);
    assert.equal(db.byRef(a.ref).status, 'paid');
    assert.deepEqual([held(a.ref), stock.get('berry-besties')], [2, 0], 'the count never goes below zero');

    // A late payment when the item is still free simply takes it again.
    stock.set('sunny-side', 1);
    const c = await (await s.post('/api/orders', orderFor(['sunny-side']))).json();
    t += 16 * 60_000;
    assert.equal(held(b.ref), 0, 'B ran out of time too (noticed when C ordered)');
    assert.equal(stock.releaseExpired(), 1, 'C ran out of time');
    assert.equal(stock.get('sunny-side'), 1);
    assert.equal((await s.post('/api/payments/razorpay/verify', payBody(c, 'pay_Fake000002'))).status, 200);
    assert.deepEqual([held(c.ref), stock.get('sunny-side')], [1, 0]);
    // A paid order keeps its items for good.
    t += 60 * 60_000;
    assert.equal(stock.releaseExpired(), 0);
    assert.equal(stock.get('sunny-side'), 0);
  } finally { await s.stop(); }
});

test('order emails: one confirmation per paid order, retried when the mail service is down', async () => {
  let t = Date.now();
  const sent = [];
  let failing = false;
  const mailer = async (m) => { if (failing) throw new Error('mail service is down'); sent.push(m); };
  const s = await start({ razorpay: RZP, fetchImpl: fakeRazorpay(), mailer, now: () => t });
  try {
    const { mail, db } = s.app;
    assert.equal(mail.enabled, true);
    const created = await (await s.post('/api/orders', orderFor(['berry-besties'], 2))).json();
    await mail.drain();
    assert.equal(sent.length, 0, 'nothing is sent before the payment');

    // Paid in the browser AND reported by the webhook: still exactly one email.
    assert.equal((await s.post('/api/payments/razorpay/verify', payBody(created))).status, 200);
    const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_Fake000001', order_id: created.razorpay.orderId, status: 'captured', currency: 'INR', amount: 45800 } } } });
    assert.equal((await fetch(s.base + '/api/webhooks/razorpay', { method: 'POST', headers: { 'X-Razorpay-Signature': hmac(RZP.webhookSecret, raw) }, body: raw })).status, 200);
    await mail.drain();
    assert.equal(sent.length, 1);
    const m = sent[0];
    assert.equal(m.to, 'asha@example.com');
    assert.equal(m.subject, `Order ${created.ref} confirmed`);
    assert.match(m.text, /Hi Asha,/);
    assert.match(m.text, /2 x Berry Besties - Rs\. 398/);
    assert.match(m.text, /Total: Rs\. 458/);
    assert.match(m.html, /Rs\. 458/);
    assert.equal(m.attachments, undefined, 'the confirmation has no attachment');
    assert.ok(!JSON.stringify(m).includes(created.token), 'the private order link is never emailed');

    // Mail service down: the payment still succeeds, the email waits and is retried later.
    failing = true;
    const second = await (await s.post('/api/orders', orderFor(['berry-besties']))).json();
    assert.equal((await s.post('/api/payments/razorpay/verify', payBody(second, 'pay_Fake000002'))).status, 200);
    await mail.drain();
    assert.equal(db.byRef(second.ref).status, 'paid');
    const waiting = mail.forOrder(db.byRef(second.ref).id);
    assert.deepEqual([waiting[0].kind, waiting[0].sentAt, waiting[0].attempts, waiting[0].error], ['confirmation', '', 1, 'mail service is down']);
    failing = false;
    await mail.drain();
    assert.equal(sent.length, 1, 'not retried before its waiting time is over');
    t += 2 * 60_000;
    await mail.drain();
    assert.equal(sent.length, 2);
    assert.notEqual(mail.forOrder(db.byRef(second.ref).id)[0].sentAt, '');
    await mail.drain();
    assert.equal(sent.length, 2, 'never sent twice');
  } finally { await s.stop(); }

  // With no mail service set up, nothing is queued at all.
  const quietShop = await start({ allowOrderRequests: true });
  try {
    assert.equal(quietShop.app.mail.enabled, false);
    assert.equal((await quietShop.post('/api/orders', orderFor(['berry-besties']))).status, 201);
    assert.equal(quietShop.app.db.raw.prepare('SELECT COUNT(*) AS n FROM email_outbox').get().n, 0);
  } finally { await quietShop.stop(); }
});

test('double tap on Pay: one order, one Razorpay payment, and every answer\'s order link works', async () => {
  let gatewayCalls = 0;
  const slowGateway = async (url, init) => {
    gatewayCalls += 1;
    await new Promise((r) => setTimeout(r, 150)); // Razorpay takes a moment to answer
    return new Response(JSON.stringify({ id: `order_Slow${String(gatewayCalls).padStart(6, '0')}`, amount: JSON.parse(init.body).amount, currency: 'INR' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const s = await start({ razorpay: RZP, fetchImpl: slowGateway });
  try {
    const body = orderFor(['berry-besties']);
    const [a, b] = await Promise.all([s.post('/api/orders', body), s.post('/api/orders', body)]);
    assert.deepEqual([a.status, b.status], [201, 201]);
    const [first, second] = [await a.json(), await b.json()];
    assert.equal(first.ref, second.ref, 'one order');
    assert.equal(first.razorpay.orderId, second.razorpay.orderId, 'one payment');
    assert.equal(gatewayCalls, 1, 'Razorpay was asked once');
    assert.notEqual(first.token, second.token);
    for (const t of [first.token, second.token]) assert.equal((await fetch(`${s.base}/api/orders/${t}`)).status, 200, 'both order links work');
    // Paying with the FIRST answer's link works even though a second answer came later.
    assert.equal((await s.post('/api/payments/razorpay/verify', payBody(first))).status, 200);
    assert.equal(s.app.db.byRef(first.ref).status, 'paid');
    // Tapping again later (bad connection) still returns the same, now paid, order.
    const again = await (await s.post('/api/orders', body)).json();
    assert.deepEqual([again.ref, again.status, again.razorpay], [first.ref, 'paid', undefined]);
  } finally { await s.stop(); }
});

test('real-world details: capital letters in the email, apostrophes in names, many people on one mobile address', async () => {
  const sent = [];
  const s = await start({ allowOrderRequests: true, mailer: async (m) => { sent.push(m); } });
  try {
    for (const name of ["Asha O'Brien", 'Ravi D’Souza', 'Mary-Jane Smith-Jones', 'Dr. K. Iyer', 'अनन्या शर्मा']) {
      const r = await s.post('/api/orders', { ...orderFor(['sunny-side']), details: { ...DETAILS, name, email: '  Asha.Rao@GMAIL.com ' } });
      assert.equal(r.status, 201, name);
      const o = s.app.db.byRef((await r.json()).ref);
      assert.deepEqual([o.name, o.email], [name, 'asha.rao@gmail.com']);
    }
    // Looking the order up later with different capital letters still works.
    const ref = s.app.db.raw.prepare('SELECT ref FROM orders ORDER BY id LIMIT 1').get().ref;
    assert.equal((await s.post('/api/orders/lookup', { ref, email: 'ASHA.RAO@gmail.COM' })).status, 200);
    // The apostrophes survive into the email and the invoice (curly ones become straight in the PDF).
    await s.app.mail.drain();
    assert.ok(sent[0].text.includes("Hi Asha,") && sent[1].text.includes('Hi Ravi,'));
    const pdf = buildInvoicePdf({ order: s.app.db.raw.prepare("SELECT * FROM orders WHERE name LIKE 'Ravi%'").get(), store: { name: 'Bunayi Baby' } }).toString('latin1');
    assert.ok(pdf.includes("(Ravi D'Souza)"));

    // 300 shoppers behind one shared mobile-network address: their live-visitor pings do not use up
    // the allowance for real requests, so browsing and checkout keep working for all of them.
    const shared = { 'Content-Type': 'application/json' };
    for (let batch = 0; batch < 650; batch += 50) { // 50 at a time: Windows refuses big bursts of new local connections
      const pings = await Promise.all(Array.from({ length: 50 }, (_, i) => fetch(`${s.base}/api/account/ping`, { method: 'POST', headers: shared, body: JSON.stringify({ visitor: `visitor-${(batch + i) % 300}-abcdefgh`, page: '/' }) })));
      assert.ok(pings.every((r) => r.status === 204), 'pings are allowed');
    }
    assert.equal((await fetch(`${s.base}/api/catalog`)).status, 200);
    assert.equal((await s.post('/api/orders', orderFor(['shell-yeah']))).status, 201);
  } finally { await s.stop(); }
});

test('order requests cannot be used to flood a stranger with emails (3 per address per hour)', async () => {
  let t = Date.now();
  const sent = [];
  const s = await start({ allowOrderRequests: true, mailer: async (m) => { sent.push(m); }, now: () => t });
  try {
    const victim = (email) => ({ ...orderFor(['berry-besties']), details: { ...DETAILS, email } });
    for (let i = 0; i < 5; i += 1) assert.equal((await s.post('/api/orders', victim('victim@example.com'))).status, 201, 'the order itself is still accepted');
    assert.equal((await s.post('/api/orders', victim('someone.else@example.com'))).status, 201);
    await s.app.mail.drain();
    assert.equal(sent.filter((m) => m.to === 'victim@example.com').length, 3);
    assert.equal(sent.filter((m) => m.to === 'someone.else@example.com').length, 1, 'other customers are not affected');
    // An hour later the address can receive confirmations again.
    t += 61 * 60_000;
    await s.post('/api/orders', victim('victim@example.com'));
    await s.app.mail.drain();
    assert.equal(sent.filter((m) => m.to === 'victim@example.com').length, 4);
  } finally { await s.stop(); }
});

test('invoice PDF and email text: valid file, safe text, nothing from the customer runs as HTML', () => {
  assert.equal(rupees(125000), 'Rs. 1,25,000');
  assert.equal(pdfSafe('  ₹50 “nice” — café (x) नमस्ते\n'), 'Rs. 50 "nice" - café (x) ??????');
  const row = {
    ref: 'BB-AB12CD34', created_at: '2026-11-10T08:00:00Z', mode: 'razorpay', razorpay_payment_id: 'pay_Test000001',
    name: '<img src=x onerror=alert(1)> Rao', email: 'asha@example.com', phone: '9876543210',
    line1: '12 (Lake) View Road', line2: '', city: 'Pune', state: 'Maharashtra', pincode: '411001',
    subtotal: 398, shipping: 60, total: 458,
    items_json: JSON.stringify([{ name: 'Berry <b>Besties</b>', subtitle: 'Keychain', variantLabel: 'Pink', qty: 2, unitPrice: 199, lineTotal: 398 }]),
  };
  const store = { name: 'Bunayi Baby', contactEmail: 'hello@example.com', deliveryNote: '' };
  const body = buildInvoicePdf({ order: row, store }).toString('latin1');
  assert.ok(body.startsWith('%PDF-1.4'));
  assert.ok(body.trimEnd().endsWith('%%EOF'));
  assert.ok(body.includes('(Invoice no. BB-AB12CD34)'));
  assert.ok(body.includes('(Rs. 458)'));
  assert.ok(body.includes('12 \\(Lake\\) View Road'), 'brackets are escaped inside the PDF');
  assert.equal(Number(/startxref\n(\d+)/.exec(body)[1]), body.indexOf('xref\n0 '), 'the index at the end points to the right place');
  // Many items spill onto more pages instead of running off the bottom.
  const many = { ...row, items_json: JSON.stringify(Array.from({ length: 60 }, (_, i) => ({ name: `Item ${i}`, subtitle: 'x', variantLabel: '', qty: 1, unitPrice: 1, lineTotal: 1 }))) };
  assert.ok(Number(/\/Count (\d+)/.exec(buildInvoicePdf({ order: many, store }).toString('latin1'))[1]) > 1);

  const email = buildEmail('invoice', row, { store, from: 'Bunayi Baby <shop@example.com>', publicOrigin: 'https://shop.example' });
  assert.equal(email.subject, 'Your invoice for order BB-AB12CD34');
  assert.equal(email.replyTo, 'hello@example.com');
  assert.deepEqual([email.attachments[0].filename, email.attachments[0].contentType], ['invoice-BB-AB12CD34.pdf', 'application/pdf']);
  assert.equal(email.attachments[0].content.subarray(0, 5).toString(), '%PDF-');
  assert.ok(!email.html.includes('<img') && !email.html.includes('<b>Besties'));
  assert.ok(email.html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(email.html.includes('https://shop.example/account'));
});

test('tests can never send real emails: every test server is created with the mail service replaced', () => {
  for (const file of fs.readdirSync(path.join(ROOT, 'test')).filter((f) => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(ROOT, 'test', file), 'utf8');
    for (const call of src.match(/createApp\(\{[^\n]*/g) || []) {
      assert.match(call, /\bmailer\b/, `${file}: createApp() must pass "mailer" (null = emails off)`);
    }
  }
});
