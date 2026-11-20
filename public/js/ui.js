// Site shell (header, footer, drawers, search, toasts) and shared building blocks.
import { html, raw, mount, $, $$, state, cart, wishlist, money, TAGS, CATEGORIES } from './lib.js';
import { icon, art, flowerMark } from './art.js';

// ---------- Building blocks ----------
const TONES = ['blush', 'butter', 'sage'];
const toneOf = (id = '') => TONES[[...id].reduce((n, ch) => n + ch.charCodeAt(0), 0) % TONES.length];

/** A product photo, or a soft "photo coming soon" tile until the real photo is added. */
export const SIZES = {
  card: '(min-width: 1040px) 280px, (min-width: 720px) 31vw, 46vw',
  hero: '(min-width: 900px) 24vw, 46vw',
  wide: '(min-width: 980px) 40vw, 94vw',
  main: '(min-width: 860px) 48vw, 94vw',
  half: '(min-width: 900px) 26vw, 52vw',
};

/** Lets the browser pick the 480, 800 or 1200 px WebP that best fits the space and screen. */
export function srcsetOf(product, index = 0) {
  const large = product.images[index];
  const small = product.imagesSmall?.[index];
  const medium = product.imagesMedium?.[index];
  if (!small || small === large) return '';
  return `${small} 480w, ${medium && medium !== large ? `${medium} 800w, ` : ''}${large} 1200w`;
}

/**
 * A product photo, or a soft "photo coming soon" tile until the real photo is added.
 * Photos below the first screen are lazy-loaded; `thumb` uses the small file for tiny slots.
 */
export function media(product, { index = 0, eager = false, alt, cls = '', sizes = SIZES.card, thumb = false, priority = false } = {}) {
  const large = product?.images?.[index];
  if (large) {
    const small = product.imagesSmall?.[index] || large;
    const srcset = thumb ? '' : srcsetOf(product, index);
    return html`<img class="${cls}" src="${thumb ? small : large}" ${srcset ? html`srcset="${srcset}" sizes="${sizes}"` : ''} alt="${alt ?? `${product.name} ${product.subtitle}`.trim()}" loading="${eager ? 'eager' : 'lazy'}" decoding="async" ${priority ? raw('fetchpriority="high"') : ''}>`;
  }
  const label = product ? `${product.name}: photo coming soon` : 'Photo coming soon';
  return html`<div class="ph ph-${toneOf(product?.id)} ${cls}" role="img" aria-label="${label}">${art.placeholder}<span aria-hidden="true">photo coming soon</span></div>`;
}

export function wishButton(p, cls = '') {
  const on = wishlist.has(p.id);
  return html`<button type="button" class="wish ${cls}" data-action="wish" data-id="${p.id}" aria-pressed="${on ? 'true' : 'false'}" aria-label="${on ? 'Remove' : 'Save'} ${p.name} ${on ? 'from' : 'to'} wishlist">${icon('heart')}</button>`;
}

export function productCard(p, { eager = false } = {}) {
  const href = `/product/${p.id}`;
  const hasOptions = p.variants.length > 0;
  return html`
    <article class="card reveal" data-id="${p.id}" ${p.images[1] ? raw('data-alt') : ''}>
      <div class="card-media">
        <a href="${href}" tabindex="-1" aria-hidden="true">
          ${media(p, { eager })}
        </a>
        ${p.badge ? html`<span class="badge">${p.badge}</span>` : ''}
        ${wishButton(p)}
      </div>
      <div class="card-body">
        <h3 class="card-title"><a href="${href}">${p.name}</a></h3>
        <p class="card-sub">${p.subtitle}</p>
        <div class="card-row">
          <span class="price">${money(p.price)}</span>
          ${!p.inStock
            ? html`<span class="soldout">Sold out</span>`
            : hasOptions
              ? html`<a class="quick" href="${href}" aria-label="Options for ${p.name} (choose a colour)">${icon('arrow')}<span>Options</span></a>`
              : html`<button type="button" class="quick" data-action="quick-add" data-id="${p.id}" aria-label="Add ${p.name} to bag">${icon('plus')}<span>Add</span></button>`}
        </div>
      </div>
    </article>`;
}

/** `eager`: how many of the first photos load straight away (those near the top of the screen). */
export const productGrid = (products, { eager = 0 } = {}) => html`<div class="grid">${products.map((p, i) => productCard(p, { eager: i < eager }))}</div>`;

export const sectionHead = (kicker, title, sub) => html`
  <header class="section-head reveal">
    ${kicker ? html`<p class="script">${kicker}</p>` : ''}
    <h2>${title}</h2>
    ${sub ? html`<p class="section-sub">${sub}</p>` : ''}
  </header>`;

// ---------- Header ----------
const NAV = [
  ['/', 'Home'], ['/shop', 'Shop All'],
  ...CATEGORIES.map((c) => [c.path, TAGS[c.tag]]),
  ['/custom-orders', 'Custom Orders'],
  ['/our-story', 'Our Story'],
];

const logo = html`<a class="logo" href="/" aria-label="Bunayi Baby, home">${flowerMark}<span>bunayi baby</span></a>`;
const countBadge = (kind, n) => html`<span class="count" data-count="${kind}" ${n ? '' : raw('hidden')}>${n}</span>`;

export function renderShell() {
  mount($('#site-header'), html`
    <div class="wrap nav">
      <button type="button" class="icon-btn nav-toggle" data-action="open-panel" data-target="menu" aria-label="Open menu">${icon('menu')}</button>
      ${logo}
      <nav class="nav-links" aria-label="Main">
        ${NAV.map(([href, label]) => html`<a href="${href}" data-nav="${href}">${label}</a>`)}
      </nav>
      <div class="nav-actions">
        <button type="button" class="icon-btn" data-action="open-panel" data-target="search" aria-label="Search">${icon('search')}</button>
        <a class="icon-btn hide-sm" href="/account" aria-label="Your account and orders">${icon('user')}</a>
        <a class="icon-btn" href="/wishlist" aria-label="Wishlist">${icon('heart')}${countBadge('wishlist', wishlist.ids.size)}</a>
        <button type="button" class="icon-btn" data-action="open-panel" data-target="cart" aria-label="Open shopping bag">${icon('bag')}${countBadge('cart', cart.count())}</button>
      </div>
    </div>`);

  const { social, contactEmail } = state.catalog.store;
  const socials = [
    social.instagram && ['instagram', 'Instagram', social.instagram],
    social.pinterest && ['pinterest', 'Pinterest', social.pinterest],
    social.whatsapp && ['whatsapp', 'WhatsApp', `https://wa.me/${social.whatsapp}`],
  ].filter(Boolean);

  mount($('#site-footer'), html`
    <div class="scallop" aria-hidden="true"></div>
    <div class="wrap footer-grid">
      <div class="footer-brand">
        ${logo}
        <p class="script">A Little Love, Stitched Into Every Loop.</p>
        <div class="socials">
          ${socials.length
            ? socials.map(([name, label, href]) => html`<a class="icon-btn ring" href="${href}" target="_blank" rel="noopener noreferrer" aria-label="${label} (opens in a new tab)">${icon(name)}</a>`)
            : html`<span class="muted small">Instagram · Pinterest · WhatsApp links coming soon</span>`}
        </div>
      </div>
      <nav aria-label="Quick links">
        <h2 class="foot-h">Quick Links</h2>
        <a href="/">Home</a><a href="/shop">Shop All</a><a href="/our-story">Our Story</a><a href="/custom-orders">Custom Orders</a><a href="/contact">Contact Us</a>
      </nav>
      <nav aria-label="Customer support">
        <h2 class="foot-h">Customer Support</h2>
        <a href="/shipping">Shipping Information</a><a href="/returns">Returns and Refunds</a><a href="/faqs">FAQs</a>
        <a href="/privacy">Privacy Policy</a><a href="/terms">Terms and Conditions</a>
      </nav>
      <div class="newsletter">
        <h2 class="foot-h">Newsletter</h2>
        <p>Get a little dose of handmade happiness in your inbox.</p>
        <form data-form="newsletter" novalidate>
          <label class="sr-only" for="nl-email">Email address</label>
          <input id="nl-email" name="email" type="email" autocomplete="email" maxlength="254" placeholder="you@example.com" required>
          <button class="btn btn-primary" type="submit">Subscribe</button>
          <p class="form-msg" role="status" aria-live="polite"></p>
        </form>
        ${contactEmail ? html`<p class="small muted">Say hello: <a href="mailto:${contactEmail}">${contactEmail}</a></p>` : ''}
      </div>
    </div>
    <div class="wrap footer-base"><p>© 2026 Bunayi Baby. Made with love, one stitch at a time.</p></div>`);

  mount($('#overlays'), html`
    <div class="scrim" data-action="close-panel" hidden></div>

    <aside class="panel drawer" data-panel="cart" role="dialog" aria-modal="true" aria-label="Shopping bag" tabindex="-1" hidden>
      <header class="panel-head">
        <h2>Your Bag</h2>
        <button type="button" class="icon-btn" data-action="close-panel" aria-label="Close bag">${icon('close')}</button>
      </header>
      <div class="panel-body" data-cart-body></div>
    </aside>

    <aside class="panel menu" data-panel="menu" role="dialog" aria-modal="true" aria-label="Menu" tabindex="-1" hidden>
      <header class="panel-head">
        ${logo}
        <button type="button" class="icon-btn" data-action="close-panel" aria-label="Close menu">${icon('close')}</button>
      </header>
      <nav class="menu-links" aria-label="Mobile">
        ${NAV.map(([href, label]) => html`<a href="${href}">${label}</a>`)}
        <a href="/account">Account &amp; Orders</a>
        <a href="/wishlist">Wishlist</a>
        <a href="/contact">Contact Us</a>
      </nav>
      ${art.loops('menu-loops')}
    </aside>

    <section class="panel search" data-panel="search" role="dialog" aria-modal="true" aria-label="Search" tabindex="-1" hidden>
      <div class="wrap">
        <form class="search-form" data-form="search" role="search">
          ${icon('search')}
          <label class="sr-only" for="search-input">Search products</label>
          <input id="search-input" name="q" type="search" maxlength="60" autocomplete="off" placeholder="Search strawberries, flowers, turtles…" data-autofocus>
          <button type="button" class="icon-btn" data-action="close-panel" aria-label="Close search">${icon('close')}</button>
        </form>
        <div class="search-results" data-search-results aria-live="polite"></div>
      </div>
    </section>

    <div class="toasts" role="status" aria-live="polite"></div>
    ${state.catalog.checkout.reason === 'PRICES_NOT_FINAL' ? html`<div class="preview-pill" role="note">Preview mode · sample prices · ordering off</div>` : ''}`);

  renderCartBody();
  updateCounts();
}

// ---------- Bag drawer ----------
export function qtyStepper(key, qty, name) {
  const max = state.catalog.store.maxQtyPerItem;
  return html`
    <div class="stepper" role="group" aria-label="Quantity for ${name}">
      <button type="button" data-action="qty" data-key="${key}" data-delta="-1" aria-label="Decrease quantity">${icon('minus')}</button>
      <span aria-live="polite">${qty}</span>
      <button type="button" data-action="qty" data-key="${key}" data-delta="1" aria-label="Increase quantity" ${qty >= max ? raw('disabled') : ''}>${icon('plus')}</button>
    </div>`;
}

export function cartLine(l) {
  return html`
    <li class="line">
      <a class="line-media" href="/product/${l.product.id}" tabindex="-1" aria-hidden="true">${media(l.product, { thumb: true })}</a>
      <div class="line-info">
        <a class="line-title" href="/product/${l.product.id}">${l.product.name}</a>
        <p class="muted small">${l.product.subtitle}${l.variant ? html` · ${l.variant.label}` : ''}</p>
        <div class="line-row">
          ${qtyStepper(l.key, l.qty, l.product.name)}
          <button type="button" class="link small" data-action="remove" data-key="${l.key}" aria-label="Remove ${l.product.name} from bag">Remove</button>
        </div>
      </div>
      <span class="line-price">${money(l.lineTotal)}</span>
    </li>`;
}

export function renderCartBody() {
  const el = $('[data-cart-body]');
  if (!el) return;
  const lines = cart.lines();
  if (!lines.length) {
    mount(el, html`
      <div class="empty">
        ${art.yarn('empty-art')}
        <p class="script">your bag is feeling light</p>
        <p class="muted">Add a little something handmade.</p>
        <a class="btn btn-primary" href="/shop">Shop the Collection</a>
      </div>`);
    return;
  }
  const t = cart.totals();
  mount(el, html`
    <ul class="lines">${lines.map(cartLine)}</ul>
    <div class="drawer-foot">
      <div class="sum-row"><span>Subtotal</span><strong>${money(t.subtotal)}</strong></div>
      <p class="muted small">Shipping is worked out at checkout.</p>
      <a class="btn btn-primary btn-block" href="/checkout">Checkout</a>
      <button type="button" class="btn btn-ghost btn-block" data-action="close-panel">Continue Shopping</button>
    </div>`);
}

export function updateCounts() {
  for (const [kind, n] of [['cart', cart.count()], ['wishlist', wishlist.ids.size]]) {
    for (const el of $$(`[data-count="${kind}"]`)) {
      const changed = el.textContent !== String(n);
      el.textContent = String(n);
      el.hidden = n === 0;
      if (changed && n > 0) { el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); }
    }
  }
}

export function syncWishButtons() {
  for (const btn of $$('[data-action="wish"]')) {
    const p = state.byId.get(btn.dataset.id);
    if (!p) continue;
    const on = wishlist.has(p.id);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.setAttribute('aria-label', `${on ? 'Remove' : 'Save'} ${p.name} ${on ? 'from' : 'to'} wishlist`);
  }
}

export function markActiveNav() {
  // Pages are matched by address only, so a sorted category page (?sort=...) stays highlighted.
  const here = location.pathname.length > 1 ? location.pathname.replace(/\/+$/, '') : location.pathname;
  for (const a of $$('[data-nav]')) {
    if (a.dataset.nav === here) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
}

// ---------- Panels (drawer / menu / search) ----------
let activePanel = null;
let lastFocus = null;
const background = () => [$('#site-header'), $('#main'), $('#site-footer'), $('.announce')];

export function openPanel(name) {
  const el = $(`[data-panel="${name}"]`);
  if (!el || activePanel === el) return;
  if (activePanel) closePanel({ restoreFocus: false }); else lastFocus = document.activeElement;
  activePanel = el;
  el.hidden = false;
  $('.scrim').hidden = false;
  void el.offsetWidth; // let the browser register the starting position so the slide animates
  el.classList.add('open');
  $('.scrim').classList.add('open');
  background().forEach((n) => { if (n) n.inert = true; });
  document.body.classList.add('locked');
  (el.querySelector('[data-autofocus]') || el).focus({ preventScroll: true });
}

export function closePanel({ restoreFocus = true } = {}) {
  const el = activePanel;
  if (!el) return;
  activePanel = null;
  el.classList.remove('open');
  $('.scrim').classList.remove('open');
  background().forEach((n) => { if (n) n.inert = false; });
  document.body.classList.remove('locked');
  setTimeout(() => {
    if (activePanel !== el) el.hidden = true;
    if (!activePanel) $('.scrim').hidden = true;
  }, 280);
  if (restoreFocus && lastFocus?.isConnected) lastFocus.focus({ preventScroll: true });
}

export const panelOpen = () => Boolean(activePanel);

// ---------- Toasts ----------
export function toast(message) {
  const host = $('.toasts');
  if (!host) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message; // textContent: never interpreted as HTML
  host.append(el);
  while (host.children.length > 3) host.firstElementChild.remove();
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, 2600);
}

// ---------- Search ----------
export function searchProducts(query) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!terms.length) return [];
  return state.catalog.products.filter((p) => {
    const hay = [p.name, p.subtitle, p.description, state.collections.get(p.collection)?.title, ...p.tags.map((t) => TAGS[t]), ...p.variants.map((v) => v.label)].join(' ').toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

export function renderSearchResults(query) {
  const el = $('[data-search-results]');
  if (!el) return;
  const q = query.trim();
  if (!q) { mount(el, html`<p class="muted small">Try “strawberry”, “flower” or “turtle”.</p>`); return; }
  const found = searchProducts(q);
  if (!found.length) { mount(el, html`<p class="muted">Nothing matched “${q}”. <a href="/shop">Browse everything</a> instead?</p>`); return; }
  mount(el, html`
    <ul class="search-list">
      ${found.slice(0, 5).map((p) => html`
        <li><a href="/product/${p.id}">
          <span class="search-thumb">${media(p, { thumb: true })}</span>
          <span><strong>${p.name}</strong><br><span class="muted small">${p.subtitle}</span></span>
          <span class="price">${money(p.price)}</span>
        </a></li>`)}
    </ul>
    <a class="link" href="/shop?q=${encodeURIComponent(q)}">See all ${found.length} result${found.length === 1 ? '' : 's'} ${icon('arrow')}</a>`);
}
