// Run with: npm test
// Starts real server instances on temporary ports with a temporary data folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createApp } = await import('../server/server.js');
const { validateDetails, priceCart, normalisePhone, cleanText } = await import('../public/js/shared/rules.js');
const { TEST_REDIS_URL, testRedisPrefix, waitForRedis } = await import('./helpers.js');
const quiet = { info() {}, warn() {}, error() {} };

const DETAILS = { name: 'Asha Rao', email: 'Asha@Example.com', phone: '+91 98765 43210', line1: '12 Lake View Road', line2: '', city: 'Pune', state: 'Maharashtra', pincode: '411001', notes: '' };

async function start({ pricesFinal = true, razorpay = null, allowOrderRequests = false, fetchImpl, mutate } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunayi-test-'));
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'catalog.json'), 'utf8'));
  catalog.store.pricesFinal = pricesFinal;
  catalog.store.shipping = { flatFee: 60, freeAbove: 500 };
  mutate?.(catalog);
  fs.writeFileSync(path.join(dataDir, 'catalog.json'), JSON.stringify(catalog));
  const config = {
    dataDir, catalogFile: path.join(dataDir, 'catalog.json'), dbFile: path.join(dataDir, 'test.db'), razorpay, allowOrderRequests,
    publicOrigin: '', isProd: false, trustProxy: false, redisUrl: TEST_REDIS_URL, redisPrefix: testRedisPrefix(),
    // Never the real shop's settings: no real emails, payments switch on, default stock hold.
    mail: null, emailsEnabled: true, paymentsEnabled: true, stockHoldMinutes: 15,
  };
  const app = createApp({ log: quiet, fetch: fetchImpl, config, mailer: null });
  await waitForRedis(app, config);
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (url, body, headers = {}) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const stop = () => new Promise((r) => { app.server.closeAllConnections(); app.server.close(r); })
    .then(() => app.closeRedis())
    .then(() => { try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* harmless */ } });
  return { app, base, post, stop };
}

const order = (over = {}) => ({ items: [{ id: 'berry-besties', variantId: '', qty: 2 }], details: DETAILS, expectedTotal: 2 * 199 + 60, idempotencyKey: crypto.randomUUID(), ...over });

test('validation rules', () => {
  assert.equal(normalisePhone('098765 43210'), '9876543210');
  assert.equal(normalisePhone('12345'), null);
  assert.equal(cleanText('  a\u0000b‮  c '), 'a b c');
  const ok = validateDetails(DETAILS);
  assert.equal(ok.ok, true);
  assert.equal(ok.values.email, 'asha@example.com');
  assert.equal(ok.values.phone, '9876543210');
  const bad = validateDetails({ ...DETAILS, name: '<script>alert(1)</script>', pincode: '0123', state: 'Atlantis', email: 'nope' });
  assert.deepEqual(Object.keys(bad.errors).sort(), ['email', 'name', 'pincode', 'state']);
  assert.equal(validateDetails(null).ok, false);
  assert.equal(validateDetails({ ...DETAILS, name: { toString: () => 'x' } }).ok, false);
});

test('cart pricing never trusts the client', () => {
  const products = new Map([['a', { id: 'a', name: 'A', subtitle: '', price: 100, inStock: true, variants: [] }], ['v', { id: 'v', name: 'V', subtitle: '', price: 50, inStock: true, variants: [{ id: 'red', label: 'Red' }] }], ['out', { id: 'out', name: 'O', subtitle: '', price: 10, inStock: false, variants: [] }]]);
  assert.equal(priceCart([{ id: 'a', qty: 2, price: 1, unitPrice: 1 }], products, 10).subtotal, 200);
  assert.equal(priceCart([{ id: 'a', qty: 6 }, { id: 'a', qty: 6 }], products, 10).ok, false, 'split lines cannot beat the limit');
  for (const items of [[], null, [{ id: 'a', qty: 0 }], [{ id: 'a', qty: -1 }], [{ id: 'a', qty: 1.5 }], [{ id: 'a', qty: '2' }], [{ id: 'nope', qty: 1 }], [{ id: 'out', qty: 1 }], [{ id: 'v', qty: 1 }], [{ id: 'v', variantId: 'blue', qty: 1 }], [{ id: 'a', variantId: 'red', qty: 1 }], [{ id: '__proto__', qty: 1 }]]) {
    assert.equal(priceCart(items, products, 10).ok, false, JSON.stringify(items));
  }
  assert.equal(priceCart([{ id: 'v', variantId: 'red', qty: 1 }], products, 10).lines[0].variantLabel, 'Red');
});

test('security headers, static files and path traversal', async () => {
  const s = await start();
  try {
    const home = await fetch(s.base + '/');
    assert.equal(home.status, 200);
    const csp = home.headers.get('content-security-policy');
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(home.headers.get('x-frame-options'), 'DENY');

    assert.equal((await fetch(s.base + '/shop')).status, 200);
    for (const page of ['/keychains', '/floral-collection', '/cute-characters', '/custom-orders']) {
      const r = await fetch(s.base + page);
      assert.equal(r.status, 200, page);
      assert.equal(r.headers.get('x-robots-tag'), null, `${page} can be found by search engines`);
    }
    assert.equal((await fetch(s.base + '/keychains-extra')).status, 404);
    assert.equal((await fetch(s.base + '/custom-orders/extra')).status, 404);
    assert.equal((await fetch(s.base + '/product/berry-besties')).status, 200);
    assert.equal((await fetch(s.base + '/no-such-page')).status, 404);
    assert.equal((await fetch(s.base + '/js/app.js')).status, 200);
    assert.equal((await fetch(s.base + '/api/nope')).status, 404);

    // None of these may ever return a file from outside /public.
    const attacks = ['/../package.json', '/..%2f..%2fpackage.json', '/%2e%2e/%2e%2e/.env', '/js/..%5c..%5cpackage.json', '/.env', '/js/../../data/catalog.json',
      '/..%252f..%252fpackage.json', '/js/app.js%00.png', '/js/app.js::$DATA', '//etc/passwd', '/data/bunayi.db', '/server/server.js', '/%c0%ae%c0%ae/package.json', '/js/app.js.'];
    for (const p of attacks) {
      const res = await new Promise((resolve, reject) => {
        // Raw request so the client does not normalise the path first.
        import('node:http').then(({ default: http }) => {
          const u = new URL(s.base);
          const req = http.request({ host: u.hostname, port: u.port, path: p, method: 'GET' }, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => resolve({ status: r.statusCode, body: b })); });
          req.on('error', reject); req.end();
        });
      });
      assert.ok([400, 404].includes(res.status), `${p} -> ${res.status}`);
      assert.doesNotMatch(res.body, /"name": "bunayi-baby"|"scripts"|RAZORPAY_|createApp|CREATE TABLE/, `${p} leaked a file`);
    }
    assert.equal((await fetch(s.base + '/', { method: 'POST' })).status, 405);
  } finally { await s.stop(); }
});

test('catalogue hides nothing sensitive and checkout is off by default', async () => {
  const s = await start({ pricesFinal: false, allowOrderRequests: true });
  try {
    const cat = await (await fetch(s.base + '/api/catalog')).json();
    assert.equal(cat.products.length, 12);
    assert.deepEqual(cat.checkout, { mode: 'disabled', reason: 'PRICES_NOT_FINAL' });
    assert.doesNotMatch(JSON.stringify(cat), /secret/i);
    const res = await s.post('/api/orders', order());
    assert.equal(res.status, 503, 'no orders while prices are placeholders');
  } finally { await s.stop(); }

  const s2 = await start({ pricesFinal: true });
  try {
    assert.equal((await s2.post('/api/orders', order())).status, 503, 'no orders without a gateway or opt-in');
  } finally { await s2.stop(); }
});

test('order requests: validation, tampering and transport guards', async () => {
  const s = await start({ allowOrderRequests: true });
  try {
    // Tampered totals / prices / quantities are rejected.
    assert.equal((await s.post('/api/orders', order({ expectedTotal: 1 }))).status, 409);
    assert.equal((await s.post('/api/orders', order({ items: [{ id: 'berry-besties', variantId: '', qty: 2, price: 1 }], expectedTotal: 2 + 60 }))).status, 409);
    assert.equal((await s.post('/api/orders', order({ items: [{ id: 'berry-besties', variantId: '', qty: -2 }] }))).status, 422);
    assert.equal((await s.post('/api/orders', order({ items: [{ id: 'berry-besties', variantId: '', qty: 999 }] }))).status, 422);
    assert.equal((await s.post('/api/orders', order({ items: [{ id: 'flutter-friends', variantId: '', qty: 1 }], expectedTotal: 259 }))).status, 422, 'variant required');
    const badDetails = await s.post('/api/orders', order({ details: { ...DETAILS, phone: '123', name: '<img src=x onerror=alert(1)>' } }));
    assert.equal(badDetails.status, 422);
    assert.deepEqual(Object.keys((await badDetails.json()).error.fields).sort(), ['name', 'phone']);

    // Transport-level guards.
    assert.equal((await s.post('/api/orders', order(), { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await s.post('/api/orders', '{not json')).status, 400);
    assert.equal((await s.post('/api/orders', '[1,2]')).status, 400);
    assert.equal((await s.post('/api/orders', order(), { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await s.post('/api/orders', order({ details: { ...DETAILS, notes: 'x'.repeat(40000) } }))).status, 413);
    assert.equal(s.app.db.listOrders().length, 0, 'none of the bad requests created an order');
  } finally { await s.stop(); }
});

test('order requests: totals, idempotency, privacy, tracking', async () => {
  const s = await start({ allowOrderRequests: true });
  try {
    // A good order: free shipping above the threshold, totals computed by the server.
    const body = order({ items: [{ id: 'berry-besties', variantId: '', qty: 2 }, { id: 'flutter-friends', variantId: 'pink', qty: 1 }], expectedTotal: 597 });
    const res = await s.post('/api/orders', body);
    assert.equal(res.status, 201);
    const created = await res.json();
    assert.match(created.ref, /^BB-[2-9A-HJ-NP-Z]{8}$/);
    assert.equal(created.status, 'requested');
    assert.equal(created.razorpay, undefined);

    // Retrying the same submission does not create a second order.
    const retry = await (await s.post('/api/orders', body)).json();
    assert.equal(retry.ref, created.ref);
    assert.equal(s.app.db.listOrders().length, 1);
    assert.equal((await s.post('/api/orders', { ...body, items: [{ id: 'berry-besties', variantId: '', qty: 3 }], expectedTotal: 597 })).status, 409, 'same key, different bag');

    // Order page: needs the secret token; shows no full address / phone / full email.
    const view = await (await fetch(`${s.base}/api/orders/${retry.token}`)).json();
    assert.equal(view.total, 597);
    assert.equal(view.shipping, 0);
    assert.equal(view.items[1].variantLabel, 'Pink');
    assert.doesNotMatch(JSON.stringify(view), /9876543210|Lake View|asha@example\.com/);
    // A retry gets its own link and the first one keeps working (the browser may have kept either answer).
    assert.equal((await fetch(`${s.base}/api/orders/${created.token}`)).status, 200, 'the first link still works after a retry');
    const links = s.app.db.raw.prepare('SELECT token_hash FROM order_links WHERE order_id = ?').all(s.app.db.byRef(created.ref).id);
    assert.ok(links.length >= 1 && links.every((l) => /^[0-9a-f]{64}$/.test(l.token_hash) && l.token_hash !== retry.token), 'only hashes are stored');
    assert.equal((await fetch(`${s.base}/api/orders/${'A'.repeat(43)}`)).status, 404);

    // The database stores only a hash of the token.
    const row = s.app.db.byRef(created.ref);
    assert.notEqual(row.token_hash, retry.token);
    assert.equal(row.email, 'asha@example.com');

    // Tracking needs BOTH the order number and the matching email.
    assert.equal((await s.post('/api/orders/lookup', { ref: created.ref, email: 'asha@example.com' })).status, 200);
    assert.equal((await s.post('/api/orders/lookup', { ref: created.ref, email: 'other@example.com' })).status, 404);
    assert.equal((await s.post('/api/orders/lookup', { ref: "BB-' OR 1=1 --", email: 'asha@example.com' })).status, 404);

    // Newsletter: same reply for new and repeat sign-ups; junk rejected.
    assert.equal((await s.post('/api/newsletter', { email: 'hi@example.com' })).status, 200);
    assert.equal((await s.post('/api/newsletter', { email: 'hi@example.com' })).status, 200);
    assert.equal((await s.post('/api/newsletter', { email: 'nope' })).status, 422);
    assert.equal(s.app.db.listSubscribers().length, 1);
  } finally { await s.stop(); }
});

test('rate limiting stops order-number guessing', async () => {
  const s = await start({ allowOrderRequests: true });
  try {
    const codes = [];
    for (let i = 0; i < 10; i += 1) codes.push((await s.post('/api/orders/lookup', { ref: 'BB-22222222', email: 'a@example.com' })).status);
    assert.deepEqual(codes.slice(0, 8), Array(8).fill(404));
    assert.equal(codes[9], 429);
  } finally { await s.stop(); }
});

test('razorpay: order amount, signature checks and webhook', async () => {
  const cfg = { keyId: 'rzp_test_abcdef123456', keySecret: 'test-key-secret', webhookSecret: 'test-webhook-secret', live: false };
  const calls = [];
  const fetchImpl = async (url, init) => {
    const sent = JSON.parse(init.body);
    calls.push({ url, sent, auth: init.headers.Authorization });
    return new Response(JSON.stringify({ id: `order_Test${String(calls.length).padStart(6, '0')}`, amount: sent.amount, currency: 'INR' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const s = await start({ razorpay: cfg, fetchImpl });
  const sign = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
  try {
    const cat = await (await fetch(s.base + '/api/catalog')).json();
    assert.deepEqual(cat.checkout, { mode: 'razorpay', keyId: cfg.keyId });
    assert.doesNotMatch(JSON.stringify(cat), /test-key-secret|test-webhook-secret/);

    const body = order();
    const created = await (await s.post('/api/orders', body)).json();
    assert.equal(created.status, 'pending_payment');
    assert.equal(created.razorpay.amount, (2 * 199 + 60) * 100, 'amount sent to Razorpay is the server total in paise');
    assert.equal(calls[0].sent.amount, 45800);
    assert.equal(calls[0].sent.receipt, created.ref);
    await s.post('/api/orders', body);
    assert.equal(calls.length, 1, 'retry reuses the Razorpay order');

    const verify = (o) => s.post('/api/payments/razorpay/verify', o);
    const good = { token: (await (await s.post('/api/orders', body)).json()).token, razorpay_order_id: created.razorpay.orderId, razorpay_payment_id: 'pay_Test000001' };

    // Forged, wrong-secret and replayed-from-another-order signatures all fail.
    assert.equal((await verify({ ...good, razorpay_signature: 'a'.repeat(64) })).status, 400);
    assert.equal((await verify({ ...good, razorpay_signature: sign('wrong', `${good.razorpay_order_id}|${good.razorpay_payment_id}`) })).status, 400);
    assert.equal((await verify({ ...good, razorpay_order_id: 'order_Other000001', razorpay_signature: sign(cfg.keySecret, 'order_Other000001|pay_Test000001') })).status, 400);
    assert.equal(s.app.db.byRef(created.ref).status, 'pending_payment');

    const ok = await verify({ ...good, razorpay_signature: sign(cfg.keySecret, `${good.razorpay_order_id}|${good.razorpay_payment_id}`) });
    assert.equal(ok.status, 200);
    assert.equal(s.app.db.byRef(created.ref).status, 'paid');

    // Webhook: second order paid via webhook only; wrong amount and bad signature are ignored.
    const second = await (await s.post('/api/orders', order())).json();
    const hook = (payload, secret = cfg.webhookSecret) => {
      const raw = JSON.stringify(payload);
      return fetch(s.base + '/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': sign(secret, raw) }, body: raw });
    };
    const event = (amount) => ({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_Test000002', order_id: second.razorpay.orderId, status: 'captured', currency: 'INR', amount } } } });
    assert.equal((await hook(event(45800), 'wrong-secret')).status, 400);
    assert.equal((await hook(event(100))).status, 200);
    assert.equal(s.app.db.byRef(second.ref).status, 'pending_payment', 'underpayment does not mark the order paid');
    assert.equal((await hook(event(45800))).status, 200);
    assert.equal(s.app.db.byRef(second.ref).status, 'paid');
  } finally { await s.stop(); }
});

test('gateway failure never produces a paid or confirmed order', async () => {
  const cfg = { keyId: 'rzp_test_abcdef123456', keySecret: 'k', webhookSecret: '', live: false };
  const s = await start({ razorpay: cfg, fetchImpl: async () => new Response('nope', { status: 500 }) });
  try {
    const res = await s.post('/api/orders', order());
    assert.equal(res.status, 502);
    assert.equal(s.app.db.listOrders()[0].status, 'pending_payment');
    assert.equal((await fetch(s.base + '/api/webhooks/razorpay', { method: 'POST', body: '{}' })).status, 503);
  } finally { await s.stop(); }
});

test('page is compressed and embedded catalogue data cannot break out of its tag', async () => {
  const s = await start({ mutate: (c) => { c.products[0].description = 'Sweet </script><script>alert(1)</script> berry'; } });
  try {
    const res = await fetch(s.base + '/', { headers: { 'Accept-Encoding': 'br' } });
    assert.equal(res.headers.get('content-encoding'), 'br');
    const page = await res.text();
    assert.match(page, /id="boot-data"/);
    assert.doesNotMatch(page, /<script>alert\(1\)/);
    assert.equal(page.split('</script>').length - 1, 2, 'only the two real script tags are closed');
    const data = JSON.parse(/id="boot-data">(.*?)<\/script>/s.exec(page)[1]);
    assert.equal(data.products[0].description, 'Sweet </script><script>alert(1)</script> berry');
    const again = await fetch(s.base + '/', { headers: { 'If-None-Match': res.headers.get('etag') } });
    assert.equal(again.status, 304);
    assert.equal((await fetch(s.base + '/api/catalog', { headers: { 'Accept-Encoding': 'gzip' } })).headers.get('content-encoding'), 'gzip');
    assert.match((await fetch(s.base + '/fonts/dm-sans.woff2?v=1')).headers.get('cache-control'), /immutable/);
  } finally { await s.stop(); }
});

test('photos are converted to resized WebP files', async () => {
  const { optimisePhotos, slugify } = await import('../server/lib/images.js');
  const sharp = (await import('sharp')).default;
  assert.equal(slugify('Berry Besties (2).JPG'), 'berry-besties-2');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bunayi-photos-'));
  const publicDir = path.join(root, 'public');
  fs.mkdirSync(path.join(root, 'photos', 'gallery'), { recursive: true });
  await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#d96868' } }).jpeg().toFile(path.join(root, 'photos', 'Berry Besties.JPG'));
  await sharp({ create: { width: 400, height: 400, channels: 3, background: '#b9c9a8' } }).png().toFile(path.join(root, 'photos', 'gallery', 'studio.png'));
  fs.writeFileSync(path.join(root, 'photos', 'broken.jpg'), 'not an image');

  const first = await optimisePhotos({ root, publicDir, log: quiet });
  assert.equal(first.converted, 4);
  assert.equal(first.failed.length, 1, 'a broken file is reported, not fatal');
  const large = await sharp(path.join(publicDir, 'images', 'products', 'berry-besties.webp')).metadata();
  const small = await sharp(path.join(publicDir, 'images', 'products', 'sm', 'berry-besties.webp')).metadata();
  const gallery = await sharp(path.join(publicDir, 'images', 'gallery', 'studio.webp')).metadata();
  assert.deepEqual([large.format, large.width, small.format, small.width], ['webp', 1200, 'webp', 480]);
  assert.equal(gallery.width, 400, 'small photos are never enlarged');
  assert.ok(fs.existsSync(path.join(root, 'photos', 'Berry Besties.JPG')), 'original is kept');
  const second = await optimisePhotos({ root, publicDir, log: quiet });
  assert.equal(second.converted, 0, 'unchanged photos are not converted again');
});

test('custom-order reviews in catalog.json are checked and reach the shop as plain text', async () => {
  const { parseCatalog } = await import('../server/lib/catalog.js');
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'catalog.json'), 'utf8'));
  const ok = parseCatalog({ ...base, customReviews: [{ name: ' Meera K. ', text: 'My name keychain is perfect!', piece: 'Name keychain' }, { name: 'Ravi', text: '<b>Lovely</b>' }] });
  assert.deepEqual(ok.customReviews, [
    { name: 'Meera K.', text: 'My name keychain is perfect!', piece: 'Name keychain' },
    { name: 'Ravi', text: '<b>Lovely</b>', piece: '' }, // stored as text; the page escapes it when drawing
  ]);
  for (const bad of ['nope', [null], [{ name: 'A' }], [{ name: '', text: 'x' }], [{ name: 'A', text: 'x'.repeat(601) }], [{ name: 'A', text: 'x', piece: 5 }], Array(51).fill({ name: 'A', text: 'x' })]) {
    assert.throws(() => parseCatalog({ ...base, customReviews: bad }), /customReviews/, JSON.stringify(bad).slice(0, 60));
  }

  const s = await start({ mutate: (c) => { c.customReviews = [{ name: 'Meera K.', text: 'So pretty', piece: 'Name keychain' }]; } });
  try {
    const cat = await (await fetch(s.base + '/api/catalog')).json();
    assert.deepEqual(cat.customReviews, [{ name: 'Meera K.', text: 'So pretty', piece: 'Name keychain' }]);
  } finally { await s.stop(); }
});

test('custom-order example photos: converted from photos/custom and listed in the catalogue', async () => {
  const { optimisePhotos } = await import('../server/lib/images.js');
  const { createCatalog } = await import('../server/lib/catalog.js');
  const sharp = (await import('sharp')).default;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bunayi-custom-'));
  try {
    const publicDir = path.join(root, 'public');
    fs.mkdirSync(path.join(root, 'photos', 'custom'), { recursive: true });
    await sharp({ create: { width: 2400, height: 1800, channels: 3, background: '#e8b4b8' } }).png().toFile(path.join(root, 'photos', 'custom', 'Name Keychain.PNG'));
    const r = await optimisePhotos({ root, publicDir, log: quiet });
    assert.equal(r.failed.length, 0);
    const out = await sharp(path.join(publicDir, 'images', 'custom', 'name-keychain.webp')).metadata();
    assert.deepEqual([out.format, out.width], ['webp', 800]);
    // Only plain image names are listed; anything else in the folder is ignored.
    fs.writeFileSync(path.join(publicDir, 'images', 'custom', 'notes.txt'), 'x');
    fs.writeFileSync(path.join(publicDir, 'images', 'custom', 'odd;name.webp'), 'x');
    const catalogFile = path.join(root, 'catalog.json');
    fs.copyFileSync(path.join(ROOT, 'data', 'catalog.json'), catalogFile);
    const pub = createCatalog({ catalogFile, publicDir, log: quiet }).toPublic({});
    assert.equal(pub.custom.length, 1);
    assert.match(pub.custom[0], /^\/images\/custom\/name-keychain\.webp\?v=[a-z0-9]+$/);
    assert.deepEqual(pub.gallery, []);
    assert.deepEqual(pub.customReviews, [], 'no customReviews in the file = an empty list');
  } finally { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* harmless */ } }
});
