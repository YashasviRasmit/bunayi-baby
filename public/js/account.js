// Customer accounts in the browser: "Sign in with Google", the account page, saved delivery details,
// and a bag + wishlist that follow the customer to every device they sign in on.
// The server checks everything again (server/routes/account.js); nothing here is trusted by it.
import { html, raw, mount, $, cart, wishlist, account, money, api, go, on, emit } from './lib.js';
import { art } from './art.js';
import { toast } from './ui.js';
import { STATES, validateDetails } from './shared/rules.js';
import { statusOf, dateOf, trackOrderForm, wireTrackOrder } from './views.js';

const ADDRESS_FIELDS = ['name', 'email', 'phone', 'line1', 'line2', 'city', 'state', 'pincode'];
const firstName = () => (account.customer?.name || '').split(' ')[0];

// ---------- Is this device's bag/wishlist a copy of a signed-in account? ----------
// Present while signed in. `dirty` = there are local changes the server has not saved yet.
const LINK_KEY = 'bunayi.account.v1';
const readLink = () => { try { const v = JSON.parse(localStorage.getItem(LINK_KEY)); return v && typeof v === 'object' ? v : null; } catch { return null; } };
const writeLink = (v) => { try { localStorage.setItem(LINK_KEY, JSON.stringify(v)); } catch { /* private mode */ } };
const dropLink = () => { try { localStorage.removeItem(LINK_KEY); } catch { /* private mode */ } };

// ---------- Bag + wishlist sync ----------
const snapshot = () => ({ cart: cart.items.map(({ id, variantId, qty }) => ({ id, variantId, qty })), wishlist: [...wishlist.ids] });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
let applying = false; // true while we replace the lists ourselves (those changes must not be sent back)

function apply(lists) {
  if (!lists || !Array.isArray(lists.cart) || !Array.isArray(lists.wishlist)) return;
  const now = snapshot();
  applying = true;
  try {
    if (!same(now.cart, lists.cart)) cart.replace(lists.cart);
    if (!same(now.wishlist, lists.wishlist)) wishlist.replace(lists.wishlist);
  } finally { applying = false; }
}

/** Device + account, losing nothing: every line from both (the larger quantity wins), every saved id. */
function merge(local, remote) {
  const lines = new Map();
  for (const l of [...local.cart, ...remote.cart]) {
    const key = `${l.id}::${l.variantId || ''}`;
    const prev = lines.get(key);
    lines.set(key, { id: l.id, variantId: l.variantId || '', qty: Math.max(prev ? prev.qty : 0, l.qty) });
  }
  // cart.replace / wishlist.replace then apply the same limits as the server (30 lines, max qty, 200 ids).
  return { cart: [...lines.values()], wishlist: [...new Set([...local.wishlist, ...remote.wishlist])] };
}

let pushTimer = null;
let retryTimer = null;
let queue = Promise.resolve();

/** Saves this device's bag + wishlist to the account. Calls run one after another, never overlapping. */
function push({ keepalive = false } = {}) {
  clearTimeout(pushTimer); pushTimer = null;
  const run = async () => {
    if (!account.customer || !readLink()) return;
    const sent = snapshot();
    try {
      const saved = await api.put('/api/account/lists', sent, { keepalive });
      if (!account.customer || !readLink()) return;
      // Only mark as saved if nothing changed while the request was on its way.
      if (same(snapshot(), sent)) { writeLink({ dirty: false }); apply(saved); }
    } catch (err) {
      if (err.status === 401) { sessionEnded(); return; }
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => { if (readLink()?.dirty) push(); }, 15000);
    }
  };
  queue = queue.then(run, run);
  return queue;
}

function onLocalChange() {
  if (applying || !readLink()) return;
  writeLink({ dirty: true });
  if (!account.customer) return; // sent once we know who is signed in
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => push(), 800);
}
on('cart', onLocalChange);
on('wishlist', onLocalChange);

// Leaving the page with a change still waiting: send it now.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && pushTimer) push({ keepalive: true });
});

/** First sign-in on this device: combine what is here with what the account already has. */
async function linkDevice(remote) {
  apply(merge(snapshot(), remote));
  writeLink({ dirty: true }); // until the server confirms, the next visit sends this device's copy
  await push();
}

/** Clears everything account-related from this device (shared computers). */
function forgetDevice() {
  clearTimeout(pushTimer); pushTimer = null;
  clearTimeout(retryTimer);
  dropLink();
  savedAddress = undefined;
  applying = true;
  try { cart.clear(); wishlist.replace([]); } finally { applying = false; }
  emit('signed-out');
}

/** The server says the session is over (expired or signed out elsewhere). */
function sessionEnded() {
  if (!account.customer && !readLink()) return;
  account.customer = null;
  forgetDevice();
  emit('account');
}

// ---------- Who is signed in ----------
let ready = null;

/**
 * Resolves once we know whether someone is signed in (asks the server once per page load).
 * After a network failure it does not keep retrying on its own; `retry: true` asks again.
 */
export function whenReady({ retry = false } = {}) {
  if (!ready || (retry && account.failed)) ready = load();
  return ready;
}

async function load() {
  let me;
  try {
    me = await api.get('/api/account/me');
  } catch {
    account.failed = true;
    emit('account');
    return account;
  }
  account.known = true;
  account.failed = false;
  account.loginAvailable = me?.loginAvailable === true && typeof me.googleClientId === 'string' && me.googleClientId !== '';
  account.clientId = account.loginAvailable ? me.googleClientId : '';
  account.customer = account.loginAvailable && me.customer ? { name: String(me.customer.name || ''), email: String(me.customer.email || '') } : null;

  const link = readLink();
  if (account.customer) {
    let remote = null;
    try { remote = await api.get('/api/account/lists'); } catch (err) {
      if (err.status === 401) { account.customer = null; if (link) forgetDevice(); }
    }
    if (remote && account.customer) {
      if (!link) await linkDevice(remote);
      else if (link.dirty) await push(); // changes made here last time were not saved yet
      else apply(remote); // the account is the up-to-date copy (it may have changed on another device)
    }
  } else if (link) {
    // This device was signed in, but that session has ended: the bag and wishlist belonged to it.
    if (account.loginAvailable) forgetDevice(); else dropLink();
  }
  emit('account');
  return account;
}

// Signing in or out in another tab of this browser.
window.addEventListener('storage', (e) => {
  if (e.key !== LINK_KEY || !account.known) return;
  if (e.newValue === null && account.customer) {
    account.customer = null;
    savedAddress = undefined;
    emit('signed-out');
    emit('account');
  } else if (e.newValue !== null && !account.customer && account.loginAvailable) {
    ready = null;
    whenReady();
  }
});

// ---------- Saved delivery details ----------
let savedAddress; // undefined = not loaded yet, null = none saved

export async function getSavedAddress() {
  if (!account.customer) return null;
  if (savedAddress !== undefined) return savedAddress;
  try {
    savedAddress = (await api.get('/api/account/address')).address || null;
  } catch (err) {
    if (err.status === 401) sessionEnded();
    return null;
  }
  return savedAddress;
}

/** Saves delivery details to the account. Throws ApiError (with .fields) when something is invalid. */
export async function saveAddress(values) {
  const body = {};
  for (const k of ADDRESS_FIELDS) body[k] = typeof values[k] === 'string' ? values[k] : '';
  try {
    savedAddress = (await api.put('/api/account/address', body)).address || null;
  } catch (err) {
    if (err.status === 401) sessionEnded();
    throw err;
  }
  return savedAddress;
}

// ---------- Google Identity Services (loaded only when a sign-in button is shown) ----------
let gisLoading = null;
let gisClientId = '';
let afterSignIn = ''; // page to open after signing in (only ever '/checkout')

function loadGoogle() {
  if (window.google?.accounts?.id) return Promise.resolve();
  if (!gisLoading) {
    gisLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = () => (window.google?.accounts?.id ? resolve() : reject(new Error('unavailable')));
      s.onerror = () => { s.remove(); gisLoading = null; reject(new Error('unavailable')); };
      document.head.append(s);
    });
  }
  return gisLoading;
}

async function showGoogleButton(slot) {
  await loadGoogle();
  if (!slot.isConnected || !account.clientId) return;
  const gid = window.google.accounts.id;
  if (gisClientId !== account.clientId) {
    gid.initialize({
      client_id: account.clientId,
      callback: (response) => { signInWith(response); },
      ux_mode: 'popup',
      auto_select: false,
      cancel_on_tap_outside: true,
      context: 'signin',
      itp_support: true,
    });
    gisClientId = account.clientId;
  }
  slot.textContent = '';
  const width = Math.round(Math.max(200, Math.min(320, slot.clientWidth || 280)));
  gid.renderButton(slot, { type: 'standard', theme: 'outline', size: 'large', text: 'signin_with', shape: 'pill', logo_alignment: 'left', width });
}

function signInMessage(text, { error = true } = {}) {
  const err = $('[data-signin-msg]');
  const status = $('[data-signin-status]');
  if (err) err.textContent = error ? text : '';
  if (status) status.textContent = error ? '' : text;
}

async function signInWith(response) {
  const credential = typeof response?.credential === 'string' ? response.credential : '';
  if (!credential) { signInMessage('Sign-in did not finish. Please try again.'); return; }
  signInMessage('Signing you in…', { error: false });
  let result;
  try {
    result = await api.post('/api/account/login', { credential });
  } catch (err) {
    signInMessage(err.status === 429 || err.status === 0 ? err.message : 'We could not sign you in with Google. Please try again.');
    return;
  }
  // Anything still linked here belonged to a session that has ended: never mix it into this account.
  if (readLink()) forgetDevice();
  account.known = true;
  account.customer = { name: String(result.customer?.name || ''), email: String(result.customer?.email || '') };
  savedAddress = undefined;
  ready = Promise.resolve(account);
  try { await linkDevice(await api.get('/api/account/lists')); } catch { /* the next page load merges instead */ }
  const next = afterSignIn;
  afterSignIn = '';
  emit('account');
  toast(firstName() ? `Welcome, ${firstName()} ♡ You are signed in.` : 'Welcome ♡ You are signed in.');
  if (next) go(next);
}

async function signOut(btn) {
  btn.disabled = true;
  btn.classList.add('is-busy');
  if (pushTimer || readLink()?.dirty) await push(); // save the latest bag first
  try {
    await api.post('/api/account/logout', {});
  } catch (err) {
    btn.disabled = false;
    btn.classList.remove('is-busy');
    toast(err.message);
    return;
  }
  account.customer = null;
  forgetDevice();
  try { window.google?.accounts?.id?.disableAutoSelect(); } catch { /* not loaded */ }
  emit('account');
  toast('You are signed out. Your bag and wishlist were cleared from this device.');
}

async function deleteAccount(btn) {
  const typed = window.prompt('This deletes your account, saved details and synced bag and wishlist, and signs you out on every device. Your past orders stay with the shop but are no longer linked to an account.\n\nType DELETE to confirm.');
  if (typed === null) return;
  if (typed.trim().toUpperCase() !== 'DELETE') { toast('Your account was not deleted (the word did not match).'); return; }
  btn.disabled = true;
  try {
    await api.del('/api/account/me', { confirm: 'DELETE' });
  } catch (err) {
    btn.disabled = false;
    toast(err.message);
    return;
  }
  account.customer = null;
  forgetDevice();
  try { window.google?.accounts?.id?.disableAutoSelect(); } catch { /* not loaded */ }
  emit('account');
  toast('Your account was deleted. You can still order as a guest any time.');
}

// ---------- Account page ----------
const pageHead = (kicker, title, extra = '') => html`
  <section class="page-head"><div class="wrap"><p class="script">${kicker}</p><h1>${title}</h1>${extra}</div></section>`;

function waitingView() {
  whenReady(); // after a failure this does not ask again; the "Try Again" button does
  const body = html`
    ${pageHead('hello, lovely', 'Your Account')}
    <section class="wrap narrow section-tight">
      ${account.failed
        ? html`<div class="empty"><p class="muted">We could not reach the shop just now. Please check your connection.</p><button type="button" class="btn btn-primary" data-account-retry>Try Again</button></div>`
        : html`<div class="boot"><p class="script">one moment…</p></div>`}
    </section>`;
  const after = (root) => {
    $('[data-account-retry]', root)?.addEventListener('click', () => { whenReady({ retry: true }); account.failed = false; emit('account'); });
  };
  return { title: 'Your account', body, after };
}

/** Sign-in is switched off: the page works exactly like the original order-tracking page. */
function trackOnlyView() {
  const body = html`
    ${pageHead('hello, lovely', 'Track Your Order', html`<p class="lede">Enter the order number from your confirmation and the email you used at checkout.</p>`)}
    <section class="wrap narrow section-tight">
      ${trackOrderForm()}
      <p class="muted small center">Your bag and wishlist are saved on this device, and you can check any order here.</p>
    </section>`;
  return { title: 'Track your order', body, after: wireTrackOrder };
}

function signedOutView(next) {
  const body = html`
    ${pageHead('hello, lovely', 'Your Account', html`<p class="lede">Sign in to see your orders, save your delivery details and keep your bag and wishlist on all your devices.</p>`)}
    <section class="wrap narrow section-tight">
      <div class="card-form signin-card">
        <h2>Sign in</h2>
        ${next ? html`<p class="notice small">After signing in we will take you straight back to checkout.</p>` : ''}
        <div class="gsi-slot" data-gsi><p class="muted small">Loading Google sign-in…</p></div>
        <p class="muted small" role="status" data-signin-status></p>
        <p class="form-msg" role="alert" data-signin-msg></p>
        <p class="muted small">Google shares only your name and email address with us - never your password. You can still order as a guest. <a href="/privacy">Privacy Policy</a></p>
      </div>
      <h2 class="account-h">Track an order</h2>
      <p class="muted">No account needed: use the order number from your confirmation and the email you used at checkout.</p>
      ${trackOrderForm()}
    </section>`;
  const after = (root) => {
    afterSignIn = next;
    const slot = $('[data-gsi]', root);
    showGoogleButton(slot).catch(() => {
      if (!slot.isConnected) return;
      mount(slot, html`<p class="form-msg">Google sign-in could not load. Please check your connection (or ad blocker) and reload the page.</p>`);
    });
    wireTrackOrder(root);
  };
  return { title: 'Your account', body, after };
}

const addrField = (name, label, o = {}) => html`
  <div class="field ${o.half ? 'half' : ''}">
    <label for="ad-${name}">${label}${o.optional ? html` <span class="opt">optional</span>` : ''}</label>
    <input id="ad-${name}" name="${name}" type="${o.type || 'text'}" maxlength="${o.max}" autocomplete="${o.autocomplete}"
      ${o.inputmode ? raw(`inputmode="${o.inputmode}"`) : ''} aria-describedby="ead-${name}" ${o.optional ? '' : raw('required')}>
    <p class="err" id="ead-${name}"></p>
  </div>`;

function showAddressErrors(form, errors) {
  let first = null;
  for (const name of ADDRESS_FIELDS) {
    const el = form.elements[name];
    const out = $(`#ead-${name}`, form);
    const msg = errors[name] || '';
    if (out) out.textContent = msg;
    if (!el) continue;
    if (msg) { el.setAttribute('aria-invalid', 'true'); first = first || el; } else el.removeAttribute('aria-invalid');
  }
  if (first) first.focus();
}

function orderItem(o) {
  const [label, text] = statusOf(o.status);
  const count = o.items.reduce((n, l) => n + (Number(l.qty) || 0), 0);
  return html`
    <li class="order-item">
      <details>
        <summary>
          <span class="oi-main"><strong>${o.ref}</strong><span class="muted small">${dateOf(o.createdAt)} · ${count} ${count === 1 ? 'item' : 'items'}</span></span>
          <span class="status-pill" data-status="${o.status}">${label}</span>
          <span class="oi-total">${money(o.total)}</span>
        </summary>
        <div class="oi-body">
          ${text ? html`<p class="muted small">${text}</p>` : ''}
          <ul class="summary-lines">
            ${o.items.map((l) => html`<li><span>${l.qty} × ${l.name}${l.variantLabel ? html` <span class="muted">(${l.variantLabel})</span>` : ''}</span><span>${money(l.lineTotal)}</span></li>`)}
          </ul>
          <div class="sum-row"><span>Subtotal</span><span>${money(o.subtotal)}</span></div>
          <div class="sum-row"><span>Shipping</span><span>${o.shipping ? money(o.shipping) : 'Free'}</span></div>
          <div class="sum-row total"><span>Total</span><strong>${money(o.total)}</strong></div>
          <p class="muted small">Shipping to ${o.shipTo.city}, ${o.shipTo.state} ${o.shipTo.pincode}</p>
        </div>
      </details>
    </li>`;
}

async function loadOrders(host) {
  mount(host, html`<p class="muted">Loading your orders…</p>`);
  let orders;
  try {
    orders = (await api.get('/api/account/orders')).orders;
  } catch (err) {
    if (err.status === 401) { sessionEnded(); return; }
    if (!host.isConnected) return;
    mount(host, html`<p class="form-msg">${err.message}</p><button type="button" class="btn btn-ghost" data-orders-retry>Try Again</button>`);
    $('[data-orders-retry]', host).addEventListener('click', () => loadOrders(host));
    return;
  }
  if (!host.isConnected) return;
  if (!Array.isArray(orders) || !orders.length) {
    mount(host, html`
      <div class="empty compact">${art.yarn('empty-art small-art')}
        <p class="script">no orders yet</p>
        <p class="muted">Orders you place while signed in, or with ${account.customer?.email}, will appear here.</p>
        <a class="btn btn-primary" href="/shop">Shop the Collection</a>
      </div>`);
    return;
  }
  mount(host, html`<ul class="order-list">${orders.map(orderItem)}</ul>`);
}

function signedInView() {
  const c = account.customer;
  const body = html`
    ${pageHead(firstName() ? `hello, ${firstName().toLowerCase()} ♡` : 'hello, lovely ♡', 'Your Account', html`
      <p class="lede">Signed in with Google as <strong>${c.email}</strong></p>
      <button type="button" class="btn btn-ghost" data-signout>Sign Out</button>`)}
    <section class="wrap account section-tight">
      <section class="account-orders" aria-labelledby="orders-h">
        <h2 id="orders-h">Your Orders</h2>
        <div data-orders aria-live="polite"></div>
      </section>
      <aside class="account-side">
        <form class="card-form" data-address novalidate aria-labelledby="addr-h">
          <h2 id="addr-h">Saved delivery details</h2>
          <p class="muted small">Saved details are filled in for you at checkout.</p>
          <div class="fields">
            ${addrField('name', 'Full name', { max: 80, autocomplete: 'name' })}
            ${addrField('email', 'Email for order updates', { max: 254, type: 'email', autocomplete: 'email' })}
            ${addrField('phone', 'Mobile number', { max: 16, type: 'tel', autocomplete: 'tel', inputmode: 'tel' })}
            ${addrField('line1', 'House / flat, street, area', { max: 120, autocomplete: 'address-line1' })}
            ${addrField('line2', 'Landmark', { max: 120, autocomplete: 'address-line2', optional: true })}
            ${addrField('city', 'City', { max: 60, autocomplete: 'address-level2', half: true })}
            ${addrField('pincode', 'PIN code', { max: 6, autocomplete: 'postal-code', inputmode: 'numeric', half: true })}
            <div class="field">
              <label for="ad-state">State</label>
              <select id="ad-state" name="state" autocomplete="address-level1" aria-describedby="ead-state" required>
                <option value="">Choose your state</option>
                ${STATES.map((s) => html`<option value="${s}">${s}</option>`)}
              </select>
              <p class="err" id="ead-state"></p>
            </div>
          </div>
          <p class="form-msg" role="alert" data-address-msg></p>
          <p class="ok-msg small" role="status" data-address-ok></p>
          <div class="form-actions">
            <button class="btn btn-primary" type="submit">Save Details</button>
            <button type="button" class="link small" data-address-remove hidden>Remove saved details</button>
          </div>
        </form>
        <div class="danger-zone">
          <h2 class="small-h">Delete your account</h2>
          <p class="small muted">Removes your account, saved details, synced bag and wishlist, and signs you out everywhere. Orders you placed are kept by the shop for its records, but are no longer linked to an account. This cannot be undone.</p>
          <button type="button" class="link small danger-link" data-delete-account>Delete my account</button>
        </div>
        <div class="sync-note">
          <p class="script">always with you</p>
          <p class="small muted">Your bag and wishlist are saved to your account: sign in on any device to pick up where you left off. Signing out clears them from this device only.</p>
        </div>
      </aside>
      <details class="track-more">
        <summary>Track an order placed with a different email</summary>
        ${trackOrderForm()}
      </details>
    </section>`;

  const after = (root) => {
    $('[data-signout]', root).addEventListener('click', (e) => signOut(e.currentTarget));
    $('[data-delete-account]', root).addEventListener('click', (e) => deleteAccount(e.currentTarget));
    loadOrders($('[data-orders]', root));
    wireTrackOrder(root);

    const form = $('[data-address]', root);
    const msg = $('[data-address-msg]', form);
    const ok = $('[data-address-ok]', form);
    const removeBtn = $('[data-address-remove]', form);
    const submit = $('button[type="submit"]', form);
    let touched = false;
    form.addEventListener('input', () => { touched = true; ok.textContent = ''; });
    const fill = (values) => { for (const k of ADDRESS_FIELDS) if (form.elements[k] && typeof values[k] === 'string') form.elements[k].value = values[k]; };

    getSavedAddress().then((saved) => {
      if (!form.isConnected || touched) return;
      // Nothing saved yet: start from the Google name and email (not saved until "Save Details").
      fill(saved || { name: c.name, email: c.email });
      removeBtn.hidden = !saved;
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      msg.textContent = '';
      ok.textContent = '';
      const input = Object.fromEntries(ADDRESS_FIELDS.map((k) => [k, form.elements[k].value]));
      const v = validateDetails(input);
      showAddressErrors(form, v.errors);
      if (!v.ok) return;
      submit.disabled = true;
      try {
        const saved = await saveAddress(v.values);
        if (!form.isConnected) return;
        if (saved) fill(saved);
        removeBtn.hidden = !saved;
        ok.textContent = 'Saved ♡ We will fill these in for you at checkout.';
      } catch (err) {
        if (!form.isConnected) return;
        if (err.fields) showAddressErrors(form, err.fields);
        msg.textContent = err.message;
      } finally { submit.disabled = false; }
    });

    removeBtn.addEventListener('click', async () => {
      removeBtn.disabled = true;
      try {
        await api.del('/api/account/address');
        savedAddress = null;
        if (!form.isConnected) return;
        form.reset();
        showAddressErrors(form, {});
        removeBtn.hidden = true;
        ok.textContent = 'Your saved details were removed.';
      } catch (err) {
        if (err.status === 401) { sessionEnded(); return; }
        msg.textContent = err.message;
      } finally { removeBtn.disabled = false; }
    });
  };
  return { title: 'Your account', body, after };
}

export function accountView({ query }) {
  if (!account.known) return waitingView();
  if (!account.loginAvailable) return trackOnlyView();
  if (!account.customer) return signedOutView(query.get('next') === 'checkout' ? '/checkout' : '');
  return signedInView();
}
