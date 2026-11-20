// CUSTOMER ACCOUNTS MODULE: customer sign-in, order history, saved address, synced bag and wishlist.
//
// createAccountModule(ctx) returns:
//   {
//     appRoutes: RegExp[],                          // extra storefront pages (none: /account already exists)
//     handleApi(req, res, pathname): Promise<bool>, // /api/account/* - true if the request was handled
//     customerIdFor(req): number | null,            // signed-in customer's id (stored on new orders)
//   }
//
// Customers sign in with Google. The browser sends the Google ID token once; we verify it on the
// server, then keep the customer signed in with our own random session cookie (only its hash is
// stored). Every query below is parameterised and scoped to the signed-in customer's own id/email.
import { MAX_CART_LINES } from '../../public/js/shared/rules.js';
import { cleanPage } from '../lib/presence.js';
import { cleanSource } from '../lib/analytics.js';

const COOKIE = 'bb_sid';
const DAY_MS = 24 * 60 * 60_000;
const SESSION_TTL_MS = 30 * DAY_MS; // absolute lifetime: sign in again after 30 days
const SESSION_IDLE_MS = 14 * DAY_MS; // or after 14 days without a visit
const MAX_WISHLIST = 200;
const MAX_ORDERS_LISTED = 100;
const REF_RE = /^BB-[2-9A-HJ-NP-Z]{8}$/;
const ORDER_REF_PATH = /^\/api\/account\/orders\/([^/]{1,40})$/;
const ADDRESS_FIELDS = ['name', 'email', 'phone', 'line1', 'line2', 'city', 'state', 'pincode'];
const ACTIVITY_KEEP = 10_000; // customer sign-in log: newest entries kept

export function createAccountModule(ctx) {
  const { config, db, catalog, sessions, cookies, HttpError, readJson, sendJson, limit, rules, log, clientIp, presence } = ctx;
  const loginAvailable = Boolean(config.googleClientId);
  const raw = db.raw;

  raw.exec(`
    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY,
      google_sub TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      addr_name TEXT,
      addr_email TEXT,
      addr_phone TEXT,
      addr_line1 TEXT,
      addr_line2 TEXT,
      addr_city TEXT,
      addr_state TEXT,
      addr_pincode TEXT,
      addr_updated_at TEXT,
      created_at TEXT NOT NULL,
      last_login_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS customers_email ON customers (email);
    CREATE TABLE IF NOT EXISTS customer_lists (
      customer_id INTEGER PRIMARY KEY REFERENCES customers (id) ON DELETE CASCADE,
      cart_json TEXT NOT NULL DEFAULT '[]',
      wishlist_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS orders_email ON orders (email);
    -- Customer sign-in / sign-out log, shown on the admin page's Activity tab. Names and emails are
    -- looked up from the customers table when shown, so nothing personal is copied in here.
    CREATE TABLE IF NOT EXISTS customer_activity (
      id INTEGER PRIMARY KEY,
      at TEXT NOT NULL,
      event TEXT NOT NULL CHECK (event IN ('sign_in', 'sign_in_failed', 'sign_out')),
      customer_id INTEGER,
      ip TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT ''
    );
  `);

  const q = {
    upsert: raw.prepare(`INSERT INTO customers (google_sub, email, name, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (google_sub) DO UPDATE SET email = excluded.email, name = excluded.name, last_login_at = excluded.last_login_at
      RETURNING id`),
    byId: raw.prepare('SELECT * FROM customers WHERE id = ?'),
    setAddress: raw.prepare(`UPDATE customers SET addr_name = ?, addr_email = ?, addr_phone = ?, addr_line1 = ?, addr_line2 = ?,
      addr_city = ?, addr_state = ?, addr_pincode = ?, addr_updated_at = ? WHERE id = ?`),
    clearAddress: raw.prepare(`UPDATE customers SET addr_name = NULL, addr_email = NULL, addr_phone = NULL, addr_line1 = NULL, addr_line2 = NULL,
      addr_city = NULL, addr_state = NULL, addr_pincode = NULL, addr_updated_at = NULL WHERE id = ?`),
    // A customer's orders: placed while signed in, OR placed as a guest with their Google-verified email.
    orders: raw.prepare('SELECT * FROM orders WHERE customer_id = ? OR email = ? ORDER BY id DESC LIMIT ?'),
    orderByRef: raw.prepare('SELECT * FROM orders WHERE ref = ? AND (customer_id = ? OR email = ?)'),
    getLists: raw.prepare('SELECT cart_json, wishlist_json, updated_at FROM customer_lists WHERE customer_id = ?'),
    putLists: raw.prepare(`INSERT INTO customer_lists (customer_id, cart_json, wishlist_json, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (customer_id) DO UPDATE SET cart_json = excluded.cart_json, wishlist_json = excluded.wishlist_json, updated_at = excluded.updated_at`),
    activity: raw.prepare('INSERT INTO customer_activity (at, event, customer_id, ip, reason) VALUES (?, ?, ?, ?, ?)'),
    // Deleting an account: the customer's own rows go; orders stay (the shop must keep its sales records)
    // but are no longer linked to the account.
    deleteLists: raw.prepare('DELETE FROM customer_lists WHERE customer_id = ?'),
    deleteCustomer: raw.prepare('DELETE FROM customers WHERE id = ?'),
    unlinkOrders: raw.prepare('UPDATE orders SET customer_id = NULL WHERE customer_id = ?'),
    forgetActivity: raw.prepare('DELETE FROM customer_activity WHERE customer_id = ?'),
    activityPrune: raw.prepare('DELETE FROM customer_activity WHERE id <= (SELECT MAX(id) FROM customer_activity) - ?'),
  };

  let activityCount = 0;
  /** Adds a line to the customer sign-in log. Never throws (a log problem must not block sign-in). */
  function record(req, event, customerId = null, reason = '') {
    try {
      q.activity.run(now(), event, customerId, clientIp(req), String(reason).slice(0, 120));
      if ((activityCount += 1) % 100 === 0) q.activityPrune.run(ACTIVITY_KEEP);
    } catch (err) { log.error(`[account] could not write activity log: ${err.message}`); }
  }
  const now = () => new Date().toISOString();

  // ---------- Who is signed in ----------
  /** The signed-in customer's row, or null. Never throws. Slides the idle timeout forward. */
  function currentCustomer(req) {
    if (!loginAvailable) return null;
    try {
      const token = cookies.read(req, COOKIE);
      if (!token) return null;
      const s = sessions.get(token, 'customer', { idleMs: SESSION_IDLE_MS });
      if (!s) return null;
      const id = Number(s.subject);
      if (!Number.isSafeInteger(id) || id < 1) return null;
      const row = q.byId.get(id);
      if (!row) { sessions.destroy(token); return null; }
      return row;
    } catch (err) {
      log.error(`[account] session check failed: ${err.message}`);
      return null;
    }
  }

  function requireCustomer(req) {
    const c = currentCustomer(req);
    if (!c) throw new HttpError(401, 'SIGNED_OUT', 'Please sign in to continue.');
    return c;
  }

  const publicCustomer = (c) => ({ name: c.name, email: c.email });

  // ---------- Orders ----------
  function lines(o) {
    let items = [];
    try { items = JSON.parse(o.items_json); } catch { /* keep empty */ }
    return (Array.isArray(items) ? items : []).map((l) => ({
      name: l.name, subtitle: l.subtitle, variantLabel: l.variantLabel, qty: l.qty, unitPrice: l.unitPrice, lineTotal: l.lineTotal,
    }));
  }
  /** Only what the customer needs to see - no phone, street address, tokens or payment ids. */
  const publicOrder = (o) => ({
    ref: o.ref, createdAt: o.created_at, status: o.status, mode: o.mode,
    items: lines(o), subtotal: o.subtotal, shipping: o.shipping, total: o.total,
    shipTo: { city: o.city, state: o.state, pincode: o.pincode },
  });

  // ---------- Saved address ----------
  function publicAddress(c) {
    if (!c.addr_name) return null;
    return {
      name: c.addr_name, email: c.addr_email, phone: c.addr_phone, line1: c.addr_line1, line2: c.addr_line2 || '',
      city: c.addr_city, state: c.addr_state, pincode: c.addr_pincode,
    };
  }

  // ---------- Bag + wishlist (same rules as public/js/lib.js) ----------
  function sanitiseCart(items) {
    const cat = catalog.get();
    const max = cat.store.maxQtyPerItem;
    const merged = new Map();
    for (const it of items) {
      if (!it || typeof it !== 'object' || Array.isArray(it) || typeof it.id !== 'string') continue;
      const p = cat.productsById.get(it.id);
      if (!p || !p.inStock) continue;
      const variantId = typeof it.variantId === 'string' ? it.variantId : '';
      if (p.variants.length ? !p.variants.some((v) => v.id === variantId) : variantId !== '') continue;
      if (!Number.isInteger(it.qty) || it.qty < 1) continue;
      const key = `${p.id}::${variantId}`;
      const prev = merged.get(key);
      merged.set(key, { id: p.id, variantId, qty: Math.min(max, (prev ? prev.qty : 0) + it.qty) });
    }
    return [...merged.values()].slice(0, MAX_CART_LINES);
  }

  function sanitiseWishlist(ids) {
    const known = catalog.get().productsById;
    const out = new Set();
    for (const id of ids) {
      if (out.size >= MAX_WISHLIST) break;
      if (typeof id === 'string' && known.has(id)) out.add(id);
    }
    return [...out];
  }

  function readLists(customerId) {
    const row = q.getLists.get(customerId);
    if (!row) return { cart: [], wishlist: [], updatedAt: null };
    let cart = [];
    let wish = [];
    try { cart = JSON.parse(row.cart_json); } catch { /* keep empty */ }
    try { wish = JSON.parse(row.wishlist_json); } catch { /* keep empty */ }
    // Re-checked against today's catalogue: products may have been removed or sold out since.
    return {
      cart: sanitiseCart(Array.isArray(cart) ? cart : []),
      wishlist: sanitiseWishlist(Array.isArray(wish) ? wish : []),
      updatedAt: row.updated_at,
    };
  }

  // ---------- Handlers ----------
  function me(req, res) {
    const c = currentCustomer(req);
    sendJson(res, 200, {
      loginAvailable,
      googleClientId: loginAvailable ? config.googleClientId : '',
      customer: c ? publicCustomer(c) : null,
    });
  }

  async function login(req, res) {
    await limit(req, 'account-login', 10, 10 * 60_000);
    const body = await readJson(req, 8192);

    // Rotation: whatever session this browser had before is ended first; a successful sign-in
    // always gets a brand-new session token.
    const previous = cookies.read(req, COOKIE);
    if (previous) sessions.destroy(previous);

    let who;
    try {
      who = await ctx.verifyGoogle(body.credential);
    } catch (err) {
      // The reason stays in the server log; the browser only gets a generic answer.
      log.warn(`[account] Google sign-in rejected: ${err?.message || err}`);
      record(req, 'sign_in_failed', null, 'Google sign-in was not accepted');
      throw new HttpError(401, 'LOGIN_FAILED', 'We could not sign you in with Google. Please try again.');
    }
    const email = rules.normaliseEmail(who.email);
    if (!email) {
      log.warn('[account] Google sign-in rejected: unusable email address');
      record(req, 'sign_in_failed', null, 'unusable email address');
      throw new HttpError(401, 'LOGIN_FAILED', 'We could not sign you in with Google. Please try again.');
    }
    const name = rules.cleanText(who.name).slice(0, 80);

    const t = now();
    const { id } = q.upsert.get(who.sub, email, name, t, t);
    const token = sessions.create('customer', id, { ttlMs: SESSION_TTL_MS, idleMs: SESSION_IDLE_MS });
    cookies.set(res, COOKIE, token, { maxAgeS: SESSION_TTL_MS / 1000, sameSite: 'Lax' });
    log.info(`[account] customer ${id} signed in`);
    record(req, 'sign_in', id);
    sendJson(res, 200, { customer: publicCustomer(q.byId.get(id)) });
  }

  function logout(req, res) {
    // Always succeeds (signing out twice, or with an expired session, is fine) and always clears the cookie.
    const token = cookies.read(req, COOKIE);
    const who = token ? currentCustomer(req) : null;
    if (token) sessions.destroy(token);
    if (who) record(req, 'sign_out', who.id);
    cookies.clear(res, COOKIE, { sameSite: 'Lax' });
    sendJson(res, 200, { ok: true });
  }

  function listOrders(req, res) {
    const c = requireCustomer(req);
    const rows = q.orders.all(c.id, c.email, MAX_ORDERS_LISTED);
    sendJson(res, 200, { orders: rows.map(publicOrder) });
  }

  function oneOrder(req, res, ref) {
    const c = requireCustomer(req);
    const o = REF_RE.test(ref) ? q.orderByRef.get(ref, c.id, c.email) : null;
    // Same answer for "no such order" and "someone else's order".
    if (!o) throw new HttpError(404, 'NOT_FOUND', 'Order not found.');
    sendJson(res, 200, { order: publicOrder(o) });
  }

  function getAddress(req, res) {
    const c = requireCustomer(req);
    sendJson(res, 200, { address: publicAddress(c) });
  }

  async function putAddress(req, res) {
    await limit(req, 'account-write', 120, 60_000);
    const c = requireCustomer(req);
    const body = await readJson(req, 4096);
    const input = {};
    for (const k of ADDRESS_FIELDS) input[k] = body[k];
    const v = rules.validateDetails(input); // exactly the checkout rules (order notes are not saved)
    if (!v.ok) throw new HttpError(422, 'VALIDATION', 'Please check the highlighted fields.', { fields: v.errors });
    const a = v.values;
    q.setAddress.run(a.name, a.email, a.phone, a.line1, a.line2 || '', a.city, a.state, a.pincode, now(), c.id);
    sendJson(res, 200, { address: publicAddress(q.byId.get(c.id)) });
  }

  function deleteAddress(req, res) {
    const c = requireCustomer(req);
    q.clearAddress.run(c.id);
    sendJson(res, 200, { address: null });
  }

  /**
   * DELETE /api/account/me {confirm: "DELETE"} - removes the account: Google link, name, email, saved
   * address, synced bag and wishlist, sign-in history and every session on every device.
   * Orders are kept as the shop's sales records (unlinked from the account).
   */
  async function deleteAccount(req, res) {
    await limit(req, 'account-write', 120, 60_000);
    const c = requireCustomer(req);
    const body = await readJson(req, 512);
    if (body.confirm !== 'DELETE') throw new HttpError(400, 'CONFIRM_NEEDED', 'Please confirm that you want to delete your account.');
    raw.exec('BEGIN IMMEDIATE');
    try {
      q.unlinkOrders.run(c.id);
      q.deleteLists.run(c.id);
      q.forgetActivity.run(c.id);
      q.deleteCustomer.run(c.id);
      raw.exec('COMMIT');
    } catch (err) {
      try { raw.exec('ROLLBACK'); } catch { /* nothing to undo */ }
      throw err;
    }
    sessions.destroyAllFor('customer', c.id); // signed out everywhere
    cookies.clear(res, COOKIE, { sameSite: 'Lax' });
    log.info(`[account] customer ${c.id} deleted their account`);
    sendJson(res, 200, { ok: true });
  }

  function getLists(req, res) {
    const c = requireCustomer(req);
    sendJson(res, 200, readLists(c.id));
  }

  async function putLists(req, res) {
    await limit(req, 'account-write', 120, 60_000);
    const c = requireCustomer(req);
    const body = await readJson(req, 16 * 1024);
    if (!Array.isArray(body.cart) || !Array.isArray(body.wishlist)) throw new HttpError(400, 'BAD_REQUEST', 'The request was not valid.');
    const cart = sanitiseCart(body.cart);
    const wish = sanitiseWishlist(body.wishlist);
    q.putLists.run(c.id, JSON.stringify(cart), JSON.stringify(wish), now());
    sendJson(res, 200, readLists(c.id));
  }

  // ---------- Live visitors ----------
  /**
   * POST /api/account/ping {visitor, page, leaving?} - "this shop tab is open on <page>".
   * Feeds the admin page's live-visitor panel. Kept in memory only (server/lib/presence.js).
   * Uses currentCustomer() WITHOUT extending anything: a ping is not a customer action.
   */
  async function ping(req, res) {
    // Generous: many shoppers can share one internet address (mobile networks, offices).
    await limit(req, 'presence', 1200, 60_000); // ~600 open tabs on one address (each pings twice a minute)
    const body = await readJson(req, 512);
    if (body.leaving === true) presence.leave(body.visitor);
    else {
      const token = loginAvailable ? cookies.read(req, COOKIE) : null;
      const s = token ? sessions.get(token, 'customer') : null; // no idleMs: does not keep a session alive
      const id = s ? Number(s.subject) : null;
      presence.ping(body.visitor, { page: body.page, customerId: Number.isSafeInteger(id) && id > 0 ? id : null });
      // Daily totals for the Dashboard's visitor statistics (no visitor id or address is stored).
      const ownHost = config.publicOrigin ? new URL(config.publicOrigin).hostname : String(req.headers.host || '').replace(/:\d+$/, '');
      ctx.analytics?.record(body.visitor, cleanPage(body.page), cleanSource(body.source, ownHost));
    }
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
  }

  // ---------- Routing ----------
  const ROUTES = new Map([
    ['POST /api/account/login', login],
    ['POST /api/account/logout', logout],
    ['GET /api/account/orders', listOrders],
    ['GET /api/account/address', getAddress],
    ['PUT /api/account/address', putAddress],
    ['DELETE /api/account/address', deleteAddress],
    ['GET /api/account/lists', getLists],
    ['PUT /api/account/lists', putLists],
    ['DELETE /api/account/me', deleteAccount],
  ]);

  return {
    appRoutes: [],

    async handleApi(req, res, pathname) {
      const route = `${req.method} ${pathname}`;
      if (route === 'GET /api/account/me') { me(req, res); return true; }
      if (route === 'POST /api/account/ping') { await ping(req, res); return true; }
      const handler = ROUTES.get(route);
      const refMatch = req.method === 'GET' ? ORDER_REF_PATH.exec(pathname) : null;
      if (!handler && !refMatch) return false;
      if (!loginAvailable) throw new HttpError(503, 'LOGIN_DISABLED', 'Customer sign-in is not available right now.');
      if (handler) await handler(req, res);
      else oneOrder(req, res, refMatch[1]);
      return true;
    },

    customerIdFor(req) {
      try {
        const c = currentCustomer(req);
        return c && Number.isSafeInteger(c.id) ? c.id : null;
      } catch {
        return null;
      }
    },
  };
}
