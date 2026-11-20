import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { config as baseConfig, ROOT, launchProblems } from './lib/config.js';
import { buildAssets } from './lib/assets.js';
import { watchPhotos } from './lib/images.js';
import { createCatalog } from './lib/catalog.js';
import { openDb } from './lib/db.js';
import { createRazorpay } from './lib/razorpay.js';
import { createStock, OutOfStockError } from './lib/stock.js';
import { createMailer, createSmtpSender } from './lib/mail.js';
import { createFileLog, createAlerts, createBackupSchedule } from './lib/ops.js';
import { createAnalytics } from './lib/analytics.js';
import { pageMeta, sitemapXml, robotsTxt } from './lib/seo.js';
import { backupShop } from './tools/backup.js';
import { createRateLimiter, createRedisRateLimiter } from './lib/ratelimit.js';
import { openRedis, isPlainRemoteRedis } from './lib/redis.js';
import { createGoogleVerifier, createSessions, createCookieJar } from './lib/auth.js';
import { createPresence } from './lib/presence.js';
import { createAccountModule } from './routes/account.js';
import { createAdminModule } from './routes/admin.js';
import { priceCart, validateDetails, shippingFor, normaliseEmail, cleanText } from '../public/js/shared/rules.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

// Pages the single-page app knows how to draw. Anything else is a real 404.
const APP_ROUTES = [
  /^\/$/, /^\/shop$/, /^\/product\/[a-z0-9-]{1,60}$/, /^\/wishlist$/, /^\/checkout$/,
  /^\/order\/[A-Za-z0-9_-]{43}$/, /^\/account$/, /^\/our-story$/, /^\/contact$/,
  /^\/shipping$/, /^\/returns$/, /^\/faqs$/, /^\/privacy$/, /^\/terms$/, /^\/custom-orders$/,
  // Category pages - must match CATEGORIES in public/js/lib.js.
  /^\/keychains$/, /^\/floral-collection$/, /^\/cute-characters$/,
];
const PRIVATE_ROUTE = /^\/(order\/|checkout$|account$|wishlist$)/;
const HERO_SIZES = '(min-width: 900px) 24vw, 46vw'; // must match SIZES.hero in public/js/ui.js
const SAFE_PATH = /^\/[\w\-./ ()]*$/;

class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status; this.code = code; this.extra = extra;
  }
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url'); // 256-bit, 43 chars
const REF_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // no 0/O/1/I look-alikes
const newRef = () => 'BB-' + [...crypto.randomBytes(8)].map((b) => REF_ALPHABET[b % 32]).join('');
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function createApp(overrides = {}) {
  const config = { ...baseConfig, ...overrides.config };
  // Log lines go to the console AND to one file per day in <data>/logs (tests pass a quiet logger instead).
  const log = overrides.log || createFileLog({ dir: config.logKeepDays ? config.logDir : null, keepDays: config.logKeepDays });
  const startedAt = Date.now();
  const catalog = createCatalog({ catalogFile: config.catalogFile, publicDir: config.publicDir, log });
  const db = openDb(config.dbFile);
  const razorpay = config.razorpay ? createRazorpay(config.razorpay, overrides.fetch) : null;
  // Stock counts and holds (see server/lib/stock.js). `overrides.now` lets tests move the clock.
  const stock = createStock(db.raw, { holdMinutes: config.stockHoldMinutes ?? 15, log, now: overrides.now });
  // Order emails (see server/lib/mail.js). Off unless SMTP is set up; tests pass their own `mailer`.
  const mailSend = overrides.mailer !== undefined ? overrides.mailer
    : (config.mail && config.emailsEnabled !== false ? createSmtpSender(config.mail) : null);
  const mail = createMailer(db.raw, {
    send: mailSend, from: config.mail?.from || 'Bunayi Baby <orders@example.com>', publicOrigin: config.publicOrigin,
    getStore: () => catalog.get().store, log, now: overrides.now,
  });
  // Problem alerts to the owner (ADMIN_EMAIL), at most one email an hour; every logged error triggers one.
  const alerts = createAlerts({
    send: config.alertEmails !== false ? mailSend : null, from: config.mail?.from || '', to: config.admin?.email || '', log: console, now: overrides.now,
  });
  log.onError?.((message) => alerts.notify(message));
  // Automatic backups (started only when the site is run directly; see the end of this file).
  const backups = createBackupSchedule({
    everyHours: config.backupEveryHours ?? 0, dir: config.backupDir, log, alerts, now: overrides.now,
    backup: () => backupShop({ dbFile: config.dbFile, catalogFile: config.catalogFile, toDir: config.backupDir, keep: config.backupKeep ?? 14 }),
  });
  // Visitor statistics for the Dashboard: daily totals only (see server/lib/analytics.js).
  const analytics = createAnalytics(db.raw, { now: overrides.now, log });
  // Rate limits: in Redis when REDIS_URL is set (shared by every server process, kept across
  // restarts), otherwise in this process's memory. The Redis limiter falls back to memory by itself.
  const memoryHit = createRateLimiter();
  const redis = config.redisUrl ? openRedis({ url: config.redisUrl, log }) : null;
  const hit = redis ? createRedisRateLimiter({ redis, fallback: memoryHit, log, prefix: config.redisPrefix }) : memoryHit;

  // `styleHash` allows exactly one inline <style> block: our own minified stylesheet.
  const buildCsp = (styleHash) => [
    "default-src 'self'",
    "script-src 'self' https://checkout.razorpay.com https://accounts.google.com/gsi/client",
    `style-src 'self' https://accounts.google.com/gsi/style${styleHash ? ` 'sha256-${styleHash}'` : ''}`,
    "font-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self' https://api.razorpay.com https://lumberjack.razorpay.com https://accounts.google.com/gsi/",
    "frame-src https://api.razorpay.com https://checkout.razorpay.com https://accounts.google.com/gsi/",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(config.isProd ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
  let csp = buildCsp('');

  function securityHeaders(res) {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), usb=(), bluetooth=()');
    if (config.isProd) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  // ---------- Compression (Brotli / gzip) ----------
  const packCache = new Map();
  const encodingFor = (req) => {
    const accepted = String(req.headers['accept-encoding'] || '');
    if (/\bbr\b/.test(accepted)) return 'br';
    if (/\bgzip\b/.test(accepted)) return 'gzip';
    return '';
  };
  /** Returns the body in the requested encoding, compressing once and remembering the result. */
  function pack(key, version, getRaw, encoding) {
    let entry = packCache.get(key);
    if (!entry || entry.version !== version) {
      if (packCache.size > 300) packCache.clear();
      entry = { version, raw: getRaw() };
      packCache.set(key, entry);
    }
    if (encoding === 'br' && !entry.br) entry.br = zlib.brotliCompressSync(entry.raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 10, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: entry.raw.length } });
    if (encoding === 'gzip' && !entry.gzip) entry.gzip = zlib.gzipSync(entry.raw, { level: 9 });
    return encoding ? entry[encoding] : entry.raw;
  }

  function sendPacked(req, res, status, { key, version, getRaw, type, etag, cache, extra = {} }) {
    const headers = { 'Content-Type': type, ETag: etag, 'Cache-Control': cache, Vary: 'Accept-Encoding', ...extra };
    if (status === 200 && req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
    const encoding = encodingFor(req);
    const body = pack(key, version, getRaw, encoding);
    if (encoding) headers['Content-Encoding'] = encoding;
    headers['Content-Length'] = body.length;
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  function sendJson(res, status, body, headers = {}) {
    const data = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(data),
      'Cache-Control': 'no-store',
      ...headers,
    });
    res.end(data);
  }

  function sendText(res, status, text, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(text), ...headers });
    res.end(text);
  }

  function clientIp(req) {
    if (config.trustProxy) {
      // The right-most entry is the one added by our own proxy; earlier ones can be forged.
      const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
      // Only a real IP address is accepted: this value becomes part of rate-limit keys (also in
      // Redis), so arbitrary header text must never get in, e.g. when TRUST_PROXY is on by mistake
      // with no proxy in front.
      const last = xff[xff.length - 1];
      if (last && net.isIP(last)) return last;
    }
    return req.socket.remoteAddress || 'unknown';
  }

  /** Throws 429 when this IP is over the limit. ALWAYS `await` it: with Redis the answer is asynchronous. */
  async function limit(req, bucket, max, windowMs) {
    const r = await hit(`${bucket}:${clientIp(req)}`, max, windowMs);
    if (!r.ok) throw new HttpError(429, 'RATE_LIMITED', 'Too many requests. Please wait a little and try again.', { retryAfter: r.retryAfter });
  }

  /** Blocks cross-site form/script posts. Browsers always send Origin on cross-origin POSTs. */
  function checkOrigin(req) {
    const origin = req.headers.origin;
    if (origin === undefined) {
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'BAD_ORIGIN', 'Request not allowed.');
      return;
    }
    const allowed = new Set();
    if (config.publicOrigin) allowed.add(config.publicOrigin);
    if (!config.publicOrigin || !config.isProd) {
      const host = req.headers.host;
      if (host) { allowed.add(`http://${host}`); allowed.add(`https://${host}`); }
    }
    if (!allowed.has(origin)) throw new HttpError(403, 'BAD_ORIGIN', 'Request not allowed.');
  }

  function readBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        return reject(new HttpError(413, 'TOO_LARGE', 'Request is too large.'));
      }
      let size = 0;
      let done = false;
      const chunks = [];
      req.on('data', (chunk) => {
        if (done) return;
        size += chunk.length;
        if (size > maxBytes) { done = true; chunks.length = 0; reject(new HttpError(413, 'TOO_LARGE', 'Request is too large.')); return; }
        chunks.push(chunk);
      });
      req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
      req.on('error', () => { if (!done) { done = true; reject(new HttpError(400, 'BAD_REQUEST', 'Could not read the request.')); } });
    });
  }

  async function readJson(req, maxBytes = 16 * 1024) {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') throw new HttpError(415, 'UNSUPPORTED', 'Send JSON.');
    const raw = await readBody(req, maxBytes);
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'BAD_JSON', 'The request was not valid JSON.'); }
    if (!isObject(body)) throw new HttpError(400, 'BAD_JSON', 'The request was not valid.');
    return body;
  }

  function checkoutInfo() {
    const cat = catalog.get();
    if (!cat.store.pricesFinal) return { mode: 'disabled', reason: 'PRICES_NOT_FINAL' };
    const paymentsOn = config.paymentsEnabled !== false; // the PAYMENTS_ENABLED switch in .env
    if (razorpay && paymentsOn) return { mode: 'razorpay', keyId: razorpay.keyId };
    if (config.allowOrderRequests) return { mode: 'request' };
    return { mode: 'disabled', reason: razorpay && !paymentsOn ? 'PAYMENTS_OFF' : 'NO_GATEWAY' };
  }

  /** The catalogue as visitors see it: counted products also get `stockLeft`, and 0 left means sold out. */
  function publicCatalog() {
    const pub = catalog.toPublic(checkoutInfo());
    const left = stock.all();
    if (left.size) {
      pub.products = pub.products.map((p) => (left.has(p.id) ? { ...p, stockLeft: left.get(p.id), inStock: p.inStock && left.get(p.id) > 0 } : p));
    }
    return pub;
  }

  /** An order has just been paid: settle its stock hold. Never throws (the payment already happened). */
  function afterPaid(order, via) {
    log.info(`[orders] ${order.ref} paid${via ? ` (${via})` : ''}`);
    try { stock.confirmPaid(order.id); } catch (err) { log.error(`[stock] ${order.ref}: ${err.message}`); }
    mail.queue(order.id, 'confirmation');
  }

  /** Is the database answering? (A failing disk or a locked file shows up here.) */
  function databaseOk() {
    try { return db.raw.prepare('SELECT 1 AS ok').get().ok === 1; } catch { return false; }
  }

  /** Details for the admin Dashboard's "Site health" card. Never includes secrets. */
  function health() {
    const lastBackup = backups.lastBackupAt();
    let emailProblems = 0;
    let emailsWaiting = 0;
    try {
      emailProblems = db.raw.prepare('SELECT COUNT(*) AS n FROM email_outbox WHERE sent_at IS NULL AND attempts >= 6').get().n;
      emailsWaiting = db.raw.prepare('SELECT COUNT(*) AS n FROM email_outbox WHERE sent_at IS NULL AND attempts < 6').get().n;
    } catch { /* table missing: no emails yet */ }
    return {
      ok: databaseOk(),
      startedAt: new Date(startedAt).toISOString(),
      uptimeHours: Math.round((Date.now() - startedAt) / 360_000) / 10,
      checkout: checkoutInfo().mode,
      emails: { on: mail.enabled, waiting: emailsWaiting, gaveUp: emailProblems },
      alerts: { on: alerts.enabled },
      backups: {
        everyHours: backups.everyHours,
        last: lastBackup ? new Date(lastBackup).toISOString() : '',
        ageHours: lastBackup ? Math.round((Date.now() - lastBackup) / 360_000) / 10 : null,
        lastError: backups.lastError(),
      },
      errors: { last24h: log.errorsSince ? log.errorsSince(86_400_000) : null, recent: log.recentErrors ? log.recentErrors(10) : [] },
      rateLimits: hit.backend(),
      node: process.version,
    };
  }

  const maskEmail = (e) => e.replace(/^(.).*(@.*)$/, '$1•••$2');
  const publicLines = (o) => JSON.parse(o.items_json).map((l) => ({
    name: l.name, subtitle: l.subtitle, variantLabel: l.variantLabel, qty: l.qty, unitPrice: l.unitPrice, lineTotal: l.lineTotal,
  }));

  // ---------- API handlers ----------

  const gatewayOrders = new Map(); // order id -> Razorpay order being created right now

  async function createOrder(req, res) {
    // Many customers can share one internet address (mobile networks in India often do), so this
    // allows a burst of real orders while still stopping one person from flooding the shop.
    await limit(req, 'order', 30, 10 * 60_000);
    checkOrigin(req);
    const co = checkoutInfo();
    if (co.mode === 'disabled') throw new HttpError(503, 'CHECKOUT_DISABLED', 'Online ordering is not open yet.');

    const body = await readJson(req);
    const idemKey = body.idempotencyKey;
    if (typeof idemKey !== 'string' || !/^[A-Za-z0-9-]{16,64}$/.test(idemKey)) throw new HttpError(400, 'BAD_REQUEST', 'The request was not valid.');

    const cat = catalog.get();
    const priced = priceCart(body.items, cat.productsById, cat.store.maxQtyPerItem);
    if (!priced.ok) throw new HttpError(422, 'CART_INVALID', priced.error);
    const details = validateDetails(body.details);
    if (!details.ok) throw new HttpError(422, 'VALIDATION', 'Please check the highlighted fields.', { fields: details.errors });

    // Totals are computed here, from the server's own catalogue. The browser's numbers are
    // only used to notice that the customer was shown an out-of-date price.
    const shipping = shippingFor(priced.subtotal, cat.store.shipping);
    const total = priced.subtotal + shipping;
    if (body.expectedTotal !== total) throw new HttpError(409, 'PRICE_CHANGED', 'Prices were updated. Please review your bag and try again.');

    const payloadHash = sha256(JSON.stringify([priced.lines.map((l) => [l.key, l.qty, l.unitPrice]), details.values, total]));
    const token = newToken();
    let order = db.byIdem(idemKey);
    if (order) {
      // Same submission retried (e.g. flaky network): reuse the order instead of duplicating it.
      if (order.payload_hash !== payloadHash) throw new HttpError(409, 'IDEMPOTENCY_MISMATCH', 'Your bag changed. Please try again.');
      db.addToken(order.id, sha256(token));
    } else {
      const row = {
        tokenHash: sha256(token), idemKey, payloadHash,
        mode: co.mode, status: co.mode === 'razorpay' ? 'pending_payment' : 'requested',
        lines: priced.lines, subtotal: priced.subtotal, shipping, total, details: details.values,
        customerId: accounts.customerIdFor(req),
      };
      // The items leave stock and the order is saved in ONE transaction, so two customers can never
      // both get the last item: the slower one is told it just sold out, and nothing is saved for them.
      const insert = () => {
        for (let attempt = 0; ; attempt += 1) {
          try { return db.insertOrder({ ...row, ref: newRef() }); } catch (err) {
            if (db.byIdem(idemKey) || attempt >= 3) throw err; // an identical request won the race, or a real error
          }
        }
      };
      try {
        order = stock.reserve(priced.lines, insert);
      } catch (err) {
        if (err instanceof OutOfStockError) {
          const name = cat.productsById.get(err.productId)?.name || 'An item';
          throw new HttpError(409, 'OUT_OF_STOCK', err.left > 0
            ? `Only ${err.left} of ${name} ${err.left === 1 ? 'is' : 'are'} left. Please lower the quantity and try again.`
            : `Sorry, ${name} just sold out. Please remove it from your bag to continue.`, { productId: err.productId, left: err.left });
        }
        const again = db.byIdem(idemKey); // lost a race with an identical request (its stock is already held)
        if (!again) throw err;
        order = again;
        db.addToken(order.id, sha256(token));
      }
    }

    // An order request is not paid for, so its email address is unproven: anyone could type someone
    // else's. At most 3 request confirmations go to one address per hour, so the shop cannot be used
    // to flood a stranger's inbox. (Paid orders always get their confirmation.)
    if (order.status === 'requested') {
      if (mail.recentTo(order.email, 'confirmation', 60) < 3) mail.queue(order.id, 'confirmation'); // once per order, even if retried
      else log.warn(`[email] no confirmation for ${order.ref}: that address already got 3 in the last hour`);
    }
    const out = { ref: order.ref, token, status: order.status, mode: order.mode };
    if (order.mode === 'razorpay' && order.status === 'pending_payment') {
      if (!razorpay) throw new HttpError(503, 'CHECKOUT_DISABLED', 'Online payment is not available right now.');
      let rzpId = db.byRef(order.ref).razorpay_order_id;
      if (!rzpId) {
        // Two copies of the same order arriving together (a double tap) share ONE payment: the second
        // waits for the first instead of asking Razorpay for another order.
        let pending = gatewayOrders.get(order.id);
        if (!pending) {
          pending = razorpay.createOrder({ amountPaise: order.total * 100, receipt: order.ref })
            .then((id) => db.setRazorpayOrder(order.id, id))
            .finally(() => gatewayOrders.delete(order.id));
          gatewayOrders.set(order.id, pending);
        }
        try {
          rzpId = await pending;
        } catch (err) {
          log.error(`[razorpay] ${err.message}`);
          throw new HttpError(502, 'GATEWAY_ERROR', 'We could not reach the payment service. Nothing was charged - please try again.');
        }
      }
      out.razorpay = { keyId: razorpay.keyId, orderId: rzpId, amount: order.total * 100, currency: 'INR' };
    }
    sendJson(res, 201, out);
  }

  async function verifyPayment(req, res) {
    await limit(req, 'verify', 20, 10 * 60_000);
    checkOrigin(req);
    if (!razorpay) throw new HttpError(503, 'CHECKOUT_DISABLED', 'Online payment is not available.');
    const b = await readJson(req, 4096);
    const ok = typeof b.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(b.token)
      && typeof b.razorpay_order_id === 'string' && /^order_[A-Za-z0-9]{6,40}$/.test(b.razorpay_order_id)
      && typeof b.razorpay_payment_id === 'string' && /^pay_[A-Za-z0-9]{6,40}$/.test(b.razorpay_payment_id)
      && typeof b.razorpay_signature === 'string';
    if (!ok) throw new HttpError(400, 'BAD_REQUEST', 'The request was not valid.');
    const order = db.byTokenHash(sha256(b.token));
    if (!order || order.mode !== 'razorpay' || !order.razorpay_order_id || order.razorpay_order_id !== b.razorpay_order_id) {
      throw new HttpError(400, 'PAYMENT_NOT_VERIFIED', 'We could not verify this payment.');
    }
    // Signed with the order id WE stored, so a signature for a different (cheaper) order cannot be replayed.
    if (!razorpay.verifyPayment(order.razorpay_order_id, b.razorpay_payment_id, b.razorpay_signature)) {
      log.warn(`[payments] bad signature for ${order.ref}`);
      throw new HttpError(400, 'PAYMENT_NOT_VERIFIED', 'We could not verify this payment.');
    }
    if (db.markPaid(order.id, b.razorpay_payment_id)) afterPaid(order);
    sendJson(res, 200, { ok: true, status: db.byRef(order.ref).status });
  }

  async function razorpayWebhook(req, res) {
    await limit(req, 'webhook', 300, 60_000);
    if (!razorpay || !razorpay.hasWebhookSecret) throw new HttpError(503, 'WEBHOOK_DISABLED', 'Webhook is not configured.');
    const raw = await readBody(req, 256 * 1024);
    if (!razorpay.verifyWebhook(raw, String(req.headers['x-razorpay-signature'] || ''))) throw new HttpError(400, 'BAD_SIGNATURE', 'Invalid signature.');
    let event;
    try { event = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'BAD_JSON', 'Invalid JSON.'); }
    if (event?.event === 'payment.captured' || event?.event === 'order.paid') {
      const p = event.payload?.payment?.entity;
      const order = p && typeof p.order_id === 'string' ? db.byRazorpayOrder(p.order_id) : null;
      if (order && p.status === 'captured' && p.currency === 'INR' && p.amount === order.total * 100 && typeof p.id === 'string') {
        if (db.markPaid(order.id, p.id)) afterPaid(order, 'webhook');
      } else if (order) {
        log.warn(`[webhook] payment did not match order ${order.ref}`);
      }
    }
    sendJson(res, 200, { ok: true });
  }

  async function getOrder(req, res, token) {
    await limit(req, 'order-view', 60, 60_000);
    const o = db.byTokenHash(sha256(token));
    if (!o) throw new HttpError(404, 'NOT_FOUND', 'Order not found.');
    sendJson(res, 200, {
      ref: o.ref, status: o.status, mode: o.mode, createdAt: o.created_at,
      items: publicLines(o), subtotal: o.subtotal, shipping: o.shipping, total: o.total,
      firstName: o.name.split(' ')[0], email: maskEmail(o.email),
      shipTo: { city: o.city, state: o.state, pincode: o.pincode },
    });
  }

  async function lookupOrder(req, res) {
    await limit(req, 'lookup', 8, 15 * 60_000);
    checkOrigin(req);
    const b = await readJson(req, 2048);
    const ref = cleanText(b.ref).toUpperCase();
    const email = normaliseEmail(b.email);
    const o = /^BB-[2-9A-HJ-NP-Z]{8}$/.test(ref) && email ? db.byRef(ref) : null;
    // Same answer whether the order number or the email is wrong.
    if (!o || o.email !== email) throw new HttpError(404, 'NOT_FOUND', 'We could not find an order with those details.');
    sendJson(res, 200, { ref: o.ref, status: o.status, mode: o.mode, createdAt: o.created_at, total: o.total, items: publicLines(o).map((l) => ({ name: l.name, variantLabel: l.variantLabel, qty: l.qty })) });
  }

  async function subscribe(req, res) {
    await limit(req, 'newsletter', 5, 60 * 60_000);
    checkOrigin(req);
    const b = await readJson(req, 2048);
    const email = normaliseEmail(b.email);
    if (!email) throw new HttpError(422, 'VALIDATION', 'Please enter a valid email address.');
    db.addSubscriber(email); // already-subscribed emails get the same reply (no way to probe the list)
    sendJson(res, 200, { ok: true });
  }

  async function api(req, res, pathname) {
    const route = `${req.method} ${pathname}`;
    // Live-visitor pings have their own limit; they must not use up the allowance for real requests.
    if (route !== 'POST /api/account/ping') await limit(req, 'api', 600, 60_000);
    if (route === 'GET /api/catalog') {
      const data = JSON.stringify(publicCatalog());
      const version = sha256(data);
      return sendPacked(req, res, 200, { key: 'api:catalog', version, getRaw: () => Buffer.from(data), type: 'application/json; charset=utf-8', etag: `"${version.slice(0, 20)}"`, cache: 'no-cache' });
    }
    if (route === 'POST /api/orders') return createOrder(req, res);
    if (route === 'POST /api/orders/lookup') return lookupOrder(req, res);
    if (route === 'POST /api/payments/razorpay/verify') return verifyPayment(req, res);
    if (route === 'POST /api/webhooks/razorpay') return razorpayWebhook(req, res);
    if (route === 'POST /api/newsletter') return subscribe(req, res);
    const m = /^\/api\/orders\/([A-Za-z0-9_-]{43})$/.exec(pathname);
    if (m && req.method === 'GET') return getOrder(req, res, m[1]);
    if (pathname.startsWith('/api/admin/')) {
      // Defence in depth for every admin endpoint (the admin module also checks the session):
      // never answer a request that a browser says came from another site.
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'BAD_ORIGIN', 'Request not allowed.');
      if (req.method !== 'GET' && req.method !== 'HEAD') checkOrigin(req);
      res.setHeader('X-Robots-Tag', 'noindex');
      if (await admin.handleApi(req, res, pathname)) return;
    } else if (pathname.startsWith('/api/account/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') checkOrigin(req);
      if (await accounts.handleApi(req, res, pathname)) return;
    }
    throw new HttpError(404, 'NOT_FOUND', 'Not found.');
  }

  // ---------- Static files + app shell ----------

  const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.svg', '.txt']);
  const FOREVER = 'public, max-age=31536000, immutable';
  let assets = null; // { js, css, cssText } once the minified bundles are built

  function cacheFor(pathname, ext, versioned) {
    if (pathname.startsWith('/dist/')) return FOREVER; // content-hashed names
    if (versioned && (pathname.startsWith('/images/') || pathname.startsWith('/fonts/'))) return FOREVER; // ?v= changes with the file
    if (ext === '.html' || ext === '.js' || ext === '.css') return 'no-cache';
    return 'public, max-age=86400';
  }

  function sendFile(req, res, file, stat, status, pathname, versioned) {
    const ext = path.extname(file).toLowerCase();
    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const cache = cacheFor(pathname, ext, versioned);
    if (COMPRESSIBLE.has(ext) && stat.size < 2 * 1024 * 1024) {
      return sendPacked(req, res, status, { key: file, version: etag, getRaw: () => fs.readFileSync(file), type: MIME[ext], etag, cache });
    }
    const headers = { 'Content-Type': MIME[ext], ETag: etag, 'Cache-Control': cache };
    if (status === 200 && req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
    headers['Content-Length'] = stat.size;
    res.writeHead(status, headers);
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(file);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  /**
   * The app page: points at the minified bundles (when built) and embeds the catalogue as
   * inert JSON so the first screen can draw without waiting for another request.
   */
  const LT = `${String.fromCharCode(92)}u003c`; // "<" as a JSON escape, so the data can never close its <script> tag
  const pages = new Map();
  const attr = (s) => String(s).replace(/[&<>"']/g, '');

  /** <link rel=preload> for the home page's main photo, so it downloads alongside the script. */
  function heroPreload(pub) {
    const hero = pub.products.find((p) => p.id === pub.heroIds[0]);
    const large = hero?.images[0];
    if (!large) return '';
    const small = hero.imagesSmall[0];
    const medium = hero.imagesMedium[0];
    // Phones and tablets (under 900px) do not show the collage, so they skip this download (see .collage in styles.css).
    const media = 'media="(min-width: 900px)"';
    if (small === large) return `<link rel="preload" as="image" href="${attr(large)}" ${media} fetchpriority="high">`;
    const srcset = `${small} 480w, ${medium !== large ? `${medium} 800w, ` : ''}${large} 1200w`;
    return `<link rel="preload" as="image" href="${attr(large)}" imagesrcset="${attr(srcset)}" imagesizes="${HERO_SIZES}" ${media} fetchpriority="high">`;
  }

  function indexPage(indexFile, stat, pathname, known) {
    const isHome = pathname === '/';
    const pub = publicCatalog();
    const data = JSON.stringify(pub).replace(/</g, LT);
    const key = `${stat.mtimeMs}|${assets ? assets.js + assets.css : ''}|${sha256(data)}`;
    // One cached copy per known page (each has its own title and description); unknown pages share one.
    // Private order links all share one copy (their secret part must not become a cache key).
    const slot = !known ? '*not-found*' : pathname.startsWith('/order/') ? '/order/*' : pathname;
    let page = pages.get(slot);
    if (!page || page.key !== key) {
      let source = fs.readFileSync(indexFile, 'utf8');
      if (assets) {
        source = source.replace('/js/app.js', () => assets.js);
        // Inline the stylesheet (allowed by its hash in the CSP): saves a render-blocking request.
        source = assets.cssText
          ? source.replace('<link rel="stylesheet" href="/css/styles.css">', () => `<style>${assets.cssText}</style>`)
          : source.replace('/css/styles.css', () => assets.css);
      }
      const meta = pageMeta({ pathname: known ? pathname : '', catalog: pub, origin: config.publicOrigin });
      source = source
        .replace(/<title>[^<]*<\/title>/, () => `<title>${meta.title}</title>`)
        .replace(/<meta name="description" content="[^"]*">/, () => `<meta name="description" content="${meta.description}">`)
        .replace(/<meta property="og:title" content="[^"]*">/, () => `<meta property="og:title" content="${meta.title}">`)
        .replace(/<meta property="og:description" content="[^"]*">/, () => `<meta property="og:description" content="${meta.description}">`)
        .replace(/<meta property="og:type" content="[^"]*">/, () => `<meta property="og:type" content="${meta.type}">`);
      const boot = `${meta.head}${isHome ? heroPreload(pub) : ''}<script type="application/json" id="boot-data">${data}</script>`;
      const html = Buffer.from(source.replace('<!--BOOT-->', () => boot));
      page = { key, html, etag: `"${sha256(html).slice(0, 20)}"` };
      if (pages.size > 600) pages.clear(); // products come and go: never let this grow without limit
      pages.set(slot, page);
    }
    return { ...page, slot };
  }

  async function serveStatic(req, res, rawPath, versioned) {
    let pathname;
    try { pathname = decodeURIComponent(rawPath); } catch { return sendText(res, 400, 'Bad request'); }
    const indexFile = path.join(config.publicDir, 'index.html');

    // Reject anything that is not a plain path: no "..", dotfiles, backslashes, colons, null bytes.
    const plain = SAFE_PATH.test(pathname) && !pathname.split('/').some((seg) => seg.startsWith('.') || seg.endsWith('.') || seg.endsWith(' '));
    const ext = plain ? path.extname(pathname).toLowerCase() : '';

    if (plain && ext && MIME[ext] && pathname !== '/index.html') {
      const file = path.join(config.publicDir, pathname);
      if (file.startsWith(config.publicDir + path.sep)) {
        const stat = await fs.promises.stat(file).catch(() => null);
        if (stat && stat.isFile()) return sendFile(req, res, file, stat, 200, pathname, versioned);
      }
      return sendText(res, 404, 'Not found');
    }

    const known = plain && (APP_ROUTES.some((re) => re.test(pathname)) || accounts.appRoutes.some((re) => re.test(pathname)));
    const stat = await fs.promises.stat(indexFile);
    const extra = !known || PRIVATE_ROUTE.test(pathname) ? { 'X-Robots-Tag': 'noindex' } : {};
    const p = indexPage(indexFile, stat, pathname, known);
    return sendPacked(req, res, known ? 200 : 404, { key: `page:${p.slot}`, version: p.etag, getRaw: () => p.html, type: MIME['.html'], etag: p.etag, cache: 'no-cache', extra });
  }

  async function handle(req, res) {
    securityHeaders(res);
    const rawUrl = req.url || '/';
    if (!rawUrl.startsWith('/') || rawUrl.length > 2048) return sendText(res, 400, 'Bad request');
    const pathname = rawUrl.split(/[?#]/, 1)[0];
    try {
      if (pathname.startsWith('/api/')) return await api(req, res, pathname);
      // For uptime monitors: 200 "ok" only when the database answers, otherwise 503.
      if (pathname === '/healthz') return databaseOk() ? sendText(res, 200, 'ok', { 'Cache-Control': 'no-store' }) : sendText(res, 503, 'unhealthy', { 'Cache-Control': 'no-store' });
      if ((pathname === '/sitemap.xml' || pathname === '/robots.txt') && (req.method === 'GET' || req.method === 'HEAD')) {
        const body = pathname === '/robots.txt'
          ? robotsTxt(fs.readFileSync(path.join(config.publicDir, 'robots.txt'), 'utf8'), config.publicOrigin)
          : config.publicOrigin ? sitemapXml({ catalog: publicCatalog(), origin: config.publicOrigin }) : null;
        if (body === null) return sendText(res, 404, 'Set PUBLIC_ORIGIN to your live address to get a sitemap.');
        const version = sha256(body);
        return sendPacked(req, res, 200, { key: `seo:${pathname}`, version, getRaw: () => Buffer.from(body), type: pathname === '/robots.txt' ? MIME['.txt'] : 'application/xml; charset=utf-8', etag: `"${version.slice(0, 20)}"`, cache: 'public, max-age=3600' });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
      if ((pathname === '/admin' || pathname.startsWith('/admin/')) && await admin.handlePage(req, res, pathname)) return;
      return await serveStatic(req, res, pathname, /\?v=[a-z0-9]{1,16}$/.test(rawUrl));
    } catch (err) {
      if (res.headersSent) return res.destroy();
      if (err instanceof HttpError) {
        const headers = { Connection: err.status === 413 ? 'close' : 'keep-alive' };
        if (err.extra?.retryAfter) headers['Retry-After'] = String(err.extra.retryAfter);
        return sendJson(res, err.status, { error: { code: err.code, message: err.message, fields: err.extra?.fields } }, headers);
      }
      // Never leak internals to the browser.
      log.error('[server] unexpected error:', err);
      return sendJson(res, 500, { error: { code: 'SERVER_ERROR', message: 'Something went wrong on our side. Please try again.' } });
    }
  }

  // ---------- Customer accounts + admin modules (see server/routes/*.js) ----------
  const sessions = createSessions(db.raw);
  const moduleCtx = Object.freeze({
    config, db, catalog, log, sessions, stock, mail, analytics, health,
    cookies: createCookieJar({ isProd: config.isProd }),
    presence: createPresence(), // live visitors (memory only), see server/lib/presence.js
    verifyGoogle: createGoogleVerifier({ clientId: config.googleClientId, fetchImpl: overrides.fetch }),
    HttpError, readJson, readBody, sendJson, sendText, sendPacked, limit, checkOrigin, clientIp,
    rules: { priceCart, validateDetails, shippingFor, normaliseEmail, cleanText },
    rootDir: ROOT,
    photosDir: overrides.photosDir || path.join(ROOT, 'photos'),
    securityHeaders,
  });
  const accounts = createAccountModule(moduleCtx);
  const admin = createAdminModule(moduleCtx);

  const server = http.createServer(handle);
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 60;
  server.on('close', () => {
    mail.stop();
    analytics.stop(); // saves visitor counts still waiting in memory
    backups.stop();
    try { db.close(); } catch { /* already closed */ }
    redis?.close().catch(() => { /* already closed */ });
  });
  /** Resolves true once Redis is connected (or at once when Redis is not used), false after `ms`. */
  const redisReady = (ms) => (redis ? redis.ready(ms) : Promise.resolve(true));
  /** Disconnects from Redis. Tests await this so no open connection keeps the process alive. */
  const closeRedis = () => (redis ? redis.close() : Promise.resolve());
  /** Where rate limits are counted right now: 'redis' or 'memory'. */
  const rateLimitBackend = () => hit.backend();
  /** Switches the site to the minified bundles produced by buildAssets(). */
  function setAssets(built) {
    assets = built;
    if (!built) { csp = buildCsp(''); return; }
    try {
      const cssText = fs.readFileSync(path.join(config.publicDir, built.css), 'utf8');
      if (!/<\/style/i.test(cssText)) {
        assets = { ...built, cssText };
        csp = buildCsp(crypto.createHash('sha256').update(cssText).digest('base64'));
      }
    } catch { /* keep the linked stylesheet */ }
  }
  return { server, config, db, stock, mail, log, alerts, backups, analytics, health, checkoutInfo, setAssets, redisReady, closeRedis, rateLimitBackend };
}

// Start only when run directly (node server/server.js), not when imported by tests.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Refuse to go online with settings that would weaken sign-in security (see launchProblems).
  const problems = launchProblems(baseConfig);
  if (problems.length) {
    console.error('The site was NOT started, because its settings in .env are not safe:');
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  const { server, config, checkoutInfo, setAssets, mail, log, alerts, backups } = createApp();
  mail.start(); // retries waiting order emails once a minute
  backups.start(); // automatic backups (BACKUP_EVERY_HOURS, default every 24 hours)
  setInterval(() => { alerts.flushDue(); }, 5 * 60_000).unref(); // sends held-back problem alerts

  // Unexpected failures. A promise that failed with nobody listening: log it (and alert the owner) and
  // keep serving - it affected one request at most. An exception nobody caught: the program may now be
  // in an unknown state, so log it, finish the requests in progress, and stop. The hosting service (or
  // `npm run serve` on this computer) starts the site again within seconds.
  process.on('unhandledRejection', (reason) => { log.error('[server] unhandled promise rejection:', reason instanceof Error ? reason : String(reason)); });
  process.on('uncaughtException', (err) => {
    log.error('[server] crashed with an unexpected error - stopping so it can be restarted cleanly:', err);
    const force = setTimeout(() => process.exit(1), 5000);
    force.unref();
    Promise.resolve(alerts.flush()).finally(() => server.close(() => { Promise.resolve(log.close?.()).finally(() => process.exit(1)); }));
  });
  // Minify + bundle the JS and CSS, and convert any new photos to WebP, before opening the doors.
  setAssets(await buildAssets({ publicDir: config.publicDir }));
  await watchPhotos({ root: ROOT, publicDir: config.publicDir });
  if (config.isProd && !config.publicOrigin) console.warn('[config] PUBLIC_ORIGIN is not set - set it to your live https:// address.');
  if (config.razorpay && !config.razorpay.webhookSecret) console.warn('[config] RAZORPAY_WEBHOOK_SECRET is not set - payments confirm only via the browser, webhooks are off.');
  if (config.razorpay && config.isProd && !config.razorpay.live) console.warn('[config] Running in production with Razorpay TEST keys.');
  if (config.redisUrl && config.isProd && isPlainRemoteRedis(config.redisUrl)) console.warn('[config] REDIS_URL uses plain redis:// to another computer - use rediss:// so the connection (and its password) is encrypted.');
  // backlog: how many brand-new connections may wait to be accepted during a sudden rush (e.g. a post
  // going viral). The operating system may lower it (Windows allows about 200, Linux usually 4096).
  server.listen({ port: config.port, host: config.host, backlog: 2048 }, () => {
    const co = checkoutInfo();
    console.log(`Bunayi Baby is running at http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${server.address().port}`);
    console.log(`Checkout: ${co.mode}${co.reason ? ` (${co.reason})` : ''}`);
    console.log(`Order emails: ${mail.enabled ? `on (sent through ${config.mail.host})` : config.mail ? 'off (EMAILS_ENABLED is off)' : 'off (set SMTP_HOST, SMTP_USER and SMTP_PASS in .env to turn them on)'}`);
    console.log(`Rate limits: ${config.redisUrl ? 'shared in Redis (this server\'s memory is used while Redis is unreachable)' : 'kept in this server\'s memory (set REDIS_URL to share them via Redis)'}`);
  });
  // Ctrl + C or the host stopping the site: finish the requests in progress, then close the log file.
  const stop = () => server.close(() => { Promise.resolve(log.close?.()).finally(() => process.exit(0)); });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
