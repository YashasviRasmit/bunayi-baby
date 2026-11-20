// Running the shop: log files, problem alerts, automatic backups, health checks, visitor statistics,
// search-engine tags, the bundler and the photo watcher. Every test uses temporary folders only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, startApp, ADMIN_TOTP_SECRET, totp } from './helpers.js';
import { createFileLog, createAlerts, createBackupSchedule, newestBackupAt } from '../server/lib/ops.js';
import { createAnalytics, cleanSource, istDay } from '../server/lib/analytics.js';
import { pageMeta, sitemapXml, robotsTxt } from '../server/lib/seo.js';
import { openDb } from '../server/lib/db.js';
import { backupShop } from '../server/tools/backup.js';
import { buildAssets } from '../server/lib/assets.js';
import { watchPhotos } from '../server/lib/images.js';

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `bunayi-${name}-`));
const cleanup = (d) => { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Windows may hold a file */ } };
const silent = { info() {}, warn() {}, error() {}, log() {} };

test('log files: one per day, old ones removed, errors remembered and reported', async () => {
  const dir = tmp('logs');
  let at = new Date('2026-11-01T10:00:00Z');
  const heard = [];
  const log = createFileLog({ dir, keepDays: 3, base: silent, now: () => at });
  log.onError((m) => heard.push(m));
  try {
    for (let d = 1; d <= 5; d += 1) {
      at = new Date(`2026-11-0${d}T10:00:00Z`);
      log.info(`hello day ${d}`);
      log.warn('a warning');
      await new Promise((r) => setTimeout(r, 30)); // let the day's file finish opening (real days are hours apart)
    }
    log.error('[orders] something broke:', new Error('disk full\n    at somewhere (file.js:1:1)'));
    await log.close();
    assert.deepEqual(fs.readdirSync(dir).sort(), ['2026-11-03.log', '2026-11-04.log', '2026-11-05.log'], 'only the newest 3 days are kept');
    const today = fs.readFileSync(path.join(dir, '2026-11-05.log'), 'utf8');
    assert.match(today, /^2026-11-05T10:00:00\.000Z INFO  hello day 5$/m);
    assert.match(today, /ERROR \[orders\] something broke: Error: disk full/);
    assert.match(today, /at somewhere/, 'the file keeps the full error for the owner');
    assert.deepEqual(log.recentErrors().map((e) => e.message), ['[orders] something broke: disk full'], 'the Dashboard gets the first line only');
    assert.equal(log.errorsSince(3_600_000), 1);
    assert.deepEqual(heard, ['[orders] something broke: disk full']);
  } finally { cleanup(dir); }

  // With no folder (LOG_KEEP_DAYS=0) it only prints.
  const consoleOnly = createFileLog({ dir: null, base: silent });
  consoleOnly.error('x');
  assert.equal(consoleOnly.recentErrors().length, 1);
});

test('problem alerts: at most one email an hour, later problems held and sent together', async () => {
  let t = Date.parse('2026-11-01T10:00:00Z');
  const sent = [];
  const alerts = createAlerts({ send: async (m) => { sent.push(m); }, from: 'Shop <s@example.com>', to: 'owner@gmail.com', log: silent, now: () => t });
  assert.equal(alerts.enabled, true);
  alerts.notify('first problem');
  await new Promise((r) => setImmediate(r));
  alerts.notify('second problem');
  alerts.notify('third problem');
  await alerts.flushDue();
  assert.equal(sent.length, 1, 'held back within the hour');
  assert.equal(sent[0].to, 'owner@gmail.com');
  assert.equal(sent[0].subject, 'Bunayi Baby: a problem on the shop');
  assert.match(sent[0].text, /first problem/);
  t += 61 * 60_000;
  await alerts.flushDue();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].subject, 'Bunayi Baby: 2 problems on the shop');
  assert.match(sent[1].text, /second problem[\s\S]*third problem/);
  // A failing mail service never throws into the shop.
  const broken = createAlerts({ send: async () => { throw new Error('no network'); }, to: 'o@example.com', log: silent });
  broken.notify('x');
  await broken.flush();
  // Without the email settings, alerts are off.
  assert.equal(createAlerts({ send: null, to: 'o@example.com' }).notify('x'), false);
});

test('automatic backups: made when due, skipped when recent, failures logged and alerted', () => {
  const dir = tmp('autobackup');
  try {
    const dbFile = path.join(dir, 'bunayi.db');
    const db = openDb(dbFile);
    db.addSubscriber('a@example.com');
    db.close();
    const toDir = path.join(dir, 'backups');
    let t = Date.parse('2026-11-15T09:00:00Z');
    const logged = [];
    const log = { info: (m) => logged.push(`info ${m}`), warn() {}, error: (m) => logged.push(`error ${m}`) };
    const notes = [];
    const alerts = { notify: (m) => notes.push(m) };
    const schedule = createBackupSchedule({ everyHours: 24, dir: toDir, log, alerts, now: () => t, backup: () => backupShop({ dbFile, catalogFile: null, toDir, now: new Date(t) }) });
    assert.equal(schedule.lastBackupAt(), null);
    assert.ok(schedule.runIfDue(), 'no backup yet: one is made');
    assert.equal(newestBackupAt(toDir), t - (t % 1000));
    t += 23 * 3_600_000;
    assert.equal(schedule.runIfDue(), null, 'not due yet');
    t += 2 * 3_600_000;
    assert.ok(schedule.runIfDue(), 'due again after 24 hours');
    assert.equal(fs.readdirSync(toDir).filter((f) => f.endsWith('.db')).length, 2);
    assert.ok(logged.some((l) => l.startsWith('info [backup] automatic backup made')));

    const failing = createBackupSchedule({ everyHours: 1, dir: path.join(dir, 'empty'), log, alerts, backup: () => { throw new Error('disk is full'); } });
    assert.equal(failing.runIfDue(), null);
    assert.equal(failing.lastError(), 'disk is full');
    assert.ok(logged.some((l) => l.startsWith('error [backup] automatic backup FAILED: disk is full')));
    assert.deepEqual(notes, ['The automatic backup failed: disk is full']);
    assert.equal(createBackupSchedule({ everyHours: 0, dir: toDir, backup: () => { throw new Error('never'); } }).runIfDue(), null, '0 = off');
  } finally { cleanup(dir); }
});

test('visitor statistics: daily totals only, each visitor counted once a day, no ids stored', () => {
  const dir = tmp('analytics');
  try {
    const db = openDb(path.join(dir, 'a.db'));
    let t = Date.parse('2026-11-20T06:00:00Z'); // 11:30 in India
    const a = createAnalytics(db.raw, { now: () => t, log: silent });
    const A = 'visitorAAAAAAAAAAAAAAAA';
    const B = 'visitorBBBBBBBBBBBBBBBB';
    a.record(A, '/', 'instagram.com');
    a.record(A, '/', 'instagram.com'); // same page again (a "still here" ping): not another view
    a.record(A, '/product/berry-besties');
    a.record(B, '/', '');
    a.record('bad id', '/');
    let s = a.summary(30);
    assert.deepEqual([s.visitors, s.views], [2, 3]);
    assert.deepEqual(s.sources, [{ source: 'instagram.com', visits: 1 }]);
    assert.deepEqual(s.pages.map((p) => [p.page, p.views]), [['/', 2], ['/product/berry-besties', 1]]);
    assert.deepEqual(s.series, [{ day: '2026-11-20', visitors: 2, views: 3 }]);
    // Next Indian day: everyone counts again.
    t = Date.parse('2026-11-20T19:00:00Z'); // 00:30 on the 21st in India
    a.record(A, '/');
    s = a.summary(30);
    assert.deepEqual(s.series.map((r) => [r.day, r.visitors]), [['2026-11-20', 2], ['2026-11-21', 1]]);
    assert.equal(istDay(t), '2026-11-21');
    a.stop();
    // Nothing that identifies a visitor is in the database file.
    db.close();
    const bytes = fs.readFileSync(path.join(dir, 'a.db')).toString('latin1');
    assert.ok(!bytes.includes('visitorAAAA') && !bytes.includes('visitorBBBB'));
  } finally { cleanup(dir); }

  assert.equal(cleanSource('https://l.instagram.com/?u=x'), 'instagram.com');
  assert.equal(cleanSource('https://www.google.com/search?q=crochet'), 'google.com');
  assert.equal(cleanSource('WhatsApp'), 'whatsapp');
  assert.equal(cleanSource('https://shop.example/x', 'shop.example'), '', 'our own site is not a source');
  for (const bad of ['', 'javascript:alert(1)', '<script>', 'a'.repeat(400), null, 'has space.com']) assert.equal(cleanSource(bad), '', String(bad));
});

test('search engines: page titles, canonical links, product data, sitemap and robots.txt', () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'catalog.json'), 'utf8'));
  const products = catalog.products.map((p) => ({ ...p, images: [`/images/products/${p.id}.webp`] }));
  const tricky = { ...products[0], id: 'tricky', name: 'Quote " & <b>bold</b>', description: 'Ends a script? </script><script>alert(1)</script>' };
  const pub = { store: { ...catalog.store, pricesFinal: true }, products: [...products, tricky], heroIds: [products[0].id] };
  const origin = 'https://shop.example';

  const p = pageMeta({ pathname: `/product/${products[0].id}`, catalog: pub, origin });
  assert.equal(p.title, `${products[0].name} · ${products[0].subtitle} · Bunayi Baby`);
  assert.equal(p.type, 'product');
  assert.ok(p.head.includes(`<link rel="canonical" href="${origin}/product/${products[0].id}">`));
  assert.ok(p.head.includes(`<meta property="og:image" content="${origin}/images/products/${products[0].id}.webp">`));
  const ld = JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/.exec(p.head)[1]);
  assert.deepEqual([ld['@type'], ld.offers.priceCurrency, ld.offers.price], ['Product', 'INR', String(products[0].price)]);

  // Sample prices are never advertised to Google.
  const preview = pageMeta({ pathname: `/product/${products[0].id}`, catalog: { ...pub, store: { ...pub.store, pricesFinal: false } }, origin });
  assert.equal(JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/.exec(preview.head)[1]).offers, undefined);

  // Text from the catalogue can never break out of the page.
  const t = pageMeta({ pathname: '/product/tricky', catalog: pub, origin });
  assert.ok(!t.title.includes('<b>') && t.title.includes('&quot;') && t.title.includes('&lt;b&gt;'));
  assert.ok(!t.head.includes('</script><script>alert'), 'the description cannot close the data block');

  assert.equal(pageMeta({ pathname: '/custom-orders', catalog: pub, origin }).title, 'Custom Orders · Bunayi Baby');
  const notFound = pageMeta({ pathname: '/product/nope', catalog: pub, origin });
  assert.equal(notFound.title, 'Page not found · Bunayi Baby');
  assert.ok(!notFound.head.includes('canonical'));
  assert.ok(!pageMeta({ pathname: '/checkout', catalog: pub, origin }).head.includes('canonical'), 'private pages have no canonical link');
  assert.ok(!pageMeta({ pathname: '/', catalog: pub, origin: '' }).head.includes('canonical'), 'no live address: no absolute links');

  const xml = sitemapXml({ catalog: pub, origin });
  assert.ok(xml.includes(`<loc>${origin}/</loc>`) && xml.includes(`<loc>${origin}/keychains</loc>`) && xml.includes(`<loc>${origin}/product/${products[0].id}</loc>`));
  assert.ok(!xml.includes('/checkout') && !xml.includes('/account'));
  assert.equal(robotsTxt('User-agent: *\nDisallow: /api/\n', origin), `User-agent: *\nDisallow: /api/\n\nSitemap: ${origin}/sitemap.xml\n`);
  assert.equal(robotsTxt('User-agent: *\n', ''), 'User-agent: *\n');
});

test('the running site: page tags, sitemap, health check, Dashboard health and visitors', async () => {
  const s = await startApp({ config: { publicOrigin: 'https://shop.example' } });
  try {
    const page = await (await s.request('GET', '/product/berry-besties')).text();
    assert.match(page, /<title>Berry Besties · [^<]+ · Bunayi Baby<\/title>/);
    assert.ok(page.includes('<link rel="canonical" href="https://shop.example/product/berry-besties">'));
    const home = await (await s.request('GET', '/')).text();
    assert.ok(home.includes('<title>Bunayi Baby · Handmade Crochet Treasures</title>'));
    const orderPage = await (await s.request('GET', `/order/${'x'.repeat(43)}`)).text();
    assert.ok(orderPage.includes('<title>Your order · Bunayi Baby</title>') && !orderPage.includes('canonical'), 'private order pages: own title, no canonical link');
    assert.ok(!orderPage.includes('x'.repeat(43)), 'the secret link is not copied into the page');
    const missing = await s.request('GET', '/no-such-page');
    assert.equal(missing.status, 404);
    assert.ok((await missing.text()).includes('<title>Page not found · Bunayi Baby</title>'));

    const sitemap = await s.request('GET', '/sitemap.xml');
    assert.equal(sitemap.status, 200);
    assert.match(sitemap.headers.get('content-type'), /application\/xml/);
    assert.ok((await sitemap.text()).includes('<loc>https://shop.example/product/berry-besties</loc>'));
    assert.ok((await (await s.request('GET', '/robots.txt')).text()).includes('Sitemap: https://shop.example/sitemap.xml'));

    const health = await s.request('GET', '/healthz');
    assert.deepEqual([health.status, await health.text()], [200, 'ok']);

    // Visitors are counted from pings and shown on the Dashboard.
    for (const [visitor, page] of [['visitorAAAAAAAAAAAAAAAA', '/'], ['visitorAAAAAAAAAAAAAAAA', '/shop'], ['visitorBBBBBBBBBBBBBBBB', '/']]) {
      await s.request('POST', '/api/account/ping', { body: { visitor, page, source: 'https://l.instagram.com/x' } });
    }
    const login = await s.request('POST', '/api/admin/login', { body: { credential: s.google.signAdmin() } });
    let cookie = s.cookieFrom(login);
    cookie = s.cookieFrom(await s.request('POST', '/api/admin/verify-code', { body: { code: totp(ADMIN_TOTP_SECRET) }, cookie }), cookie);
    const insights = await (await s.request('GET', '/api/admin/insights?days=7', { cookie })).json();
    assert.deepEqual([insights.traffic.visitors, insights.traffic.views], [2, 3]);
    assert.deepEqual(insights.traffic.sources, [{ source: 'instagram.com', visits: 2 }]);
    assert.ok(insights.traffic.pages.some((p) => p.page === '/shop' && p.label === 'Shop'));

    const report = await (await s.request('GET', '/api/admin/health', { cookie })).json();
    assert.equal(report.ok, true);
    assert.equal(typeof report.backups.everyHours, 'number');
    assert.ok(!JSON.stringify(report).match(/secret|password|totp|smtp_pass/i), 'never shows secrets');
    assert.equal((await s.request('GET', '/api/admin/health')).status, 401, 'admins only');

    // A broken database makes the health check fail, so an uptime monitor notices.
    s.app.db.raw.close();
    const down = await s.request('GET', '/healthz');
    assert.equal(down.status, 503);
  } finally { await s.stop().catch(() => {}); }

  // Without the live address there is no sitemap (it needs absolute links).
  const local = await startApp();
  try { assert.equal((await local.request('GET', '/sitemap.xml')).status, 404); } finally { await local.stop(); }
});

test('bundler: minified, content-hashed files and old bundles tidied away', async () => {
  const dir = tmp('assets');
  try {
    for (const sub of ['js', 'css', 'admin']) fs.cpSync(path.join(ROOT, 'public', sub), path.join(dir, sub), { recursive: true });
    const first = await buildAssets({ publicDir: dir, log: silent });
    assert.match(first.js, /^\/dist\/app-[A-Z0-9]+\.js$/);
    assert.match(first.css, /^\/dist\/styles-[A-Z0-9]+\.css$/);
    assert.match(first.adminJs, /^\/dist\/admin-[A-Z0-9]+\.js$/);
    const js = fs.readFileSync(path.join(dir, first.js), 'utf8');
    const sources = fs.readdirSync(path.join(dir, 'js')).filter((f) => f.endsWith('.js')).reduce((n, f) => n + fs.statSync(path.join(dir, 'js', f)).size, 0);
    assert.ok(js.length < sources * 0.8, `the bundle (${js.length} bytes) is much smaller than its sources (${sources} bytes)`);
    assert.ok(!js.includes('\n  //'), 'comments removed');
    // A change gives a new name, and the old bundle is removed.
    fs.appendFileSync(path.join(dir, 'css', 'styles.css'), '\n.test-only-rule{color:red}\n');
    const second = await buildAssets({ publicDir: dir, log: silent });
    assert.notEqual(second.css, first.css);
    assert.ok(!fs.existsSync(path.join(dir, first.css)));
    assert.equal(second.js, first.js, 'unchanged code keeps its name (browsers keep their cached copy)');
    // A broken source file: the site falls back to the plain files instead of failing.
    fs.writeFileSync(path.join(dir, 'js', 'app.js'), 'this is not javascript {');
    const errors = [];
    assert.equal(await buildAssets({ publicDir: dir, log: { ...silent, error: (m) => errors.push(m) } }), null);
    assert.match(errors[0], /build\] failed/);
  } finally { cleanup(dir); }
});

test('photo watcher: converts photos already in the folder when the site starts', async () => {
  const dir = tmp('watch');
  try {
    const sharp = (await import('sharp')).default;
    fs.mkdirSync(path.join(dir, 'photos'), { recursive: true });
    await sharp({ create: { width: 900, height: 900, channels: 3, background: '#f4d8d5' } }).jpeg().toFile(path.join(dir, 'photos', 'Sunny Side.jpg'));
    await watchPhotos({ root: dir, publicDir: path.join(dir, 'public'), log: silent });
    assert.ok(fs.existsSync(path.join(dir, 'public', 'images', 'products', 'sunny-side.webp')));
    assert.ok(fs.existsSync(path.join(dir, 'public', 'images', 'products', 'sm', 'sunny-side.webp')));
    assert.ok(fs.existsSync(path.join(dir, 'photos', 'gallery')) && fs.existsSync(path.join(dir, 'photos', 'custom')), 'its folders are created');
  } finally { cleanup(dir); }
});
