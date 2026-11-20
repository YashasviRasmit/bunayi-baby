// Checkout page. The browser only collects details and shows totals; the server re-validates
// everything and computes the real amount. No order is ever "confirmed" from this file alone.
import { html, raw, mount, $, $$, state, cart, account, money, api, go, on, loadCatalog, lastOrder } from './lib.js';
import { icon, art } from './art.js';
import { media } from './ui.js';
import { STATES, validateDetails } from './shared/rules.js';
import { whenReady, getSavedAddress, saveAddress } from './account.js';

// Kept in memory only (not in storage) so details survive moving around the site, but not a closed tab.
const draft = { name: '', email: '', phone: '', line1: '', line2: '', city: '', state: '', pincode: '', notes: '' };
let prefilled = false; // saved account details are filled in once, so a field the customer cleared stays clear
let saveChoice = true; // "Save these details for next time"

// Signing out (shared computers): forget everything typed or filled in from the account.
on('signed-out', () => {
  for (const k of Object.keys(draft)) draft[k] = '';
  prefilled = false;
  saveChoice = true;
});

// One key per distinct submission, so a retry after a network hiccup cannot create a second order.
const IDEM_KEY = 'bunayi.checkout.attempt';
const randomKey = () => (crypto.randomUUID ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''));
const fingerprint = (payload) => { let h = 5381; for (const ch of JSON.stringify(payload)) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0; return h.toString(36); };
function attemptKey(print, { fresh = false } = {}) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(IDEM_KEY));
    if (!fresh && saved && saved.print === print && typeof saved.key === 'string') return saved.key;
  } catch { /* ignore */ }
  const key = randomKey();
  try { sessionStorage.setItem(IDEM_KEY, JSON.stringify({ print, key })); } catch { /* ignore */ }
  return key;
}
const forgetAttempt = () => { try { sessionStorage.removeItem(IDEM_KEY); } catch { /* ignore */ } };

const field = (name, label, o = {}) => html`
  <div class="field ${o.half ? 'half' : ''}">
    <label for="f-${name}">${label}${o.optional ? html` <span class="opt">optional</span>` : ''}</label>
    <input id="f-${name}" name="${name}" type="${o.type || 'text'}" value="${draft[name]}" maxlength="${o.max}"
      autocomplete="${o.autocomplete || 'off'}" ${o.inputmode ? raw(`inputmode="${o.inputmode}"`) : ''}
      aria-describedby="e-${name}" ${o.optional ? '' : raw('required')}>
    <p class="err" id="e-${name}"></p>
  </div>`;

function showErrors(form, errors) {
  let first = null;
  for (const el of $$('[name]', form)) {
    const msg = errors[el.name] || '';
    const out = $(`#e-${el.name}`, form);
    if (!out) continue;
    out.textContent = msg;
    if (msg) { el.setAttribute('aria-invalid', 'true'); first = first || el; } else el.removeAttribute('aria-invalid');
  }
  if (first) first.focus();
}

function loadRazorpay() {
  return new Promise((resolve, reject) => {
    if (window.Razorpay) return resolve();
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.onload = () => (window.Razorpay ? resolve() : reject(new Error('unavailable')));
    s.onerror = () => { s.remove(); reject(new Error('unavailable')); };
    document.head.append(s);
  });
}

export function checkoutView() {
  const lines = cart.lines();
  if (!lines.length) {
    return {
      title: 'Checkout',
      body: html`<section class="wrap narrow section-tight"><div class="empty">${art.yarn('empty-art')}
        <p class="script">nothing to check out yet</p><h1>Your bag is empty</h1>
        <a class="btn btn-primary" href="/shop">Shop the Collection</a></div></section>`,
    };
  }
  const t = cart.totals();
  const co = state.catalog.checkout;
  const open = co.mode !== 'disabled';
  const submitLabel = co.mode === 'razorpay' ? `Pay ${money(t.total)} securely` : co.mode === 'request' ? 'Send Order Request' : 'Ordering Opens Soon';

  const body = html`
    <section class="page-head slim"><div class="wrap"><p class="script">nearly yours</p><h1>Checkout</h1></div></section>
    <section class="wrap checkout">
      <form class="checkout-form" data-checkout novalidate>
        ${!open ? html`<p class="notice">We are putting the finishing touches on the shop, so online ordering is not open just yet. Please check back soon ♡</p>` : ''}
        ${co.mode === 'request' ? html`<p class="notice">No payment is taken on this website right now. Send your order request and we will contact you to confirm it and arrange payment.</p>` : ''}
        <div data-last-order aria-live="polite"></div>
        <div class="account-hint" data-account-slot aria-live="polite"></div>
        <fieldset>
          <legend>Contact</legend>
          <div class="fields">
            ${field('name', 'Full name', { max: 80, autocomplete: 'name' })}
            ${field('email', 'Email', { max: 254, type: 'email', autocomplete: 'email', half: true })}
            ${field('phone', 'Mobile number', { max: 16, type: 'tel', autocomplete: 'tel', inputmode: 'tel', half: true })}
          </div>
        </fieldset>
        <fieldset>
          <legend>Shipping address</legend>
          <div class="fields">
            ${field('line1', 'House / flat, street, area', { max: 120, autocomplete: 'address-line1' })}
            ${field('line2', 'Landmark', { max: 120, autocomplete: 'address-line2', optional: true })}
            ${field('city', 'City', { max: 60, autocomplete: 'address-level2', half: true })}
            ${field('pincode', 'PIN code', { max: 6, autocomplete: 'postal-code', inputmode: 'numeric', half: true })}
            <div class="field">
              <label for="f-state">State</label>
              <select id="f-state" name="state" autocomplete="address-level1" aria-describedby="e-state" required>
                <option value="">Choose your state</option>
                ${STATES.map((s) => html`<option value="${s}" ${draft.state === s ? raw('selected') : ''}>${s}</option>`)}
              </select>
              <p class="err" id="e-state"></p>
            </div>
            <div class="field">
              <label for="f-notes">Order note <span class="opt">optional</span></label>
              <textarea id="f-notes" name="notes" rows="2" maxlength="300" aria-describedby="e-notes">${draft.notes}</textarea>
              <p class="err" id="e-notes"></p>
            </div>
          </div>
        </fieldset>
        <div class="save-slot" data-save-slot></div>
        <p class="form-msg" role="alert" data-checkout-msg></p>
        <button class="btn btn-primary btn-block btn-lg" type="submit" ${open ? '' : raw('disabled')}>${submitLabel}</button>
        <p class="muted small center">By placing your order you agree to our <a href="/terms">Terms</a> and <a href="/privacy">Privacy Policy</a>.${co.mode === 'razorpay' ? ' Payments are processed securely by Razorpay.' : ''}</p>
      </form>

      <aside class="summary" aria-label="Order summary">
        <h2>Order Summary</h2>
        <ul class="summary-items">
          ${lines.map((l) => html`
            <li>
              <span class="summary-thumb">${media(l.product, { thumb: true })}<span class="count">${l.qty}</span></span>
              <span><strong>${l.product.name}</strong><br><span class="muted small">${l.product.subtitle}${l.variant ? html` · ${l.variant.label}` : ''}</span></span>
              <span>${money(l.lineTotal)}</span>
            </li>`)}
        </ul>
        <div class="sum-row"><span>Subtotal</span><span>${money(t.subtotal)}</span></div>
        <div class="sum-row"><span>Shipping</span><span>${t.shipping ? money(t.shipping) : 'Free'}</span></div>
        <div class="sum-row total"><span>Total</span><strong>${money(t.total)}</strong></div>
        <button type="button" class="link small" data-action="open-panel" data-target="cart">Edit bag</button>
      </aside>
    </section>`;

  const after = (root) => {
    const form = $('[data-checkout]', root);
    const msg = $('[data-checkout-msg]', root);
    const btn = $('button[type="submit"]', form);
    let busy = false;
    const setBusy = (on) => { busy = on; btn.disabled = on || !open; btn.classList.toggle('is-busy', on); };

    form.addEventListener('input', (e) => { if (e.target.name in draft) draft[e.target.name] = e.target.value; });
    form.addEventListener('change', (e) => { if (e.target.name === 'saveDetails') saveChoice = e.target.checked; });

    // Signed in: fill in the saved details (or the Google name + email) and offer to save them.
    // Signed out: a small link to sign in. Sign-in switched off: nothing at all.
    const accountSlot = $('[data-account-slot]', root);
    const saveSlot = $('[data-save-slot]', root);
    (async () => {
      await whenReady();
      // `form` (not `root`, which is the page's <main>) tells us whether this render is still on screen.
      if (!form.isConnected || !account.loginAvailable) return;
      if (!account.customer) {
        mount(accountSlot, html`<p class="small muted"><a href="/account?next=checkout">Sign in</a> to use your saved details.</p>`);
        return;
      }
      const saved = await getSavedAddress();
      if (!form.isConnected || !account.customer) return;
      if (!prefilled) {
        prefilled = true;
        const source = saved || { name: account.customer.name, email: account.customer.email };
        for (const k of Object.keys(draft)) {
          const el = form.elements[k];
          if (k === 'notes' || !el || draft[k] || el.value || typeof source[k] !== 'string' || !source[k]) continue;
          draft[k] = source[k];
          el.value = source[k];
        }
      }
      mount(accountSlot, html`<p class="small muted">Signed in as <strong>${account.customer.email}</strong>${saved ? ' · your saved details are filled in below' : ''}.</p>`);
      mount(saveSlot, html`
        <label class="check">
          <input type="checkbox" name="saveDetails" ${saveChoice ? raw('checked') : ''}>
          <span>Save these details for next time</span>
        </label>`);
    })();

    const finish = (token) => { forgetAttempt(); go(`/order/${token}`); cart.clear(); };

    // Came back after losing signal during a payment? Show what happened to that order before
    // the customer pays again.
    (async () => {
      const last = lastOrder.get();
      if (!last) return;
      let o;
      try { o = await api.get(`/api/orders/${encodeURIComponent(last.token)}`); } catch (err) {
        if (err.status === 404) lastOrder.forget();
        return;
      }
      const slot = $('[data-last-order]', root);
      if (!slot || !slot.isConnected) return;
      if (o.status === 'cancelled') { lastOrder.forget(); return; }
      const link = `/order/${last.token}`;
      if (o.status === 'pending_payment') {
        mount(slot, html`<p class="notice">You started paying for order <strong>${o.ref}</strong> earlier. If money already left your account, the order is confirmed by itself within a few minutes, so please <a href="${link}">check that order</a> before paying again.</p>`);
        return;
      }
      mount(slot, html`
        <div class="notice notice-ok">
          <p><strong>Good news: order ${o.ref} went through</strong> (${o.status === 'requested' ? 'request received' : 'payment received'}). You do not need to pay for it again.</p>
          <p><a class="btn btn-primary" href="${link}">View that order</a> <button type="button" class="link" data-clear-bag>Empty my bag</button></p>
        </div>`);
      $('[data-clear-bag]', slot).addEventListener('click', () => { cart.clear(); go('/shop'); });
    })();

    async function pay(order, details) {
      try { await loadRazorpay(); } catch {
        msg.textContent = 'The payment window could not load. Nothing was charged. Please check your connection (or ad blocker) and try again.';
        return setBusy(false);
      }
      const rzp = new window.Razorpay({
        key: order.razorpay.keyId,
        order_id: order.razorpay.orderId,
        amount: order.razorpay.amount,
        currency: order.razorpay.currency,
        name: 'Bunayi Baby',
        description: `Order ${order.ref}`,
        prefill: { name: details.name, email: details.email, contact: `+91${details.phone}` },
        theme: { color: '#75594A' },
        handler: async (resp) => {
          // The server checks Razorpay's signature. If this call fails, the order page keeps
          // checking and the Razorpay webhook confirms the payment independently.
          try {
            await api.post('/api/payments/razorpay/verify', {
              token: order.token,
              razorpay_order_id: resp.razorpay_order_id,
              razorpay_payment_id: resp.razorpay_payment_id,
              razorpay_signature: resp.razorpay_signature,
            });
          } catch { /* shown as "awaiting payment" on the order page until confirmed */ }
          finish(order.token);
        },
        modal: {
          ondismiss: () => {
            if (!root.isConnected) return;
            msg.textContent = 'Payment was not completed, so no order has been placed. Your bag is saved - you can try again.';
            setBusy(false);
          },
        },
      });
      rzp.open();
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (busy || !open) return;
      msg.textContent = '';
      const input = Object.fromEntries(Object.keys(draft).map((k) => [k, form.elements[k].value]));
      const v = validateDetails(input);
      showErrors(form, v.errors);
      if (!v.ok) return;
      const wantSave = Boolean(account.customer && form.elements.saveDetails?.checked);

      const base = {
        items: cart.items.map((i) => ({ id: i.id, variantId: i.variantId, qty: i.qty })),
        details: v.values,
        expectedTotal: cart.totals().total,
      };
      setBusy(true);
      let order;
      for (let attempt = 0; attempt < 2 && !order; attempt += 1) {
        try {
          order = await api.post('/api/orders', { ...base, idempotencyKey: attemptKey(fingerprint(base), { fresh: attempt > 0 }) });
        } catch (err) {
          if (err.code === 'IDEMPOTENCY_MISMATCH' && attempt === 0) continue;
          if (!root.isConnected) return;
          setBusy(false);
          if (err.code === 'VALIDATION' && err.fields) { showErrors(form, err.fields); msg.textContent = err.message; return; }
          if (err.code === 'PRICE_CHANGED' || err.code === 'CART_INVALID' || err.code === 'OUT_OF_STOCK') {
            // Refresh the catalogue so the customer sees the up-to-date bag before trying again.
            sessionStorage.setItem('bunayi.checkout.notice', err.message);
            try { await loadCatalog(); } catch { /* keep the old one */ }
            return go('/checkout', { replace: true, soft: true });
          }
          msg.textContent = err.message;
          return;
        }
      }
      // The order exists, so these details passed the server's checks: save them if asked to.
      if (order) lastOrder.remember(order.ref, order.token);
      if (order && wantSave) saveAddress(v.values).catch(() => { /* saving is a convenience; the order is what matters */ });
      if (!order || !root.isConnected) return;
      if (order.status === 'paid' || order.mode === 'request') return finish(order.token);
      if (order.razorpay) return pay(order, v.values);
      setBusy(false);
      msg.textContent = 'Something went wrong starting your payment. Nothing was charged. Please try again.';
    });

    // Message carried over from a refresh caused by a price / stock change.
    try {
      const notice = sessionStorage.getItem('bunayi.checkout.notice');
      if (notice) { msg.textContent = notice; sessionStorage.removeItem('bunayi.checkout.notice'); }
    } catch { /* ignore */ }
  };
  return { title: 'Checkout', body, after };
}
