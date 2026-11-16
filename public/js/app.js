// Boot, router and global interactions.
import { html, mount, $, $$, state, cart, wishlist, api, on, go, loadCatalog, CATEGORIES, categoryPath } from './lib.js';
import {
  renderShell, renderCartBody, updateCounts, syncWishButtons, markActiveNav,
  openPanel, closePanel, panelOpen, toast, renderSearchResults, srcsetOf, SIZES,
} from './ui.js';
import { homeView, shopView, categoryView, productView, wishlistView, orderView, storyView, customView, infoView, notFoundView } from './views.js';
import { checkoutView } from './checkout.js';
import { accountView, whenReady } from './account.js';
import { normaliseEmail } from './shared/rules.js';
import { startPresence, trackPage } from './presence.js';

const main = $('#main');
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const ROUTES = [
  [/^\/$/, homeView],
  [/^\/shop$/, shopView],
  ...CATEGORIES.map((c) => [new RegExp(`^${c.path}$`), categoryView(c.tag)]),
  [/^\/product\/(?<id>[a-z0-9-]{1,60})$/, productView],
  [/^\/wishlist$/, wishlistView],
  [/^\/checkout$/, checkoutView],
  [/^\/order\/(?<token>[A-Za-z0-9_-]{43})$/, orderView],
  [/^\/account$/, accountView],
  [/^\/our-story$/, storyView],
  [/^\/custom-orders$/, customView],
  ...['contact', 'shipping', 'returns', 'faqs', 'privacy', 'terms'].map((k) => [new RegExp(`^/${k}$`), infoView(k)]),
];

// ---------- Scroll reveal ----------
// IntersectionObserver reveals sections without forcing the browser to measure the page.
// Safety net: if the observer never reports back (some embedded / background views), fall back
// to a plain scroll check so content can never stay hidden. Reduced motion: no animation at all.
let observer = null;
let observerAlive = false;
let pending = null; // used only in fallback mode
if (!reduceMotion) document.documentElement.classList.add('js-reveal');
if (!reduceMotion && 'IntersectionObserver' in window) {
  observer = new IntersectionObserver((entries) => {
    observerAlive = true;
    for (const e of entries) if (e.isIntersecting) { e.target.classList.add('in'); observer.unobserve(e.target); }
  }, { rootMargin: '0px 0px -6% 0px' });
}
function checkReveals() {
  if (!pending || !pending.length) return;
  const limit = window.innerHeight * 0.94;
  pending = pending.filter((el) => {
    if (!el.isConnected) return false;
    if (el.getBoundingClientRect().top > limit) return true;
    el.classList.add('in');
    return false;
  });
}
function useScrollFallback() {
  if (pending) return;
  if (observer) { observer.disconnect(); observer = null; }
  pending = $$('.reveal:not(.in)', main);
  window.addEventListener('scroll', checkReveals, { passive: true });
  window.addEventListener('resize', checkReveals, { passive: true });
  setInterval(checkReveals, 700);
  checkReveals();
}
function watchReveals() {
  if (reduceMotion) return;
  if (pending) { pending = $$('.reveal:not(.in)', main); checkReveals(); return; }
  if (!observer) return useScrollFallback();
  for (const el of $$('.reveal:not(.in)', main)) observer.observe(el);
  if (!observerAlive) setTimeout(() => { if (!observerAlive) useScrollFallback(); }, 1500);
}

// ---------- Second product photo: fetched only when a mouse actually hovers the card ----------
document.addEventListener('pointerover', (e) => {
  if (e.pointerType !== 'mouse') return;
  const card = e.target.closest?.('.card[data-alt]');
  if (!card) return;
  card.removeAttribute('data-alt');
  const p = state.byId.get(card.dataset.id);
  const holder = $('.card-media a', card);
  if (!p || !p.images[1] || !holder) return;
  const img = new Image();
  img.className = 'card-alt';
  img.alt = '';
  img.decoding = 'async';
  const set = srcsetOf(p, 1);
  if (set) { img.sizes = SIZES.card; img.srcset = set; }
  img.src = p.images[1];
  holder.append(img);
});

// ---------- Router ----------
let firstRender = true;
function render({ soft = false } = {}) {
  const url = new URL(location.href);
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
  // Old links like /shop?tag=keychains now have their own page (/keychains): move there.
  if (path === '/shop') {
    const tag = url.searchParams.get('tag');
    const onlyTagAndSort = [...url.searchParams.keys()].every((k) => k === 'tag' || k === 'sort');
    if (tag && onlyTagAndSort && categoryPath(tag)) {
      const sort = url.searchParams.get('sort');
      history.replaceState(null, '', sort ? `${categoryPath(tag)}?sort=${encodeURIComponent(sort)}` : categoryPath(tag));
      return render({ soft });
    }
  }
  const focusId = soft ? document.activeElement?.id : '';
  let view = notFoundView();
  for (const [re, make] of ROUTES) {
    const m = re.exec(path);
    if (m) { view = make({ params: m.groups || {}, query: url.searchParams }); break; }
  }
  document.title = view.title ? `${view.title} · Bunayi Baby` : 'Bunayi Baby · Handmade Crochet Treasures';
  mount(main, view.body);
  view.after?.(main);
  markActiveNav();
  trackPage();
  watchReveals();
  if (soft) {
    const el = focusId && document.getElementById(focusId);
    if (el) { el.focus({ preventScroll: true }); if (el.type === 'search') { const n = el.value.length; try { el.setSelectionRange(n, n); } catch { /* not supported */ } } }
  } else {
    // No fade on the very first screen: it should paint as early as possible.
    if (firstRender) firstRender = false;
    else { main.classList.remove('view-enter'); void main.offsetWidth; main.classList.add('view-enter'); }
    window.scrollTo(0, 0);
  }
}

function navigate(target, { replace = false, soft = false, focus = true } = {}) {
  const url = new URL(target, location.origin);
  if (url.origin !== location.origin) return; // never route to another site
  const next = url.pathname + url.search;
  if (replace || soft || next === location.pathname + location.search) history.replaceState(null, '', next);
  else history.pushState(null, '', next);
  closePanel({ restoreFocus: false });
  render({ soft });
  if (!soft && focus) main.focus({ preventScroll: true });
}
on('navigate', ({ url, ...opts }) => navigate(url, opts));
window.addEventListener('popstate', () => { closePanel({ restoreFocus: false }); render(); });

// Turn ordinary same-site links into in-app navigation.
document.addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target.closest('a[href]');
  if (!a || a.target || a.hasAttribute('download')) return;
  const url = new URL(a.href, location.href);
  if (url.origin !== location.origin || /^\/(api|images|css|js)\//.test(url.pathname)) return;
  if (url.hash && url.pathname === location.pathname && url.search === location.search) return;
  e.preventDefault();
  navigate(url.pathname + url.search, { soft: a.hasAttribute('data-soft') });
});

// ---------- Global actions ----------
const actions = {
  'open-panel': (el) => {
    openPanel(el.dataset.target);
    if (el.dataset.target === 'search') renderSearchResults($('#search-input').value);
  },
  'close-panel': () => closePanel(),
  wish: (el) => {
    const p = state.byId.get(el.dataset.id);
    if (!p) return;
    const saved = wishlist.toggle(p.id);
    if (saved === null) return toast('Your wishlist is full. Remove something to make room.');
    el.classList.remove('pop'); void el.offsetWidth; el.classList.add('pop');
    toast(saved ? `${p.name} saved to your wishlist ♡` : `${p.name} removed from your wishlist`);
  },
  'quick-add': (el) => {
    const p = state.byId.get(el.dataset.id);
    if (!p || !p.inStock) return;
    if (p.variants.length) return navigate(`/product/${p.id}`);
    const result = cart.add(p.id);
    if (result === 'added') { toast(`${p.name} added to your bag`); openPanel('cart'); }
    else if (result === 'capped') toast(`You already have the maximum of ${state.catalog.store.maxQtyPerItem} in your bag.`);
    else toast('Your bag is full. Please check out before adding more.');
  },
  qty: (el) => {
    const item = cart.lines().find((l) => l.key === el.dataset.key);
    if (!item) return;
    const next = item.qty + Number(el.dataset.delta);
    if (next > state.catalog.store.maxQtyPerItem) return;
    cart.setQty(item.key, next);
  },
  remove: (el) => cart.remove(el.dataset.key),
};
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  const run = actions[el.dataset.action];
  if (run) run(el);
});

document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && panelOpen()) closePanel(); });

// ---------- Forms in the shell ----------
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('[data-form]');
  if (!form) return;
  e.preventDefault();
  if (form.dataset.form === 'search') {
    const q = form.q.value.slice(0, 60).trim();
    if (q) navigate(`/shop?q=${encodeURIComponent(q)}`);
    return;
  }
  if (form.dataset.form === 'newsletter') {
    const msg = $('.form-msg', form);
    const email = normaliseEmail(form.email.value);
    if (!email) { msg.textContent = 'Please enter a valid email address.'; form.email.focus(); return; }
    const btn = $('button', form);
    btn.disabled = true;
    try {
      await api.post('/api/newsletter', { email });
      form.reset();
      msg.textContent = 'Thank you! You are on the list ♡';
    } catch (err) { msg.textContent = err.message; } finally { btn.disabled = false; }
  }
});
document.addEventListener('input', (e) => { if (e.target.id === 'search-input') renderSearchResults(e.target.value); });

// ---------- Keep the page in step with the bag and wishlist ----------
on('cart', () => {
  renderCartBody();
  updateCounts();
  if (location.pathname === '/checkout') render({ soft: true });
});
on('wishlist', () => {
  updateCounts();
  if (location.pathname === '/wishlist') render({ soft: true }); else syncWishButtons();
});
// Signed in / out (or we just found out which): redraw the pages that show account details.
on('account', () => {
  if (['/account', '/checkout', '/wishlist', '/faqs'].includes(location.pathname)) render({ soft: true });
});

const header = $('#site-header');
const onScroll = () => header.classList.toggle('scrolled', window.scrollY > 8);
window.addEventListener('scroll', onScroll, { passive: true });

// ---------- Boot ----------
async function boot() {
  try {
    await loadCatalog();
  } catch (err) {
    mount(main, html`<div class="boot"><p class="script">oh no, a tangle</p><h1>The shop could not load</h1><p class="muted">${err.message}</p><p><a class="btn btn-primary" href="${location.pathname}" target="_self">Try Again</a></p></div>`);
    return;
  }
  renderShell();
  render();
  onScroll();
  // Who is signed in (one small request, after the first screen has been drawn). Google's own
  // sign-in script is NOT loaded here - only on the page that shows the sign-in button.
  setTimeout(() => { whenReady(); }, 0);
  startPresence(); // live visitor count for the shop owner - starts only after the page has loaded
}
boot();
