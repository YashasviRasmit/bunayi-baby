// ADMIN MODULE: the /admin page and its API (/api/admin/*).
//
// The shop owner's private page at /admin. Getting in always takes TWO things:
//   1. "Sign in with Google" with the ONE Gmail address in ADMIN_EMAIL, and
//   2. the current 6-digit code from an authenticator app (secret in ADMIN_TOTP_SECRET).
// If ADMIN_EMAIL, ADMIN_TOTP_SECRET or GOOGLE_CLIENT_ID is missing, admin sign-in is switched off.
//
// createAdminModule(ctx) returns:
//   handleApi(req, res, pathname)  - /api/admin/*        (true = handled)
//   handlePage(req, res, pathname) - /admin and /admin/* (false = let the static files be served)
import fs from 'node:fs';
import path from 'node:path';
import { ORDER_STATUSES } from '../lib/db.js';
import { AuthError } from '../lib/auth.js';
import { matchStep } from './admin-totp.js';
import { createCatalogEditor } from './admin-catalog.js';
import { createPhotoManager, MAX_PHOTO_BYTES } from './admin-photos.js';
import { createInsights, PERIODS } from './admin-insights.js';

const COOKIE = 'bb_admin';
const PENDING_MS = 5 * 60_000; // after Google, before the code: can only send the code
const IDLE_MS = 30 * 60_000; // signed out after 30 minutes without activity
const ABSOLUTE_MS = 8 * 60 * 60_000; // and after 8 hours no matter what
const MAX_CODE_TRIES = 5;
// Overall guard, across every browser and internet address: after this many wrong codes from the
// real admin Google account within an hour, code entry is paused for an hour.
const MAX_WRONG_CODES = 10;
const WRONG_WINDOW_MS = 60 * 60_000;
const PAUSE_MS = 60 * 60_000;
const PAGE_SIZE = 25;
const AUDIT_KEEP = 5000;

// One message for "wrong Google account" and "wrong code" - it never says which part failed.
const DENIED = 'Sign-in failed. Use the shop\'s admin Google account and the current 6-digit code from your authenticator app.';

/**
 * Order status changes the admin may make. Payment is only ever marked by the payment gateway,
 * and nothing can go back to "waiting for payment" (no un-paying a paid order).
 */
export const TRANSITIONS = {
  pending_payment: ['cancelled'],
  requested: ['confirmed', 'cancelled'],
  paid: ['confirmed', 'shipped', 'cancelled'],
  confirmed: ['shipped', 'cancelled'],
  shipped: ['delivered'],
  delivered: [],
  cancelled: [],
};

const REF_RE = /^BB-[2-9A-HJ-NP-Z]{8}$/;
const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const maskEmail = (e) => String(e || '').replace(/^(.)[^@]*(@.*)$/, '$1***$2');
const controlChars = /[\u0000-\u001F\u007F-\u009F]/g;

/** One CSV cell. Cells that a spreadsheet would run as a formula get a leading apostrophe. */
export function csvCell(value) {
  let s = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export function createAdminModule(ctx) {
  const { config, db, stock, mail, sessions, cookies, HttpError, readJson, readBody, sendJson, sendText, limit, clientIp, log } = ctx;
  const raw = db.raw;

  raw.exec(`
    CREATE TABLE IF NOT EXISTS admin_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_audit (
      id INTEGER PRIMARY KEY,
      at TEXT NOT NULL,
      event TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '{}'
    );
  `);
  const q = {
    getState: raw.prepare('SELECT value FROM admin_state WHERE key = ?'),
    pin: raw.prepare('INSERT OR IGNORE INTO admin_state (key, value) VALUES (?, ?)'),
    initStep: raw.prepare("INSERT OR IGNORE INTO admin_state (key, value) VALUES ('totp_last_step', '0')"),
    // Accepts a code's time step only if it is newer than every step accepted before (no replays).
    useStep: raw.prepare("UPDATE admin_state SET value = ? WHERE key = 'totp_last_step' AND CAST(value AS INTEGER) < ?"),
    audit: raw.prepare('INSERT INTO admin_audit (at, event, actor, ip, detail) VALUES (?,?,?,?,?)'),
    auditPrune: raw.prepare('DELETE FROM admin_audit WHERE id <= (SELECT MAX(id) FROM admin_audit) - ?'),
    auditList: raw.prepare('SELECT at, event, actor, ip, detail FROM admin_audit ORDER BY id DESC LIMIT 200'),
    orders: raw.prepare(`SELECT ref, status, mode, total, name, email, phone, city, created_at FROM orders
      WHERE ($status = '' OR status = $status)
        AND ($q = '' OR ref LIKE $q ESCAPE '\\' OR name LIKE $q ESCAPE '\\' OR email LIKE $q ESCAPE '\\' OR phone LIKE $q ESCAPE '\\')
      ORDER BY id DESC LIMIT $limit OFFSET $offset`),
    orderCount: raw.prepare(`SELECT COUNT(*) AS n FROM orders
      WHERE ($status = '' OR status = $status)
        AND ($q = '' OR ref LIKE $q ESCAPE '\\' OR name LIKE $q ESCAPE '\\' OR email LIKE $q ESCAPE '\\' OR phone LIKE $q ESCAPE '\\')`),
    // Only changes the order if it still has the status the admin was looking at.
    setStatus: raw.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE ref = ? AND status = ?'),
  };
  q.initStep.run();

  const editor = createCatalogEditor({ catalogFile: config.catalogFile, HttpError });
  const insightsSource = createInsights({ raw, catalog: ctx.catalog, presence: ctx.presence });
  const photos = createPhotoManager({ photosDir: ctx.photosDir, publicDir: config.publicDir, log, HttpError, productIds: () => editor.productIds() });

  // ---------- helpers ----------

  let auditCount = 0;
  function audit(req, event, actor = '', detail = {}) {
    try {
      q.audit.run(new Date().toISOString(), event, actor, req ? clientIp(req) : '', JSON.stringify(detail));
      if ((auditCount += 1) % 100 === 0) q.auditPrune.run(AUDIT_KEEP);
    } catch (err) { log.error(`[admin] could not write audit log: ${err.message}`); }
  }

  /** What is missing for admin sign-in to work (empty = ready). Read fresh on every request. */
  function missingConfig() {
    const missing = [];
    if (!config.admin?.email) missing.push('ADMIN_EMAIL');
    if (!config.admin?.totpSecret) missing.push('ADMIN_TOTP_SECRET');
    if (!config.googleClientId) missing.push('GOOGLE_CLIENT_ID');
    return missing;
  }
  function requireConfigured() {
    if (missingConfig().length) throw new HttpError(503, 'ADMIN_DISABLED', 'Admin sign-in is switched off until it is set up.');
  }

  // Wrong codes are only counted when the Google step was the real admin account, so a stranger
  // with some other Google account can never pause the owner's sign-in. Kept in memory.
  let wrongCodes = [];
  let pausedUntil = 0;
  let missingLogged = false;
  const LOCAL_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
  // "This request comes from the computer the site runs on" - only believed on a private preview:
  // never in production and never behind a proxy (there, every visitor looks local).
  const isLocal = (req) => !config.isProd && !config.trustProxy && LOCAL_ADDRESSES.has(req.socket?.remoteAddress || '');

  const pinKey = (email) => `google_sub:${email}`;
  const pinnedSub = (email) => q.getState.get(pinKey(email))?.value || null;

  function readSession(req, { touch = true } = {}) {
    const token = cookies.read(req, COOKIE);
    if (!token) return null;
    const s = sessions.get(token, 'admin', touch ? { idleMs: IDLE_MS } : {});
    return s ? { token, ...s } : null;
  }

  /**
   * THE guard. Every admin data route runs only after this returns. It re-checks, on every request,
   * that admin sign-in is configured, that this is a full (two-step) session, and that the session
   * still belongs to the CURRENT ADMIN_EMAIL and pinned Google account.
   */
  function requireAdmin(req, res, { touch = true } = {}) {
    requireConfigured();
    const s = readSession(req, { touch });
    const email = config.admin.email;
    const ok = s && s.data.stage === 'full' && s.subject === email && s.data.email === email && s.data.sub === pinnedSub(email);
    if (!ok) {
      if (s && s.data.stage === 'full') { sessions.destroy(s.token); cookies.clear(res, COOKIE, { sameSite: 'Strict' }); }
      throw new HttpError(401, 'ADMIN_AUTH', 'Please sign in to the admin page.');
    }
    return s;
  }

  const fullStage = (req) => {
    try { requireAdmin(req, { getHeader() {}, setHeader() {} }); return true; } catch { return false; }
  };

  const url = (req) => new URL(req.url, 'http://x');
  const param = (v) => decodeURIComponent(v);

  // ---------- sign-in ----------

  function status(req, res) {
    const missing = missingConfig();
    let stage = 'none';
    if (!missing.length) {
      const s = readSession(req);
      if (s?.data.stage === 'pending') stage = 'pending';
      else if (fullStage(req)) stage = 'full';
    }
    if (missing.length && !missingLogged) { missingLogged = true; log.warn(`[admin] sign-in is switched off: ${missing.join(', ')} not set in .env`); }
    // Which settings are missing is only told to the computer a private preview runs on (see
    // isLocal); everyone else just learns that admin sign-in is off. The names are in the log.
    sendJson(res, 200, { configured: missing.length === 0, missing: isLocal(req) ? missing : [], googleClientId: missing.length ? '' : config.googleClientId, stage });
  }

  async function login(req, res) {
    await limit(req, 'admin-login', 10, 15 * 60_000);
    requireConfigured();
    const b = await readJson(req, 8192);
    let who;
    try {
      who = await ctx.verifyGoogle(b.credential);
    } catch (err) {
      if (!(err instanceof AuthError)) {
        log.error(`[admin] Google check failed: ${err.message}`);
        throw new HttpError(502, 'GOOGLE_UNAVAILABLE', 'Could not reach Google to check the sign-in. Please try again in a minute.');
      }
      log.warn(`[admin] sign-in refused: Google token rejected (${err.message})`);
      audit(req, 'sign_in_failed', '', { reason: `Google token rejected (${err.message})` });
      throw new HttpError(401, 'ADMIN_DENIED', DENIED);
    }
    const email = config.admin.email;
    const pinned = pinnedSub(email);
    let reason = '';
    if (who.email !== email) reason = 'not the admin Gmail address';
    else if (pinned && pinned !== who.sub) reason = 'admin Gmail address but a different Google account id than the pinned one';

    // Replace whatever admin session this browser had.
    const old = cookies.read(req, COOKIE);
    if (old) sessions.destroy(old);
    // Everyone with a valid Google sign-in gets the same "now enter your code" step, so the reply
    // never reveals whether this was the admin account. A wrong account can never pass the next step.
    const token = sessions.create('admin', who.email, { ttlMs: PENDING_MS, data: { stage: 'pending', ok: !reason, sub: who.sub, email: who.email, tries: 0 } });
    cookies.set(res, COOKIE, token, { maxAgeS: PENDING_MS / 1000, sameSite: 'Strict' });
    if (reason) {
      log.warn(`[admin] sign-in refused for ${maskEmail(who.email)}: ${reason}`);
      audit(req, 'sign_in_failed', maskEmail(who.email), { reason });
    }
    sendJson(res, 200, { stage: 'pending' });
  }

  async function verifyCode(req, res) {
    await limit(req, 'admin-code', 15, 15 * 60_000);
    requireConfigured();
    const token = cookies.read(req, COOKIE);
    const s = token ? sessions.get(token, 'admin') : null;
    if (!s || s.data.stage !== 'pending') throw new HttpError(401, 'ADMIN_AUTH', 'Your sign-in timed out. Please sign in with Google again.');
    const b = await readJson(req, 1024);
    const code = typeof b.code === 'string' ? b.code.replace(/\s+/g, '') : '';
    const email = config.admin.email;

    const adminAccount = Boolean(s.data.ok) && s.data.email === email && s.subject === email;
    if (adminAccount && Date.now() < pausedUntil) {
      sessions.destroy(token);
      cookies.clear(res, COOKIE, { sameSite: 'Strict' });
      throw new HttpError(429, 'ADMIN_PAUSED', 'Too many wrong codes were entered. For safety, admin sign-in is paused for up to an hour. Please try again later.',
        { retryAfter: Math.max(1, Math.ceil((pausedUntil - Date.now()) / 1000)) });
    }

    let reason = '';
    const step = matchStep(config.admin.totpSecret, code);
    if (!adminAccount) reason = 'not the admin account';
    else if (step === null) reason = 'wrong code';
    else if (pinnedSub(email) && pinnedSub(email) !== s.data.sub) reason = 'different Google account id';
    else if (q.useStep.run(String(step), step).changes !== 1) reason = 'code already used (wait for the next one)';

    if (reason === 'wrong code') {
      const t = Date.now();
      wrongCodes = wrongCodes.filter((at) => at > t - WRONG_WINDOW_MS);
      wrongCodes.push(t);
      if (wrongCodes.length >= MAX_WRONG_CODES) {
        wrongCodes = [];
        pausedUntil = t + PAUSE_MS;
        log.warn(`[admin] ${MAX_WRONG_CODES} wrong codes within an hour: code entry is paused for an hour`);
        audit(req, 'sign_in_paused', maskEmail(s.data.email), { wrongCodes: MAX_WRONG_CODES, minutes: PAUSE_MS / 60_000 });
      }
    }

    if (reason) {
      const tries = (s.data.tries || 0) + 1;
      log.warn(`[admin] code refused for ${maskEmail(s.data.email)}: ${reason} (${tries}/${MAX_CODE_TRIES})`);
      if (tries >= MAX_CODE_TRIES) {
        sessions.destroy(token);
        cookies.clear(res, COOKIE, { sameSite: 'Strict' });
        audit(req, 'sign_in_locked', maskEmail(s.data.email), { reason, tries });
        throw new HttpError(401, 'ADMIN_LOCKED', 'Too many wrong attempts. Please start again with "Sign in with Google".');
      }
      sessions.setData(token, { ...s.data, tries });
      audit(req, 'sign_in_failed', maskEmail(s.data.email), { reason, step: 'code' });
      throw new HttpError(401, 'ADMIN_DENIED', DENIED);
    }

    // First successful sign-in remembers which Google account this is; later ones must match.
    q.pin.run(pinKey(email), s.data.sub);
    if (pinnedSub(email) !== s.data.sub) throw new HttpError(401, 'ADMIN_DENIED', DENIED);

    wrongCodes = [];
    // New session, new token (the pending one is thrown away).
    sessions.destroy(token);
    const full = sessions.create('admin', email, { ttlMs: ABSOLUTE_MS, idleMs: IDLE_MS, data: { stage: 'full', email, sub: s.data.sub } });
    cookies.set(res, COOKIE, full, { maxAgeS: ABSOLUTE_MS / 1000, sameSite: 'Strict' });
    log.info(`[admin] signed in: ${maskEmail(email)}`);
    audit(req, 'sign_in', maskEmail(email));
    sendJson(res, 200, { stage: 'full' });
  }

  function logout(req, res) {
    const s = readSession(req);
    if (s) {
      sessions.destroy(s.token);
      if (s.data.stage === 'full') audit(req, 'sign_out', maskEmail(s.data.email));
    }
    cookies.clear(res, COOKIE, { sameSite: 'Strict' });
    sendJson(res, 200, { ok: true });
  }

  // ---------- orders ----------

  function listOrders(req, res) {
    const p = url(req).searchParams;
    const statusFilter = p.get('status') || '';
    if (statusFilter && !ORDER_STATUSES.includes(statusFilter)) throw new HttpError(400, 'BAD_REQUEST', 'Unknown status.');
    const text = (p.get('q') || '').replace(controlChars, '').trim().slice(0, 80);
    const like = text ? `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : '';
    const page = Math.min(Math.max(1, Number.parseInt(p.get('page') || '1', 10) || 1), 10_000);
    const filter = { status: statusFilter, q: like };
    const total = q.orderCount.get(filter).n;
    const rows = q.orders.all({ ...filter, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE });
    sendJson(res, 200, {
      orders: rows.map((o) => ({ ref: o.ref, status: o.status, mode: o.mode, total: o.total, name: o.name, email: o.email, phone: o.phone, city: o.city, createdAt: o.created_at })),
      page, pageSize: PAGE_SIZE, total, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)), statuses: ORDER_STATUSES,
    });
  }

  function orderOut(o) {
    let items = [];
    try { items = JSON.parse(o.items_json); } catch { /* keep empty */ }
    return {
      ref: o.ref, status: o.status, mode: o.mode, createdAt: o.created_at, updatedAt: o.updated_at,
      items: items.map((l) => ({ name: l.name, subtitle: l.subtitle, variantLabel: l.variantLabel, qty: l.qty, unitPrice: l.unitPrice, lineTotal: l.lineTotal })),
      subtotal: o.subtotal, shipping: o.shipping, total: o.total,
      contact: { name: o.name, email: o.email, phone: o.phone },
      address: { line1: o.line1, line2: o.line2, city: o.city, state: o.state, pincode: o.pincode },
      notes: o.notes,
      payment: { razorpayOrderId: o.razorpay_order_id || '', razorpayPaymentId: o.razorpay_payment_id || '' },
      customerId: o.customer_id ?? null,
      // Paid after its unpaid hold ran out, when the items were already gone (see server/lib/stock.js).
      oversold: o.stock_held === 2,
      emails: mail.forOrder(o.id),
      nextStatuses: TRANSITIONS[o.status] || [],
    };
  }

  function getOrder(req, res, ref) {
    if (!REF_RE.test(ref)) throw new HttpError(404, 'NOT_FOUND', 'Order not found.');
    const o = db.byRef(ref);
    if (!o) throw new HttpError(404, 'NOT_FOUND', 'Order not found.');
    sendJson(res, 200, { order: orderOut(o) });
  }

  async function changeStatus(req, res, ref, session) {
    if (!REF_RE.test(ref)) throw new HttpError(404, 'NOT_FOUND', 'Order not found.');
    const b = await readJson(req, 1024);
    if (!ORDER_STATUSES.includes(b.status)) throw new HttpError(422, 'VALIDATION', 'That is not a valid order status.');
    const o = db.byRef(ref);
    if (!o) throw new HttpError(404, 'NOT_FOUND', 'Order not found.');
    if (b.from !== undefined && b.from !== o.status) throw new HttpError(409, 'CONFLICT', 'This order changed since you opened it. Reload to see its current status.');
    if (!(TRANSITIONS[o.status] || []).includes(b.status)) throw new HttpError(422, 'BAD_TRANSITION', `An order that is "${o.status}" cannot be changed to "${b.status}".`);
    if (q.setStatus.run(b.status, new Date().toISOString(), ref, o.status).changes !== 1) {
      throw new HttpError(409, 'CONFLICT', 'This order changed since you opened it. Reload to see its current status.');
    }
    // A cancelled order puts its items back on sale.
    if (b.status === 'cancelled') { try { stock.release(o.id); } catch (err) { log.error(`[stock] ${ref}: ${err.message}`); } }
    // A delivered order is complete: send the customer their invoice (PDF attached).
    if (b.status === 'delivered') mail.queue(o.id, 'invoice');
    audit(req, 'order_status', maskEmail(session.data.email), { ref, from: o.status, to: b.status });
    log.info(`[admin] ${ref}: ${o.status} -> ${b.status}`);
    sendJson(res, 200, { order: orderOut(db.byRef(ref)) });
  }

  // ---------- catalogue ----------

  const who = (s) => maskEmail(s.data.email);

  /** The catalogue for the editor, plus `stock`: { productId: number left } for counted products. */
  const catalogOut = (version) => ({ ...editor.load(), ...(version ? { version } : {}), stock: Object.fromEntries(stock.all()) });

  function getCatalog(req, res) { sendJson(res, 200, catalogOut()); }

  /** Sets how many of a product are available now. `qty: null` = stop counting it (made to order). */
  async function saveStock(req, res, id, s) {
    if (!ID_RE.test(id) || !editor.productIds().has(id)) throw new HttpError(404, 'NOT_FOUND', 'Product not found.');
    const b = await readJson(req, 1024);
    if (b.qty !== null && (!Number.isInteger(b.qty) || b.qty < 0 || b.qty > 100000)) {
      throw new HttpError(422, 'VALIDATION', 'Number in stock must be a whole number from 0 to 1,00,000 (or left empty).');
    }
    const before = stock.get(id);
    stock.set(id, b.qty);
    audit(req, 'stock_edit', who(s), { id, from: before, to: b.qty });
    sendJson(res, 200, catalogOut());
  }

  async function saveStore(req, res, s) {
    const b = await readJson(req, 32 * 1024);
    const { version } = editor.updateStore(b.version, b.store);
    audit(req, 'store_edit', who(s));
    sendJson(res, 200, catalogOut(version));
  }

  async function saveCustomReviews(req, res, s) {
    const b = await readJson(req, 64 * 1024);
    const { version } = editor.updateCustomReviews(b.version, b.reviews);
    audit(req, 'custom_reviews_edit', who(s), { count: b.reviews.length });
    sendJson(res, 200, catalogOut(version));
  }

  async function saveProduct(req, res, id, s) {
    if (!ID_RE.test(id)) throw new HttpError(404, 'NOT_FOUND', 'Product not found.');
    const b = await readJson(req, 64 * 1024);
    const { version } = editor.updateProduct(b.version, id, b.product);
    audit(req, 'product_edit', who(s), { id });
    sendJson(res, 200, catalogOut(version));
  }

  async function addProduct(req, res, s) {
    const b = await readJson(req, 64 * 1024);
    const { version } = editor.addProduct(b.version, b.product);
    audit(req, 'product_add', who(s), { id: b.product.id.trim() });
    sendJson(res, 201, catalogOut(version));
  }

  async function deleteProduct(req, res, id, s) {
    if (!ID_RE.test(id)) throw new HttpError(404, 'NOT_FOUND', 'Product not found.');
    const b = await readJson(req, 1024);
    const { version } = editor.deleteProduct(b.version, id);
    stock.set(id, null); // its count goes with it
    audit(req, 'product_delete', who(s), { id });
    sendJson(res, 200, catalogOut(version));
  }

  // ---------- photos ----------

  function listPhotos(req, res, id) { sendJson(res, 200, { photos: photos.list(id) }); }

  async function uploadPhoto(req, res, id, s) {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!['image/jpeg', 'image/png', 'image/webp', 'image/avif'].includes(type)) throw new HttpError(415, 'BAD_IMAGE', 'Please choose a JPG, PNG, WebP or AVIF photo.');
    const body = await readBody(req, MAX_PHOTO_BYTES);
    const r = await photos.upload(id, body);
    audit(req, 'photo_upload', who(s), { id, file: r.file, bytes: body.length });
    sendJson(res, 201, { photo: r, photos: photos.list(id) });
  }

  async function deletePhoto(req, res, id, slug, s) {
    await photos.remove(id, slug);
    audit(req, 'photo_delete', who(s), { id, photo: slug });
    sendJson(res, 200, { photos: photos.list(id) });
  }

  async function reorderPhotos(req, res, id, s) {
    const b = await readJson(req, 4096);
    await photos.reorder(id, b.order);
    audit(req, 'photo_reorder', who(s), { id, order: b.order });
    sendJson(res, 200, { photos: photos.list(id) });
  }

  // ---------- newsletter + activity ----------

  function subscribers(req, res) {
    const rows = db.listSubscribers();
    sendJson(res, 200, { count: rows.length, subscribers: rows.map((r) => ({ email: r.email, createdAt: r.created_at })) });
  }

  function subscribersCsv(req, res, s) {
    const rows = db.listSubscribers();
    const lines = [['email', 'subscribed_at'], ...rows.map((r) => [r.email, r.created_at])].map((cells) => cells.map(csvCell).join(','));
    const body = `﻿${lines.join('\r\n')}\r\n`;
    audit(req, 'newsletter_export', who(s), { count: rows.length });
    sendText(res, 200, body, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="bunayi-newsletter-${new Date().toISOString().slice(0, 10)}.csv"`,
      'Cache-Control': 'no-store',
    });
  }

  /** ?who=admin | customers | all (default all): admin actions and customer sign-ins, newest first. */
  function activity(req, res) {
    const who = url(req).searchParams.get('who') || 'all';
    if (!['admin', 'customers', 'all'].includes(who)) throw new HttpError(400, 'BAD_REQUEST', 'Unknown filter.');
    const admin = who === 'customers' ? [] : q.auditList.all().map((e) => {
      let detail = {};
      try { detail = JSON.parse(e.detail); } catch { /* keep empty */ }
      return { at: e.at, source: 'admin', event: e.event, actor: e.actor, ip: e.ip, detail };
    });
    const customers = who === 'admin' ? [] : insightsSource.customerActivity(200);
    const events = [...admin, ...customers].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, 200);
    sendJson(res, 200, { who, events });
  }

  /** ?days=7|30|90|365|0 (0 = all time). */
  function insights(req, res) {
    const raw = url(req).searchParams.get('days') ?? '30';
    const days = Number(raw);
    if (!/^\d{1,3}$/.test(raw) || !PERIODS.includes(days)) throw new HttpError(400, 'BAD_REQUEST', 'Unknown period.');
    // Visitor statistics (daily totals) ride along with the sales figures for the same period.
    const t = ctx.analytics ? ctx.analytics.summary(days) : null;
    const traffic = t && { ...t, pages: t.pages.map((p) => ({ ...p, label: insightsSource.pageLabel(p.page) })) };
    sendJson(res, 200, { ...insightsSource.insights(days), traffic });
  }

  function live(req, res) {
    sendJson(res, 200, insightsSource.live());
  }

  /** Site health for the Dashboard: database, backups, emails, recent errors (never secrets). */
  function healthReport(req, res) {
    sendJson(res, 200, ctx.health ? ctx.health() : { ok: true });
  }

  function me(req, res, s) {
    sendJson(res, 200, { email: s.data.email, signedInAt: new Date(s.createdAt).toISOString(), expiresAt: new Date(s.expiresAt).toISOString(), idleMinutes: IDLE_MS / 60_000 });
  }

  // ---------- routing ----------

  // Reachable without a full admin session. Nothing here returns shop data.
  const OPEN = {
    'GET /api/admin/status': status,
    'POST /api/admin/login': login,
    'POST /api/admin/verify-code': verifyCode,
    'POST /api/admin/logout': logout,
  };

  // Every route below is only ever called with a session that passed requireAdmin().
  // [method, path pattern, handler(req, res, session, ...captured parts)]
  const ID = '([a-z0-9-]{1,60})';
  const ROUTES = [
    ['GET', /^\/api\/admin\/me$/, (req, res, s) => me(req, res, s)],
    ['GET', /^\/api\/admin\/orders$/, (req, res) => listOrders(req, res)],
    ['GET', /^\/api\/admin\/orders\/([A-Z0-9-]{1,20})$/, (req, res, s, ref) => getOrder(req, res, ref)],
    ['POST', /^\/api\/admin\/orders\/([A-Z0-9-]{1,20})\/status$/, (req, res, s, ref) => changeStatus(req, res, ref, s)],
    ['GET', /^\/api\/admin\/catalog$/, (req, res) => getCatalog(req, res)],
    ['PUT', /^\/api\/admin\/store$/, (req, res, s) => saveStore(req, res, s)],
    ['PUT', /^\/api\/admin\/custom-reviews$/, (req, res, s) => saveCustomReviews(req, res, s)],
    ['POST', /^\/api\/admin\/products$/, (req, res, s) => addProduct(req, res, s)],
    ['PUT', new RegExp(`^/api/admin/products/${ID}$`), (req, res, s, id) => saveProduct(req, res, id, s)],
    ['DELETE', new RegExp(`^/api/admin/products/${ID}$`), (req, res, s, id) => deleteProduct(req, res, id, s)],
    ['PUT', new RegExp(`^/api/admin/products/${ID}/stock$`), (req, res, s, id) => saveStock(req, res, id, s)],
    ['GET', new RegExp(`^/api/admin/products/${ID}/photos$`), (req, res, s, id) => listPhotos(req, res, id)],
    ['POST', new RegExp(`^/api/admin/products/${ID}/photos$`), (req, res, s, id) => uploadPhoto(req, res, id, s)],
    ['POST', new RegExp(`^/api/admin/products/${ID}/photos/order$`), (req, res, s, id) => reorderPhotos(req, res, id, s)],
    ['DELETE', new RegExp(`^/api/admin/products/${ID}/photos/([a-z0-9-]{1,64})$`), (req, res, s, id, slug) => deletePhoto(req, res, id, slug, s)],
    ['GET', /^\/api\/admin\/subscribers$/, (req, res) => subscribers(req, res)],
    ['GET', /^\/api\/admin\/subscribers\.csv$/, (req, res, s) => subscribersCsv(req, res, s)],
    ['GET', /^\/api\/admin\/activity$/, (req, res) => activity(req, res)],
    ['GET', /^\/api\/admin\/insights$/, (req, res) => insights(req, res)],
    ['GET', /^\/api\/admin\/health$/, (req, res) => healthReport(req, res)],
    // passive: the live panel refreshes itself, so it must not count as the admin being active.
    ['GET', /^\/api\/admin\/live$/, (req, res) => live(req, res), { passive: true }],
  ];

  async function handleApi(req, res, pathname) {
    res.setHeader('Cache-Control', 'no-store');
    const open = OPEN[`${req.method} ${pathname}`];
    if (open) { await open(req, res); return true; }

    // Central guard: runs BEFORE the route is even looked up, so a new route cannot skip it and
    // someone who is not signed in cannot discover which addresses exist (always 401).
    const passive = ROUTES.some(([method, re, , opts]) => opts?.passive && method === req.method && re.test(pathname));
    const session = requireAdmin(req, res, { touch: !passive });
    for (const [method, re, fn] of ROUTES) {
      const m = re.exec(pathname);
      if (!m) continue;
      if (method !== req.method) continue;
      let parts;
      try { parts = m.slice(1).map(param); } catch { throw new HttpError(400, 'BAD_REQUEST', 'Bad request.'); }
      await fn(req, res, session, ...parts);
      return true;
    }
    throw new HttpError(404, 'NOT_FOUND', 'Not found.');
  }

  // ---------- the page ----------

  const adminDir = path.join(config.publicDir, 'admin');
  const distDir = path.join(config.publicDir, 'dist');

  /** The minified bundle, if one was built from the current source files (else the plain files). */
  function bundles() {
    const newestMatching = (re) => {
      let best = null;
      for (const f of (() => { try { return fs.readdirSync(distDir); } catch { return []; } })()) {
        if (!re.test(f)) continue;
        const t = fs.statSync(path.join(distDir, f)).mtimeMs;
        if (!best || t > best.t) best = { f, t };
      }
      return best;
    };
    const js = newestMatching(/^admin-[A-Z0-9]+\.js$/i);
    const css = newestMatching(/^admin-styles-[A-Z0-9]+\.css$/i);
    const srcTime = (name) => { try { return fs.statSync(path.join(adminDir, name)).mtimeMs; } catch { return Infinity; } };
    if (js && css && js.t >= srcTime('admin.js') && css.t >= srcTime('admin.css')) return { js: `/dist/${js.f}`, css: `/dist/${css.f}` };
    return { js: '/admin/admin.js', css: '/admin/admin.css' };
  }

  async function handlePage(req, res, pathname) {
    const isPage = pathname === '/admin' || pathname === '/admin/' || pathname === '/admin/index.html';
    if (!isPage) {
      if (path.extname(pathname)) return false; // /admin/admin.js etc. - normal static files
      sendText(res, 404, 'Not found', { 'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-store' });
      return true;
    }
    let html;
    try { html = await fs.promises.readFile(path.join(adminDir, 'index.html'), 'utf8'); } catch {
      sendText(res, 404, 'Not found', { 'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-store' });
      return true;
    }
    const b = bundles();
    html = html.replace('/admin/admin.js', () => b.js).replace('/admin/admin.css', () => b.css);
    const body = Buffer.from(html);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      // (Referrer-Policy stays the site default: "Sign in with Google" does not work with no-referrer.)
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }

  return { handleApi, handlePage };
}
