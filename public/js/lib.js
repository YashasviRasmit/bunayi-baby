// Core helpers: safe HTML templating, API client, catalogue, bag and wishlist state.
import { shippingFor, MAX_CART_LINES } from './shared/rules.js';

// ---------- Safe HTML ----------
// Every value interpolated into html`...` is escaped unless it is itself the result of
// html`...` (or raw() for our own static SVG). This is the site's XSS guard.
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);

class Safe {
  constructor(s) { this.s = s; }
  toString() { return this.s; }
}
const render = (v) => {
  if (v instanceof Safe) return v.s;
  if (Array.isArray(v)) return v.map(render).join('');
  if (v === null || v === undefined || v === false || v === true) return '';
  return esc(v);
};
export const raw = (s) => new Safe(String(s));
export function html(strings, ...values) {
  let out = '';
  strings.forEach((s, i) => { out += s; if (i < values.length) out += render(values[i]); });
  return new Safe(out);
}
export function mount(el, content) {
  if (!(content instanceof Safe)) throw new TypeError('mount() only accepts html`...` content');
  el.innerHTML = content.s;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
export const money = (n) => inr.format(n);

// ---------- Events ----------
const listeners = new Map();
export const on = (name, fn) => { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); };
export const emit = (name, data) => { for (const fn of listeners.get(name) || []) fn(data); };

// ---------- API ----------
export class ApiError extends Error {
  constructor(status, code, message, fields) { super(message); this.status = status; this.code = code; this.fields = fields; }
}
async function request(method, url, body, { keepalive = false } = {}) {
  let res;
  // Manual timeout (AbortSignal.timeout is missing on older phones).
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
      keepalive, // lets a last save finish while the page is being closed
    });
  } catch {
    throw new ApiError(0, 'NETWORK', 'We could not reach the shop. Please check your connection and try again.');
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    const e = data?.error || {};
    throw new ApiError(res.status, e.code || 'ERROR', e.message || 'Something went wrong. Please try again.', e.fields);
  }
  return data;
}
export const api = {
  get: (url) => request('GET', url),
  post: (url, body) => request('POST', url, body),
  put: (url, body, opts) => request('PUT', url, body, opts),
  del: (url, body) => request('DELETE', url, body),
};

// ---------- Local storage (never trusted: always re-validated against the catalogue) ----------
const readStore = (key, fallback) => {
  try { const v = JSON.parse(localStorage.getItem(key)); return v ?? fallback; } catch { return fallback; }
};
const writeStore = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode / full */ } };
const CART_KEY = 'bunayi.cart.v1';
const WISH_KEY = 'bunayi.wishlist.v1';
export const MAX_WISHLIST = 200; // same limit as the server (server/routes/account.js)

// ---------- The last order started on this device ----------
// Kept so a customer who lost signal right after paying can find the order again (and is not asked to
// pay twice). Only the order number and its private link, for 3 days.
const LAST_ORDER_KEY = 'bunayi.lastOrder.v1';
const LAST_ORDER_MS = 3 * 24 * 60 * 60 * 1000;
export const lastOrder = {
  remember: (ref, token) => writeStore(LAST_ORDER_KEY, { ref, token, at: Date.now() }),
  get() {
    const o = readStore(LAST_ORDER_KEY, null);
    const ok = o && typeof o.ref === 'string' && /^[A-Za-z0-9_-]{43}$/.test(o.token || '') && Date.now() - o.at < LAST_ORDER_MS;
    return ok ? o : null;
  },
  forget: () => { try { localStorage.removeItem(LAST_ORDER_KEY); } catch { /* ignore */ } },
};

// ---------- Customer account (filled in by account.js; read by any view) ----------
// known: the server has answered; loginAvailable: Google sign-in is switched on; customer: { name, email } or null.
export const account = { known: false, failed: false, loginAvailable: false, clientId: '', customer: null };

// ---------- Catalogue ----------
export const state = { catalog: null, byId: new Map(), collections: new Map() };

/** The server embeds the catalogue in the page so the first screen needs no extra round trip. */
function embeddedCatalog() {
  const el = document.getElementById('boot-data');
  if (!el) return null;
  el.remove(); // use once; later refreshes always ask the server
  try { const c = JSON.parse(el.textContent); return c && Array.isArray(c.products) ? c : null; } catch { return null; }
}

export async function loadCatalog() {
  const c = embeddedCatalog() || await api.get('/api/catalog');
  state.catalog = c;
  state.byId = new Map(c.products.map((p) => [p.id, p]));
  state.collections = new Map(c.collections.map((x) => [x.id, x]));
  cart.load();
  wishlist.load();
  return c;
}

export const TAGS = { keychains: 'Keychains', floral: 'Floral Collection', characters: 'Cute Characters' };

/**
 * Each product type (tag) has its own page. If you add a page here, also add its address to
 * APP_ROUTES in server/server.js and STATIC_PAGES in server/lib/presence.js.
 */
export const CATEGORIES = [
  { tag: 'keychains', path: '/keychains', kicker: 'clip on a little joy', blurb: 'Tiny crochet friends for your keys, bags and zips - strawberries, sunflowers, turtles and more.' },
  { tag: 'floral', path: '/floral-collection', kicker: 'blooms that never wilt', blurb: 'Sunflowers, daisies, roses and mini bouquets, stitched petal by petal.' },
  { tag: 'characters', path: '/cute-characters', kicker: 'little companions', blurb: 'Turtles, butterflies, ladybugs and other tiny friends with big personalities.' },
];
export const categoryPath = (tag) => CATEGORIES.find((c) => c.tag === tag)?.path || null;

// ---------- Bag ----------
const keyOf = (id, variantId) => `${id}::${variantId || ''}`;

function sanitiseCart(items) {
  const max = state.catalog.store.maxQtyPerItem;
  const merged = new Map();
  if (!Array.isArray(items)) return [];
  for (const it of items) {
    if (!it || typeof it !== 'object' || typeof it.id !== 'string') continue;
    const p = state.byId.get(it.id);
    if (!p || !p.inStock) continue;
    const variantId = typeof it.variantId === 'string' ? it.variantId : '';
    if (p.variants.length ? !p.variants.some((v) => v.id === variantId) : variantId !== '') continue;
    const qty = Math.floor(Number(it.qty));
    if (!Number.isFinite(qty) || qty < 1) continue;
    const key = keyOf(p.id, variantId);
    const prev = merged.get(key);
    merged.set(key, { id: p.id, variantId, qty: Math.min(max, (prev ? prev.qty : 0) + qty) });
  }
  return [...merged.values()].slice(0, MAX_CART_LINES);
}

export const cart = {
  items: [],
  load() { this.items = sanitiseCart(readStore(CART_KEY, [])); },
  _commit() { this.items = sanitiseCart(this.items); writeStore(CART_KEY, this.items); emit('cart'); },
  /** Returns 'added', 'capped' (already at the per-item limit) or 'full'. */
  add(id, variantId = '', qty = 1) {
    const max = state.catalog.store.maxQtyPerItem;
    const existing = this.items.find((i) => i.id === id && i.variantId === variantId);
    if (existing) {
      if (existing.qty >= max) return 'capped';
      existing.qty = Math.min(max, existing.qty + qty);
    } else {
      if (this.items.length >= MAX_CART_LINES) return 'full';
      this.items.push({ id, variantId, qty: Math.min(max, qty) });
    }
    this._commit();
    return 'added';
  },
  setQty(key, qty) {
    const item = this.items.find((i) => keyOf(i.id, i.variantId) === key);
    if (!item) return;
    if (qty < 1) return this.remove(key);
    item.qty = qty;
    this._commit();
  },
  remove(key) { this.items = this.items.filter((i) => keyOf(i.id, i.variantId) !== key); this._commit(); },
  clear() { this.items = []; this._commit(); },
  /** Replaces the whole bag (used by account sync); the items are re-checked like everything else. */
  replace(items) { this.items = sanitiseCart(items); this._commit(); },
  count() { return this.items.reduce((n, i) => n + i.qty, 0); },
  lines() {
    return this.items.map((i) => {
      const product = state.byId.get(i.id);
      const variant = product.variants.find((v) => v.id === i.variantId) || null;
      return { key: keyOf(i.id, i.variantId), product, variant, qty: i.qty, unitPrice: product.price, lineTotal: product.price * i.qty };
    });
  },
  totals() {
    const subtotal = this.lines().reduce((s, l) => s + l.lineTotal, 0);
    const shipping = shippingFor(subtotal, state.catalog.store.shipping);
    return { subtotal, shipping, total: subtotal + shipping };
  },
};

// ---------- Wishlist ----------
const sanitiseWishlist = (v) => new Set([...new Set((Array.isArray(v) ? v : []).filter((id) => typeof id === 'string' && state.byId.has(id)))].slice(0, MAX_WISHLIST));

export const wishlist = {
  ids: new Set(),
  load() { this.ids = sanitiseWishlist(readStore(WISH_KEY, [])); },
  has(id) { return this.ids.has(id); },
  /** Returns true (saved), false (removed) or null (the wishlist is full). */
  toggle(id) {
    if (!state.byId.has(id)) return false;
    if (this.ids.has(id)) this.ids.delete(id);
    else if (this.ids.size >= MAX_WISHLIST) return null;
    else this.ids.add(id);
    writeStore(WISH_KEY, [...this.ids]);
    emit('wishlist');
    return this.ids.has(id);
  },
  /** Replaces the whole wishlist (used by account sync). */
  replace(ids) { this.ids = sanitiseWishlist(ids); writeStore(WISH_KEY, [...this.ids]); emit('wishlist'); },
  products() { return [...this.ids].map((id) => state.byId.get(id)).filter(Boolean); },
};

// Keep several open tabs in step with each other.
window.addEventListener('storage', (e) => {
  if (!state.catalog) return;
  if (e.key === CART_KEY) { cart.load(); emit('cart'); }
  if (e.key === WISH_KEY) { wishlist.load(); emit('wishlist'); }
});

// ---------- Navigation request (handled by the router in app.js) ----------
export const go = (url, opts = {}) => emit('navigate', { url, ...opts });
