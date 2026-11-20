// npm run loadtest - how the shop copes with a crowd (e.g. a post going viral).
// Starts a THROWAWAY copy of the shop (temporary data folder; the real data, photos and settings are
// never touched) and measures page views, photo downloads, live-visitor pings and a checkout rush.
//
//   npm run loadtest                       10,000 page views, 150 connections at a time
//   npm run loadtest -- --requests 2000 --concurrency 100
//
// Windows accepts only about 200 brand-new connections at once, so keep --concurrency under that here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? Number(process.argv[i + 1]) : fallback; };
const TOTAL = arg('requests', 10000);
const CONCURRENCY = arg('concurrency', 150);
if (!Number.isInteger(TOTAL) || TOTAL < 1 || !Number.isInteger(CONCURRENCY) || CONCURRENCY < 1) {
  console.error('Usage: npm run loadtest -- --requests 10000 --concurrency 150');
  process.exit(1);
}

const { createApp } = await import('../server.js');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunayi-load-'));
const catalog = JSON.parse(fs.readFileSync(path.join(root, 'data', 'catalog.json'), 'utf8'));
catalog.store.pricesFinal = true;
catalog.store.shipping = { flatFee: 60, freeAbove: 500 };
for (const p of catalog.products) { p.price = 199; p.inStock = true; }
fs.writeFileSync(path.join(dataDir, 'catalog.json'), JSON.stringify(catalog));
const quiet = { info() {}, warn() {}, error() {} };
const app = createApp({ log: quiet, mailer: null, config: {
  dataDir, catalogFile: path.join(dataDir, 'catalog.json'), dbFile: path.join(dataDir, 'load.db'),
  razorpay: null, allowOrderRequests: true, publicOrigin: '', isProd: false, trustProxy: true,
  redisUrl: '', mail: null, paymentsEnabled: true, emailsEnabled: true, stockHoldMinutes: 15, backupEveryHours: 0, logKeepDays: 0,
} });
await new Promise((r) => app.server.listen({ port: 0, host: '127.0.0.1', backlog: 2048 }, r));
const port = app.server.address().port;
const origin = `http://127.0.0.1:${port}`;
const agent = new http.Agent({ keepAlive: true, maxSockets: CONCURRENCY });

function hit(method, url, { body, headers = {} } = {}) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const req = http.request({ host: '127.0.0.1', port, method, path: url, agent, headers: { 'Accept-Encoding': 'br', ...headers, ...(body ? { 'Content-Type': 'application/json', Origin: origin } : {}) } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, ms: performance.now() - t0 }));
    });
    req.on('error', (e) => resolve({ status: `error:${e.code}`, ms: performance.now() - t0 }));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function run(label, total, make) {
  const results = [];
  let next = 0;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, async () => {
    while (next < total) { const i = next++; results.push(await make(i)); }
  }));
  const secs = (performance.now() - t0) / 1000;
  const ms = results.map((r) => r.ms).sort((a, b) => a - b);
  const pct = (p) => ms[Math.min(ms.length - 1, Math.floor(ms.length * p))].toFixed(0);
  const codes = {};
  for (const r of results) codes[r.status] = (codes[r.status] || 0) + 1;
  console.log(`${label.padEnd(44)} ${String(Math.round(total / secs)).padStart(6)}/s   typical ${pct(0.5).padStart(4)} ms   slowest 1% ${pct(0.99).padStart(5)} ms   ${JSON.stringify(codes)}`);
}

// Each simulated visitor has its own internet address (as behind a CDN with TRUST_PROXY=true).
const ip = (i) => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
const D = { name: "Asha O'Brien", email: 'asha@example.com', phone: '9876543210', line1: '12 Lake View Road', line2: '', city: 'Pune', state: 'Maharashtra', pincode: '411001', notes: '' };
const stockForRush = Math.max(1, Math.round(TOTAL / 200));

console.log(`Load test: ${TOTAL} requests per step, ${CONCURRENCY} connections at a time (throwaway copy, port ${port})\n`);
await run('Home page', TOTAL, (i) => hit('GET', '/', { headers: { 'X-Forwarded-For': ip(i) } }));
await run('Product page', Math.ceil(TOTAL / 2), (i) => hit('GET', '/product/berry-besties', { headers: { 'X-Forwarded-For': ip(i) } }));
await run('Product photo', Math.ceil(TOTAL / 2), (i) => hit('GET', '/images/products/berry-besties.webp', { headers: { 'X-Forwarded-For': ip(i) } }));
await run('Live-visitor pings', TOTAL, (i) => hit('POST', '/api/account/ping', { body: { visitor: crypto.randomUUID().replace(/-/g, ''), page: '/' }, headers: { 'X-Forwarded-For': ip(i) } }));
app.stock.set('berry-besties', stockForRush);
const buyers = Math.ceil(TOTAL / 5);
await run(`Checkout rush (${buyers} buyers, ${stockForRush} in stock)`, buyers, (i) => hit('POST', '/api/orders', {
  body: { items: [{ id: 'berry-besties', variantId: '', qty: 1 }], details: D, expectedTotal: 259, idempotencyKey: crypto.randomUUID() },
  headers: { 'X-Forwarded-For': ip(i) },
}));
const saved = app.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get().n;
const left = app.stock.get('berry-besties');
console.log(`\nOrders saved: ${saved} of ${stockForRush} in stock, ${left} left -> ${saved === stockForRush && left === 0 ? 'correct (nothing oversold)' : 'WRONG'}`);
console.log(`Memory used: ${Math.round(process.memoryUsage().rss / 1e6)} MB`);

agent.destroy();
await new Promise((r) => { app.server.closeAllConnections(); app.server.close(r); });
fs.rmSync(dataDir, { recursive: true, force: true });
process.exitCode = saved === stockForRush && left === 0 ? 0 : 1;
