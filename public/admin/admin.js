// Bunayi Baby admin page (browser side). Everything shown is built with DOM nodes and textContent,
// never innerHTML, so text typed by customers (names, notes, ...) can never run as code.
// The server checks the admin session on every request; this file only draws the screens.

const STATUS_LABEL = {
  pending_payment: 'Waiting for payment',
  requested: 'Order request',
  paid: 'Paid',
  confirmed: 'Confirmed',
  shipped: 'Shipped',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
};
const MAX_PHOTO_BYTES = 15 * 1024 * 1024;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/avif'];
const isHeic = (f) => /^image\/hei[cf]/i.test(f.type) || /\.(heic|heif)$/i.test(f.name);

/**
 * iPhone photos: a HEIC file, or a photo too big to upload (48-megapixel shots can pass 15 MB), is turned
 * into a JPEG of at most 3000 px here in the browser, the photo's rotation kept. Safari can read HEIC;
 * where the browser cannot, null is returned and the person is told how to export it as JPG instead.
 */
async function prepareForUpload(f) {
  if (PHOTO_TYPES.includes(f.type) && f.size <= MAX_PHOTO_BYTES) return f;
  if (!isHeic(f) && !PHOTO_TYPES.includes(f.type)) return null;
  try {
    const bitmap = await createImageBitmap(f, { imageOrientation: 'from-image' });
    const scale = Math.min(1, 3000 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    if (!blob || blob.size > MAX_PHOTO_BYTES) return null;
    return new File([blob], f.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
  } catch {
    return null; // this browser cannot read the file
  }
}

const $ = (sel, root = document) => root.querySelector(sel);
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;
const when = (iso) => { try { return new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }); } catch { return String(iso); } };

/** h('p', { class: 'x', onclick: fn }, 'text', child) - text is always inserted as text. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = Boolean(v);
    else if (k === 'href' && !/^(\/|https:\/\/)/.test(String(v))) continue; // only our own pages or https links
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

/** Replaces an element's content; empty (null / false) parts are skipped. */
const fill = (el, ...children) => el.replaceChildren(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false).map((c) => (c instanceof Node ? c : document.createTextNode(String(c)))));

// ---------- talking to the server ----------

class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

async function api(method, url, body, { raw } = {}) {
  const init = { method, credentials: 'same-origin', headers: {} };
  if (raw) { init.body = raw; init.headers['Content-Type'] = raw.type; }
  else if (body !== undefined) { init.body = JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
  let res;
  try { res = await fetch(url, init); } catch { throw new ApiError(0, 'NETWORK', 'Could not reach the server. Check your connection and try again.'); }
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    const err = new ApiError(res.status, data?.error?.code || 'ERROR', data?.error?.message || `Something went wrong (${res.status}).`);
    if (res.status === 401 && err.code === 'ADMIN_AUTH' && state.signedIn) { state.signedIn = false; showSignIn('You were signed out (for safety, after 30 minutes without activity). Please sign in again.'); }
    throw err;
  }
  return data;
}

// ---------- page state ----------

const state = { signedIn: false, tab: 'dashboard', googleClientId: '', catalog: null, dashDays: 30, activityWho: 'all', liveTimer: null };

function show(id) {
  for (const v of ['view-loading', 'view-setup', 'view-signin', 'view-app']) $(`#${v}`).hidden = v !== id;
  const inApp = id === 'view-app';
  $('#tabs').hidden = !inApp;
  $('#signout').hidden = !inApp;
}

let flashTimer = 0;
function flash(message, kind = 'ok') {
  const el = $('#flash');
  el.textContent = message;
  el.className = `notice notice-${kind}`;
  el.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { el.hidden = true; }, kind === 'error' ? 9000 : 4000);
}
const fail = (err) => flash(err.message || String(err), 'error');

// ---------- sign-in ----------

function signinError(message) {
  const el = $('#signin-error');
  el.textContent = message || '';
  el.hidden = !message;
}

function showCodeStep(on) {
  $('#step-google').hidden = on;
  $('#step-code').hidden = !on;
  if (on) { $('#code').value = ''; $('#code').focus(); }
}

let gsiLoading = null;
function loadGoogle() {
  if (window.google?.accounts?.id) return Promise.resolve();
  if (!gsiLoading) {
    gsiLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => { gsiLoading = null; reject(new Error('Google sign-in could not load. Check your connection or ad-blocker, then reload.')); };
      document.head.append(s);
    });
  }
  return gsiLoading;
}

async function renderGoogleButton() {
  const wait = $('#google-wait');
  wait.hidden = false;
  wait.textContent = 'Loading Google sign-in…';
  try {
    await loadGoogle();
    window.google.accounts.id.initialize({
      client_id: state.googleClientId,
      callback: onGoogleCredential,
      auto_select: false,
      cancel_on_tap_outside: true,
      ux_mode: 'popup',
    });
    const box = $('#google-button');
    box.replaceChildren();
    window.google.accounts.id.renderButton(box, { theme: 'outline', size: 'large', text: 'signin_with', shape: 'pill' });
    wait.hidden = true;
  } catch (err) {
    wait.textContent = err.message;
  }
}

async function onGoogleCredential(response) {
  signinError('');
  try {
    await api('POST', '/api/admin/login', { credential: response.credential });
    showCodeStep(true);
  } catch (err) {
    signinError(err.message);
  }
}

function showSignIn(message, { pending = false } = {}) {
  show('view-signin');
  signinError(message || '');
  showCodeStep(pending);
  if (!pending) renderGoogleButton();
}

$('#step-code').addEventListener('submit', async (e) => {
  e.preventDefault();
  signinError('');
  const code = $('#code').value.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(code)) { signinError('Please type the 6 digits from your authenticator app.'); return; }
  const button = $('#step-code button[type=submit]');
  button.disabled = true;
  try {
    await api('POST', '/api/admin/verify-code', { code });
    state.signedIn = true;
    openApp();
  } catch (err) {
    if (err.code === 'ADMIN_LOCKED' || err.code === 'ADMIN_PAUSED' || err.code === 'ADMIN_AUTH') showSignIn(err.message);
    else { signinError(err.message); $('#code').select(); }
  } finally {
    button.disabled = false;
  }
});

$('#code-restart').addEventListener('click', async () => {
  try { await api('POST', '/api/admin/logout', {}); } catch { /* ignore */ }
  showSignIn('');
});

$('#signout').addEventListener('click', async () => {
  try { await api('POST', '/api/admin/logout', {}); } catch { /* ignore */ }
  state.signedIn = false;
  state.catalog = null;
  stopLive();
  $('#panel').replaceChildren();
  window.google?.accounts?.id?.disableAutoSelect?.();
  showSignIn('You are signed out.');
});

// ---------- app shell ----------

function openApp() {
  show('view-app');
  setTab(state.tab);
}

function setTab(tab) {
  state.tab = tab;
  stopLive(); // the live visitor refresh runs only while the Dashboard is open
  for (const b of document.querySelectorAll('#tabs button')) b.setAttribute('aria-current', b.dataset.tab === tab ? 'page' : 'false');
  const panel = $('#panel');
  fill(panel, h('p', { class: 'muted' }, 'Loading…'));
  const views = { dashboard: dashboardView, orders: ordersView, products: productsView, photos: photosView, newsletter: newsletterView, activity: activityView };
  (views[tab] || dashboardView)(panel).catch((err) => { panel.replaceChildren(h('p', { class: 'error' }, err.message)); });
}

for (const b of document.querySelectorAll('#tabs button')) b.addEventListener('click', () => setTab(b.dataset.tab));

const statusPill = (s) => h('span', { class: `pill pill-${s}` }, STATUS_LABEL[s] || s);

// ---------- orders ----------

const orderQuery = { q: '', status: '', page: 1 };

async function ordersView(panel) {
  const params = new URLSearchParams({ page: String(orderQuery.page) });
  if (orderQuery.q) params.set('q', orderQuery.q);
  if (orderQuery.status) params.set('status', orderQuery.status);
  const data = await api('GET', `/api/admin/orders?${params}`);

  const search = h('input', { type: 'search', placeholder: 'Order number, name, email or phone', value: orderQuery.q, 'aria-label': 'Search orders', maxlength: '80' });
  const filter = h('select', { 'aria-label': 'Filter by status' },
    h('option', { value: '' }, 'All statuses'),
    data.statuses.map((s) => h('option', { value: s }, STATUS_LABEL[s] || s)));
  filter.value = orderQuery.status;
  const form = h('form', { class: 'toolbar', onsubmit: (e) => { e.preventDefault(); orderQuery.q = search.value.trim(); orderQuery.status = filter.value; orderQuery.page = 1; setTab('orders'); } },
    search, filter, h('button', { class: 'btn', type: 'submit' }, 'Search'));
  filter.addEventListener('change', () => form.requestSubmit());

  const list = data.orders.length
    ? h('div', { class: 'list' }, data.orders.map((o) => h('button', { type: 'button', class: 'list-item', onclick: () => orderDetail(panel, o.ref) },
      h('div', { class: 'li-main' }, h('strong', {}, o.ref), ' ', statusPill(o.status)),
      h('div', { class: 'li-sub' }, `${o.name} · ${o.city} · ${inr(o.total)}`),
      h('div', { class: 'li-sub muted' }, when(o.createdAt)))))
    : h('p', { class: 'muted' }, orderQuery.q || orderQuery.status ? 'No orders match.' : 'No orders yet.');

  const pager = h('div', { class: 'pager' },
    h('button', { type: 'button', class: 'btn btn-quiet', disabled: data.page <= 1, onclick: () => { orderQuery.page -= 1; setTab('orders'); } }, '‹ Newer'),
    h('span', { class: 'muted' }, `Page ${data.page} of ${data.pages} · ${data.total} order${data.total === 1 ? '' : 's'}`),
    h('button', { type: 'button', class: 'btn btn-quiet', disabled: data.page >= data.pages, onclick: () => { orderQuery.page += 1; setTab('orders'); } }, 'Older ›'));

  fill(panel, h('h1', {}, 'Orders'), form, list, pager);
}

async function orderDetail(panel, ref) {
  fill(panel, h('p', { class: 'muted' }, 'Loading…'));
  let o;
  try { ({ order: o } = await api('GET', `/api/admin/orders/${encodeURIComponent(ref)}`)); } catch (err) { fail(err); return setTab('orders'); }

  const back = h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => setTab('orders') }, '‹ All orders');
  const dl = (pairs) => h('dl', { class: 'facts' }, pairs.filter(([, v]) => v).map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));

  const items = h('table', { class: 'table' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Item'), h('th', { class: 'num' }, 'Qty'), h('th', { class: 'num' }, 'Price'), h('th', { class: 'num' }, 'Total'))),
    h('tbody', {}, o.items.map((l) => h('tr', {},
      h('td', {}, l.name, l.variantLabel ? h('span', { class: 'muted' }, ` (${l.variantLabel})`) : null),
      h('td', { class: 'num' }, String(l.qty)), h('td', { class: 'num' }, inr(l.unitPrice)), h('td', { class: 'num' }, inr(l.lineTotal))))),
    h('tfoot', {},
      h('tr', {}, h('td', { colspan: '3' }, 'Subtotal'), h('td', { class: 'num' }, inr(o.subtotal))),
      h('tr', {}, h('td', { colspan: '3' }, 'Shipping'), h('td', { class: 'num' }, inr(o.shipping))),
      h('tr', {}, h('th', { colspan: '3' }, 'Total'), h('th', { class: 'num' }, inr(o.total)))));

  let statusBox;
  if (o.nextStatuses.length) {
    const select = h('select', { 'aria-label': 'New status' }, o.nextStatuses.map((s) => h('option', { value: s }, STATUS_LABEL[s] || s)));
    const btn = h('button', { type: 'submit', class: 'btn' }, 'Update status');
    statusBox = h('form', { class: 'toolbar', onsubmit: async (e) => {
      e.preventDefault();
      const to = select.value;
      const warn = to === 'cancelled'
        ? `Cancel order ${o.ref}?${o.status === 'paid' ? ' It is PAID - remember to refund the customer in your Razorpay dashboard.' : ''} This cannot be undone.`
        : `Change order ${o.ref} from "${STATUS_LABEL[o.status]}" to "${STATUS_LABEL[to]}"?`;
      if (!window.confirm(warn)) return;
      btn.disabled = true;
      try {
        await api('POST', `/api/admin/orders/${encodeURIComponent(o.ref)}/status`, { status: to, from: o.status });
        flash(`Order ${o.ref} is now "${STATUS_LABEL[to]}".`);
        orderDetail(panel, o.ref);
      } catch (err) { fail(err); btn.disabled = false; }
    } }, h('span', {}, 'Change to'), select, btn);
  } else {
    statusBox = h('p', { class: 'muted' }, 'This order is finished - its status can no longer change.');
  }

  fill(panel, 
    back,
    h('h1', {}, `Order ${o.ref} `, statusPill(o.status)),
    h('p', { class: 'muted' }, `Placed ${when(o.createdAt)} · ${o.mode === 'razorpay' ? 'Online payment (Razorpay)' : 'Order request (no online payment)'}`),
    o.emails && o.emails.length ? h('p', { class: 'muted small' }, 'Emails: ', o.emails.map((e) => `${e.kind} ${e.sentAt ? `sent ${when(e.sentAt)}` : e.gaveUp ? `NOT sent (${e.error})` : e.attempts ? `waiting to retry (${e.error})` : 'being sent'}`).join(' · ')) : null,
    o.oversold ? h('p', { class: 'notice notice-warn' }, 'This customer paid late, after the hold on their items had run out, and an item is no longer in stock. Please contact them: either make another piece or cancel and refund the order.') : null,
    h('div', { class: 'grid2' },
      h('div', { class: 'card' }, h('h2', {}, 'Customer'), dl([['Name', o.contact.name], ['Email', o.contact.email], ['Phone', o.contact.phone]])),
      h('div', { class: 'card' }, h('h2', {}, 'Ship to'), h('address', {}, [o.address.line1, o.address.line2, `${o.address.city}, ${o.address.state} ${o.address.pincode}`].filter(Boolean).map((line) => h('div', {}, line))))),
    o.notes ? h('div', { class: 'card' }, h('h2', {}, 'Customer note'), h('p', { class: 'prewrap' }, o.notes)) : null,
    h('div', { class: 'card' }, h('h2', {}, 'Items'), items),
    h('div', { class: 'card' }, h('h2', {}, 'Payment'), dl([
      ['Razorpay order', o.payment.razorpayOrderId || '-'],
      ['Razorpay payment', o.payment.razorpayPaymentId || '-'],
      ['Last updated', when(o.updatedAt)],
    ])),
    h('div', { class: 'card' }, h('h2', {}, 'Status'), statusBox),
  );
}

// ---------- products & prices ----------

const field = (label, input, hint) => h('label', { class: 'field' }, h('span', {}, label), input, hint ? h('small', { class: 'muted' }, hint) : null);

async function loadCatalog(force = false) {
  if (!state.catalog || force) state.catalog = await api('GET', '/api/admin/catalog');
  return state.catalog;
}

function onSaveError(err, panel) {
  if (err.code === 'CONFLICT') {
    flash(err.message, 'error');
    state.catalog = null;
    productsView(panel);
  } else fail(err);
}

async function productsView(panel) {
  const cat = await loadCatalog(true);
  const list = h('div', { class: 'list' }, cat.products.map((p) => h('button', { type: 'button', class: 'list-item', onclick: () => productForm(panel, p) },
    h('div', { class: 'li-main' }, h('strong', {}, p.name), ' ', p.inStock ? null : h('span', { class: 'pill pill-cancelled' }, 'Sold out'), p.badge ? h('span', { class: 'pill' }, p.badge) : null),
    h('div', { class: 'li-sub' }, `${p.subtitle || ''} · ${inr(p.price)}${cat.stock && cat.stock[p.id] !== undefined ? ` · ${cat.stock[p.id]} in stock` : ''}`),
    h('div', { class: 'li-sub muted' }, p.id))));
  fill(panel, 
    h('h1', {}, 'Products & prices'),
    cat.store.pricesFinal ? null : h('p', { class: 'notice notice-warn' }, 'Preview mode: the shop does not take orders until you tick "Prices are final" in Store settings.'),
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'btn', onclick: () => storeForm(panel) }, 'Store settings'),
      h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => customReviewsForm(panel) }, `Custom order reviews (${(cat.customReviews || []).length})`),
      h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => productForm(panel, null) }, '+ Add a product')),
    list,
  );
}

function storeForm(panel) {
  const cat = state.catalog;
  const s = cat.store;
  const f = {
    pricesFinal: h('input', { type: 'checkbox', checked: s.pricesFinal }),
    flatFee: h('input', { type: 'number', min: '0', max: '100000', step: '1', value: String(s.shipping.flatFee), required: true }),
    freeAbove: h('input', { type: 'number', min: '0', max: '100000', step: '1', value: String(s.shipping.freeAbove), required: true }),
    maxQty: h('input', { type: 'number', min: '1', max: '99', step: '1', value: String(s.maxQtyPerItem), required: true }),
    deliveryNote: h('textarea', { rows: '3', maxlength: '400' }),
    careNote: h('textarea', { rows: '3', maxlength: '400' }),
    contactEmail: h('input', { type: 'email', maxlength: '120', value: s.contactEmail || '' }),
    instagram: h('input', { type: 'url', placeholder: 'https://instagram.com/…', value: s.social?.instagram || '' }),
    pinterest: h('input', { type: 'url', placeholder: 'https://pinterest.com/…', value: s.social?.pinterest || '' }),
    whatsapp: h('input', { inputmode: 'numeric', placeholder: '919876543210', value: s.social?.whatsapp || '' }),
  };
  f.deliveryNote.value = s.deliveryNote || '';
  f.careNote.value = s.careNote || '';
  const save = h('button', { type: 'submit', class: 'btn' }, 'Save store settings');
  const form = h('form', { class: 'card form', onsubmit: async (e) => {
    e.preventDefault();
    if (f.pricesFinal.checked && !s.pricesFinal && !window.confirm('Turn on "Prices are final"? Customers will be able to order at the prices shown.')) return;
    save.disabled = true;
    try {
      state.catalog = await api('PUT', '/api/admin/store', {
        version: cat.version,
        store: {
          pricesFinal: f.pricesFinal.checked,
          maxQtyPerItem: Number(f.maxQty.value),
          shipping: { flatFee: Number(f.flatFee.value), freeAbove: Number(f.freeAbove.value) },
          deliveryNote: f.deliveryNote.value, careNote: f.careNote.value, contactEmail: f.contactEmail.value,
          social: { instagram: f.instagram.value, pinterest: f.pinterest.value, whatsapp: f.whatsapp.value },
        },
      });
      flash('Store settings saved. The shop shows them within a few seconds.');
      productsView(panel);
    } catch (err) { save.disabled = false; onSaveError(err, panel); }
  } },
  h('h2', {}, 'Store settings'),
  h('label', { class: 'check' }, f.pricesFinal, h('span', {}, 'Prices are final - the shop takes orders')),
  h('div', { class: 'grid3' },
    field('Shipping fee (₹)', f.flatFee, '0 = free shipping'),
    field('Free shipping above (₹)', f.freeAbove, '0 = never free'),
    field('Max of one item per order', f.maxQty)),
  field('Delivery note', f.deliveryNote),
  field('Care note', f.careNote),
  field('Contact email', f.contactEmail),
  h('div', { class: 'grid3' }, field('Instagram link', f.instagram), field('Pinterest link', f.pinterest), field('WhatsApp number', f.whatsapp, 'Digits with country code')),
  h('div', { class: 'row' }, save, h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => productsView(panel) }, 'Cancel')));
  fill(panel, h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => productsView(panel) }, '‹ Products'), form);
}

/** Reviews from custom-order customers, shown on the shop's Custom Orders page (/custom-orders). */
function customReviewsForm(panel) {
  const cat = state.catalog;
  const MAX = 50;
  const rows = h('div', {});
  const count = () => rows.children.length;
  const addBtn = h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => { addRow(); rows.lastElementChild.querySelector('input').focus(); } }, '+ Add a review');
  const empty = h('p', { class: 'muted' }, 'No reviews yet. The reviews section stays hidden on the shop until you add one.');
  const refresh = () => { empty.hidden = count() > 0; addBtn.disabled = count() >= MAX; };
  function addRow(r = { name: '', text: '', piece: '' }) {
    const name = h('input', { maxlength: '40', required: true, placeholder: 'e.g. Meera K.', value: r.name || '', 'data-review': 'name' });
    const piece = h('input', { maxlength: '60', placeholder: 'e.g. Name keychain', value: r.piece || '', 'data-review': 'piece' });
    const body = h('textarea', { rows: '3', maxlength: '600', required: true, 'data-review': 'text' });
    body.value = r.text || '';
    const row = h('div', { class: 'card' },
      h('div', { class: 'grid3' }, field('Customer name', name), field('What they ordered', piece, 'Optional')),
      field('Their review', body),
      h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => { row.remove(); refresh(); } }, 'Remove this review'));
    rows.append(row);
    refresh();
  }
  (cat.customReviews || []).forEach(addRow);
  refresh();
  const save = h('button', { type: 'submit', class: 'btn' }, 'Save reviews');
  const form = h('form', { class: 'form', onsubmit: async (e) => {
    e.preventDefault();
    const val = (row, k) => row.querySelector(`[data-review="${k}"]`).value;
    const reviews = [...rows.children].map((row) => ({ name: val(row, 'name'), text: val(row, 'text'), piece: val(row, 'piece') }));
    save.disabled = true;
    try {
      state.catalog = await api('PUT', '/api/admin/custom-reviews', { version: cat.version, reviews });
      flash('Reviews saved. The Custom Orders page shows them within a few seconds.');
      productsView(panel);
    } catch (err) { save.disabled = false; onSaveError(err, panel); }
  } },
  h('h2', {}, 'Custom order reviews'),
  h('p', { class: 'muted' }, 'Kind words from customers who ordered a custom piece. They appear on the Custom Orders page, in this order. Only add reviews real customers gave you.'),
  empty, rows,
  h('div', { class: 'row' }, addBtn),
  h('div', { class: 'row' }, save, h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => productsView(panel) }, 'Cancel')));
  fill(panel, h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => productsView(panel) }, '‹ Products'), form);
}

/** "Pink #F4D8D5" per line -> [{ label, swatch }]; keeps the id of an existing colour with the same name. */
function parseVariants(text, existing = []) {
  return text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const m = /^(.*?)\s*(#[0-9a-fA-F]{6})?$/.exec(line);
    const label = (m[1] || line).trim();
    const old = existing.find((v) => v.label.toLowerCase() === label.toLowerCase());
    return { ...(old ? { id: old.id } : {}), label, ...(m[2] ? { swatch: m[2].toUpperCase() } : {}) };
  });
}

function productForm(panel, p, { scrollToPhotos = false } = {}) {
  const cat = state.catalog;
  const isNew = !p;
  const stockBefore = p && cat.stock && cat.stock[p.id] !== undefined ? cat.stock[p.id] : null;
  const v = p || { id: '', name: '', subtitle: '', price: 199, collection: cat.collections[0].id, tags: [], badge: '', description: '', details: [], variants: [], inStock: true };
  const f = {
    id: h('input', { value: v.id, maxlength: '60', pattern: '[a-z0-9]+(-[a-z0-9]+)*', required: true, placeholder: 'e.g. sunny-side' }),
    name: h('input', { value: v.name, maxlength: '80', required: true }),
    subtitle: h('input', { value: v.subtitle || '', maxlength: '80' }),
    price: h('input', { type: 'number', min: '1', max: '100000', step: '1', value: String(v.price), required: true }),
    collection: h('select', {}, cat.collections.map((c) => h('option', { value: c.id }, c.title))),
    badge: h('select', {}, cat.badges.map((b) => h('option', { value: b }, b || 'No badge'))),
    inStock: h('input', { type: 'checkbox', checked: v.inStock }),
    stock: h('input', { type: 'number', min: '0', max: '100000', step: '1', placeholder: 'Not counted', value: stockBefore === null ? '' : String(stockBefore) }),
    description: h('textarea', { rows: '4', maxlength: '1200', required: true }),
    details: h('textarea', { rows: '4' }),
    variants: h('textarea', { rows: '3', placeholder: 'Pink #F4D8D5\nYellow #F6E7A9' }),
  };
  f.collection.value = v.collection;
  f.badge.value = v.badge || '';
  f.description.value = v.description || '';
  f.details.value = (v.details || []).join('\n');
  f.variants.value = (v.variants || []).map((x) => `${x.label}${x.swatch ? ` ${x.swatch}` : ''}`).join('\n');
  const tagBoxes = cat.tags.map((t) => h('label', { class: 'check' }, h('input', { type: 'checkbox', value: t, checked: (v.tags || []).includes(t) }), h('span', {}, t)));

  const save = h('button', { type: 'submit', class: 'btn' }, isNew ? 'Add product' : 'Save product');
  const form = h('form', { class: 'card form', onsubmit: async (e) => {
    e.preventDefault();
    const product = {
      name: f.name.value, subtitle: f.subtitle.value, price: Number(f.price.value), collection: f.collection.value,
      tags: tagBoxes.map((l) => $('input', l)).filter((i) => i.checked).map((i) => i.value),
      badge: f.badge.value, inStock: f.inStock.checked, description: f.description.value,
      details: f.details.value.split('\n').map((d) => d.trim()).filter(Boolean),
      variants: parseVariants(f.variants.value, v.variants),
    };
    if (isNew) product.id = f.id.value.trim();
    // Empty = not counted (made to order). A number = how many can be ordered right now.
    const stockText = f.stock.value.trim();
    const stockNow = stockText === '' ? null : Number(stockText);
    if (stockNow !== null && (!Number.isInteger(stockNow) || stockNow < 0)) { flash('Number in stock must be a whole number, or left empty.', 'error'); f.stock.focus(); return; }
    save.disabled = true;
    try {
      state.catalog = isNew
        ? await api('POST', '/api/admin/products', { version: cat.version, product })
        : await api('PUT', `/api/admin/products/${encodeURIComponent(v.id)}`, { version: cat.version, product });
      if (stockNow !== stockBefore) state.catalog = await api('PUT', `/api/admin/products/${encodeURIComponent(isNew ? product.id : v.id)}/stock`, { qty: stockNow });
      if (isNew) {
        // Stay on the new product so its photos can be added straight away.
        flash(`"${product.name}" was added. Now add its photos below.`);
        const added = state.catalog.products.find((x) => x.id === product.id);
        if (added) { productForm(panel, added, { scrollToPhotos: true }); return; }
      } else flash(`"${product.name}" was saved. The shop shows the change within a few seconds.`);
      productsView(panel);
    } catch (err) { save.disabled = false; onSaveError(err, panel); }
  } },
  h('h2', {}, isNew ? 'Add a product' : `Edit "${v.name}"`),
  isNew ? field('Product code (used in the web address and photo names)', f.id, 'Lowercase letters, numbers and dashes. Cannot be changed later.') : h('p', { class: 'muted small' }, `Product code: ${v.id}`),
  h('div', { class: 'grid2' }, field('Name', f.name), field('Subtitle', f.subtitle)),
  h('div', { class: 'grid3' },
    field('Price (₹, whole rupees)', f.price),
    field('Number in stock', f.stock, stockBefore === null ? 'Empty = made to order (not counted).' : `The shop has ${stockBefore} available now. Empty = stop counting.`),
    h('label', { class: 'check check-field' }, f.inStock, h('span', {}, 'In stock (untick to hide the Buy buttons)'))),
  h('p', { class: 'muted small' }, 'With a number in stock, the shop counts down as orders come in, shows "Only 2 left" when few remain and "Sold out" at 0, and never sells the last one twice.'),
  h('div', { class: 'grid2' }, field('Collection', f.collection), field('Badge', f.badge)),
  h('fieldset', { class: 'tags' }, h('legend', {}, 'Tags'), tagBoxes),
  field('Description', f.description),
  field('Details (one per line, max 12)', f.details),
  field('Colour options (one per line: name, then optionally a colour like #D96868)', f.variants),
  h('div', { class: 'row' }, save, h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => productsView(panel) }, 'Cancel'),
    isNew ? null : h('button', { type: 'button', class: 'btn btn-danger', onclick: async () => {
      if (!window.confirm(`Delete "${v.name}" from the shop? It disappears from the website straight away. (Its photos stay in the photos folder.)`)) return;
      try {
        state.catalog = await api('DELETE', `/api/admin/products/${encodeURIComponent(v.id)}`, { version: cat.version });
        flash(`"${v.name}" was deleted.`);
        productsView(panel);
      } catch (err) { onSaveError(err, panel); }
    } }, 'Delete product')));
  // Photos are saved straight away (they do not wait for "Save product"), so a new product needs saving first.
  let photos = null;
  const photoCard = h('section', { class: 'card', id: 'product-photos', 'aria-labelledby': 'product-photos-title' },
    h('h2', { id: 'product-photos-title' }, 'Photos'),
    isNew
      ? h('p', { class: 'muted' }, 'Click "Add product" first. You can then add photos right here.')
      : (photos = photoManager(v.id)).el);
  fill(panel, h('button', { type: 'button', class: 'btn btn-quiet', onclick: () => productsView(panel) }, '‹ Products'), form, photoCard);
  if (photos) photos.load();
  if (scrollToPhotos) photoCard.scrollIntoView({ block: 'start' });
  else (isNew ? f.id : f.name).focus();
}

// ---------- photos ----------

let photoProduct = '';

/**
 * Upload, reorder and delete the photos of one product. Returns { el, load() }.
 * Used by the Photos tab and inside the product form.
 */
function photoManager(productId) {
  const grid = h('div', { class: 'photos' });
  const status = h('p', { class: 'muted small', role: 'status', 'aria-live': 'polite' });
  const inputId = `photo-file-${productId}`;
  const file = h('input', { type: 'file', accept: PHOTO_TYPES.join(','), multiple: true /* no HEIC here: then iPhone Safari converts to JPEG itself */, class: 'visually-hidden', id: inputId });
  const uploadLabel = h('label', { class: 'btn', for: inputId }, '+ Upload photos');
  const base = `/api/admin/products/${encodeURIComponent(productId)}/photos`;

  async function load() {
    grid.replaceChildren(h('p', { class: 'muted' }, 'Loading…'));
    let photos;
    try { ({ photos } = await api('GET', base)); } catch (err) { grid.replaceChildren(h('p', { class: 'error' }, err.message)); return; }
    drawGrid(photos);
  }

  function drawGrid(photos) {
    if (!photos.length) { grid.replaceChildren(h('p', { class: 'muted' }, 'No photos yet. The first photo you upload becomes the main photo.')); return; }
    const order = photos.map((p) => p.slug);
    const move = async (from, to) => {
      const next = [...order];
      const [x] = next.splice(from, 1);
      next.splice(to, 0, x);
      try { drawGrid((await api('POST', `${base}/order`, { order: next })).photos); flash('Photo order saved.'); } catch (err) { fail(err); load(); }
    };
    grid.replaceChildren(...photos.map((p, i) => h('figure', { class: 'photo' },
      p.thumb ? h('img', { src: p.thumb, alt: `Photo ${i + 1}`, loading: 'lazy' }) : h('div', { class: 'photo-missing' }, 'Converting…'),
      h('figcaption', {},
        h('span', {}, p.main ? h('strong', {}, 'Main photo') : `Photo ${i + 1}`),
        h('span', { class: 'photo-actions' },
          i > 0 ? h('button', { type: 'button', class: 'btn btn-small btn-quiet', title: 'Make this the main photo', onclick: () => move(i, 0) }, '★ Main') : null,
          i > 0 ? h('button', { type: 'button', class: 'btn btn-small btn-quiet', 'aria-label': 'Move earlier', onclick: () => move(i, i - 1) }, '←') : null,
          i < photos.length - 1 ? h('button', { type: 'button', class: 'btn btn-small btn-quiet', 'aria-label': 'Move later', onclick: () => move(i, i + 1) }, '→') : null,
          h('button', { type: 'button', class: 'btn btn-small btn-danger', onclick: async () => {
            if (!window.confirm(`Delete photo ${i + 1}? The original file is removed from the photos folder too. This cannot be undone.`)) return;
            try { drawGrid((await api('DELETE', `${base}/${encodeURIComponent(p.slug)}`)).photos); flash('Photo deleted.'); } catch (err) { fail(err); load(); }
          } }, 'Delete'))))));
  }

  file.addEventListener('change', async () => {
    const files = [...file.files];
    file.value = '';
    for (const [n, original] of files.entries()) {
      status.textContent = `Preparing ${n + 1} of ${files.length}: ${original.name}…`;
      const f = await prepareForUpload(original);
      if (!f) {
        fail(isHeic(original)
          ? `"${original.name}" is an iPhone HEIC photo this browser cannot open. On the iPhone, upload it from Safari (it converts automatically), or set Settings > Camera > Formats > Most Compatible, or export it as JPG.`
          : PHOTO_TYPES.includes(original.type) ? `"${original.name}" is larger than 15 MB and could not be made smaller here. Please export it at a smaller size.`
            : `"${original.name}" is not a JPG, PNG, WebP or AVIF photo.`);
        continue;
      }
      status.textContent = `Uploading ${n + 1} of ${files.length}: ${original.name}…`;
      try { drawGrid((await api('POST', base, undefined, { raw: f })).photos); } catch (err) { fail(`${f.name}: ${err.message}`); }
    }
    status.textContent = files.length ? 'Done. The shop shows new photos within a few seconds.' : '';
  });

  const el = h('div', { class: 'photo-manager' },
    h('div', { class: 'toolbar' }, uploadLabel, file),
    h('p', { class: 'muted small' }, 'JPG, PNG, WebP or AVIF, up to 15 MB each, up to 8 per product. The first photo is the main one; the second shows when a customer hovers over the product.'),
    status, grid);
  return { el, load };
}

async function photosView(panel) {
  const cat = await loadCatalog(true);
  if (!cat.products.some((p) => p.id === photoProduct)) photoProduct = cat.products[0]?.id || '';
  const pick = h('select', { 'aria-label': 'Product' }, cat.products.map((p) => h('option', { value: p.id }, p.name)));
  pick.value = photoProduct;
  const holder = h('div', {});
  const show = () => { const m = photoManager(photoProduct); holder.replaceChildren(m.el); m.load(); };
  pick.addEventListener('change', () => { photoProduct = pick.value; show(); });
  fill(panel, h('h1', {}, 'Photos'), h('div', { class: 'toolbar' }, pick), holder);
  show();
}

// ---------- newsletter ----------

async function newsletterView(panel) {
  const data = await api('GET', '/api/admin/subscribers');
  fill(panel, 
    h('h1', {}, 'Newsletter'),
    h('div', { class: 'row' },
      h('p', {}, `${data.count} subscriber${data.count === 1 ? '' : 's'}`),
      data.count ? h('a', { class: 'btn', href: '/api/admin/subscribers.csv', download: 'bunayi-newsletter.csv' }, 'Download CSV') : null),
    data.count
      ? h('table', { class: 'table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Email'), h('th', {}, 'Subscribed'))),
        h('tbody', {}, data.subscribers.map((s) => h('tr', {}, h('td', {}, s.email), h('td', {}, when(s.createdAt))))))
      : h('p', { class: 'muted' }, 'Nobody has subscribed yet.'));
}

// ---------- activity ----------

const EVENT_LABEL = {
  sign_in: 'Signed in', sign_in_failed: 'Sign-in refused', sign_in_locked: 'Sign-in locked (too many tries)', sign_in_paused: 'Sign-in paused for an hour (too many wrong codes)', sign_out: 'Signed out',
  order_status: 'Order status changed', store_edit: 'Store settings edited', stock_edit: 'Stock count changed', custom_reviews_edit: 'Custom order reviews edited', product_edit: 'Product edited', product_add: 'Product added',
  product_delete: 'Product deleted', photo_upload: 'Photo uploaded', photo_delete: 'Photo deleted', photo_reorder: 'Photos reordered',
  newsletter_export: 'Newsletter list downloaded',
  customer_sign_in: 'Customer signed in', customer_sign_out: 'Customer signed out', customer_sign_in_failed: 'Customer sign-in refused',
};

function describeDetail(e) {
  const d = e.detail || {};
  if (e.event === 'order_status') return `${d.ref}: ${STATUS_LABEL[d.from] || d.from} → ${STATUS_LABEL[d.to] || d.to}`;
  if (d.reason) return d.reason;
  if (d.id) return [d.id, d.file || d.photo].filter(Boolean).join(' · ');
  if (d.count !== undefined) return `${d.count} emails`;
  return '';
}

const ACTIVITY_FILTERS = [['all', 'Everything'], ['admin', 'Admin activity'], ['customers', 'Customer sign-ins']];
const ACTIVITY_NOTE = {
  all: 'The latest 200 entries from both lists, newest first.',
  admin: 'Your own sign-ins and every change made on this admin page. "Sign-in refused" from an address you do not know means someone tried to get in - they were stopped.',
  customers: 'When customers sign in to or out of their shop accounts with Google. Refused attempts are usually harmless (an expired or cancelled Google sign-in).',
};

async function activityView(panel) {
  const who = state.activityWho || 'all';
  const data = await api('GET', `/api/admin/activity?who=${encodeURIComponent(who)}`);
  const filters = h('div', { class: 'segmented', role: 'group', 'aria-label': 'Show activity for' },
    ACTIVITY_FILTERS.map(([key, label]) => h('button', {
      type: 'button', 'aria-pressed': key === who ? 'true' : 'false',
      onclick: () => { state.activityWho = key; setTab('activity'); },
    }, label)));
  const rows = data.events.map((e) => h('tr', { class: /failed|locked/.test(e.event) ? 'row-warn' : null },
    h('td', {}, when(e.at)),
    h('td', {}, h('span', { class: `pill pill-src-${e.source}` }, e.source === 'customer' ? 'Customer' : 'Admin')),
    h('td', {}, EVENT_LABEL[e.event] || e.event),
    h('td', {}, describeDetail(e)),
    h('td', { class: 'muted' }, [e.actor, e.ip].filter(Boolean).join(' · '))));
  fill(panel,
    h('h1', {}, 'Activity'),
    filters,
    h('p', { class: 'muted small' }, ACTIVITY_NOTE[who]),
    rows.length
      ? h('div', { class: 'table-wrap' }, h('table', { class: 'table table-stack' },
        h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Type'), h('th', {}, 'What'), h('th', {}, 'Details'), h('th', {}, 'Who / from'))),
        h('tbody', {}, rows)))
      : h('p', { class: 'muted' }, 'Nothing yet.'));
}

// ---------- dashboard ----------

const PERIOD_OPTIONS = [[7, 'Last 7 days'], [30, 'Last 30 days'], [90, 'Last 90 days'], [365, 'Last 12 months'], [0, 'All time']];
const SVG_NS = 'http://www.w3.org/2000/svg';
const CHART_COLOR = '#B34848'; // brand strawberry (deep) - checked: 4.6:1 against the card background
const svg = (tag, attrs = {}) => { const el = document.createElementNS(SVG_NS, tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v)); return el; };
const pct = (part, whole) => (whole ? `${Math.round((part / whole) * 100)}%` : '–');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function periodLabel(key, unit) {
  const [y, m, d] = key.split('-').map(Number);
  return unit === 'month' ? `${MONTHS[m - 1]} ${y}` : `${d} ${MONTHS[m - 1]}`;
}

const stat = (label, value, note) => h('div', { class: 'stat' }, h('div', { class: 'stat-label' }, label), h('div', { class: 'stat-value' }, value), note ? h('div', { class: 'stat-note muted small' }, note) : null);

/**
 * Bar chart of one measure over time. Hover (or tap / keyboard focus) a bar to read its exact
 * value; the same numbers are always available in the "Show the numbers" table under it.
 */
function barChart({ title, points, unit, value, format, describe }) {
  // Drawn at roughly the size it will appear, so the 11px labels stay readable on phones too.
  const W = Math.round(Math.min(640, Math.max(300, window.innerWidth - 72))); const H = W < 480 ? 170 : 190; const top = 12; const bottom = 26; const left = 4; const right = 4;
  const max = Math.max(0, ...points.map(value));
  const n = points.length || 1;
  const slot = (W - left - right) / n;
  const gap = Math.min(2, slot * 0.25);
  const bw = Math.max(1, slot - gap);
  const plotH = H - top - bottom;
  const chart = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': `${title}. ${max ? `Highest: ${format(max)}.` : 'No data in this period.'} The numbers are in the table below.` });
  // Recessive baseline + a light top gridline at the maximum.
  chart.append(svg('line', { x1: left, x2: W - right, y1: top + plotH + 0.5, y2: top + plotH + 0.5, stroke: 'rgba(117,89,74,.35)', 'stroke-width': 1 }));
  if (max) {
    chart.append(svg('line', { x1: left, x2: W - right, y1: top + 0.5, y2: top + 0.5, stroke: 'rgba(117,89,74,.15)', 'stroke-width': 1, 'stroke-dasharray': '3 4' }));
    const t = svg('text', { x: W - right, y: top - 2, 'text-anchor': 'end', class: 'chart-axis' }); t.textContent = format(max); chart.append(t);
  }
  const readout = h('p', { class: 'chart-readout muted small' }, max ? 'Hover or tap a bar to see its numbers.' : 'Nothing in this period yet.');
  points.forEach((p, i) => {
    const v = value(p);
    const x = left + i * slot + gap / 2;
    const bh = max ? Math.max(v > 0 ? 2 : 0, (v / max) * plotH) : 0;
    const y = top + plotH - bh;
    const r = Math.min(4, bw / 2, bh);
    const text = `${periodLabel(p.key, unit)}: ${describe(p)}`;
    // Hit area: the whole column, taller and wider than the bar itself.
    const hit = svg('rect', { x: left + i * slot, y: top, width: slot, height: plotH, fill: 'transparent', tabindex: '0', 'aria-label': text, class: 'chart-hit' });
    const show = () => { readout.textContent = text; bar.setAttribute('fill-opacity', '1'); };
    const hide = () => { bar.setAttribute('fill-opacity', '.85'); };
    hit.addEventListener('mouseenter', show); hit.addEventListener('focus', show); hit.addEventListener('click', show);
    hit.addEventListener('mouseleave', hide); hit.addEventListener('blur', hide);
    // Rounded top corners, square at the baseline.
    const bar = svg('path', {
      d: bh ? `M${x},${y + bh} V${y + r} Q${x},${y} ${x + r},${y} H${x + bw - r} Q${x + bw},${y} ${x + bw},${y + r} V${y + bh} Z` : '',
      fill: CHART_COLOR, 'fill-opacity': '.85', 'pointer-events': 'none',
    });
    chart.append(bar, hit);
  });
  // A few date labels only (first, middle, last) so they never collide.
  const marks = [...new Set([0, Math.floor((n - 1) / 2), n - 1])].filter((i) => points[i]);
  for (const i of marks) {
    const t = svg('text', { x: left + i * slot + slot / 2, y: H - 8, 'text-anchor': i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle', class: 'chart-axis' });
    if (i === 0) t.setAttribute('x', String(left)); if (i === n - 1 && n > 1) t.setAttribute('x', String(W - right));
    t.textContent = periodLabel(points[i].key, unit);
    chart.append(t);
  }
  const table = h('details', { class: 'chart-table' }, h('summary', {}, 'Show the numbers'),
    h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('tbody', {}, points.filter((p) => value(p) > 0).map((p) => h('tr', {}, h('td', {}, periodLabel(p.key, unit)), h('td', { class: 'num' }, describe(p))))))));
  return h('figure', { class: 'chart-figure' }, h('figcaption', { class: 'chart-title' }, title), chart, readout, table);
}

const simpleTable = (head, rows, emptyText) => (rows.length
  ? h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('thead', {}, h('tr', {}, head.map(([label, num]) => h('th', { class: num ? 'num' : null }, label)))),
    h('tbody', {}, rows.map((cells) => h('tr', {}, cells.map((c, i) => h('td', { class: head[i][1] ? 'num' : null }, c)))))))
  : h('p', { class: 'muted small' }, emptyText));

// Live visitors: refreshed every 15 s while the Dashboard is open and the window is on screen.
// The server treats these refreshes as "not active", so the 30-minute auto sign-out still works.
function stopLive() { clearInterval(state.liveTimer); state.liveTimer = null; }

async function refreshLive(box) {
  if (!box.isConnected) { stopLive(); return; }
  if (document.visibilityState !== 'visible') return;
  let d;
  try { d = await api('GET', '/api/admin/live'); } catch (err) {
    if (err.status === 401) { stopLive(); return; }
    fill(box, h('p', { class: 'error small' }, 'Could not refresh the live count. It will try again shortly.'));
    return;
  }
  if (!box.isConnected) return;
  const ago = (iso) => { const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000)); return s < 60 ? 'just now' : `${Math.round(s / 60)} min ago`; };
  fill(box,
    h('div', { class: 'live-head' },
      h('span', { class: 'live-dot', 'aria-hidden': 'true' }),
      h('h2', {}, 'On the shop right now'),
      h('span', { class: 'muted small' }, `updated ${new Date(d.at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`)),
    h('div', { class: 'stats' },
      stat('Visitors', String(d.total)),
      stat('Signed in', String(d.signedIn)),
      stat('Guests', String(d.guests))),
    d.total
      ? h('div', { class: 'grid2' },
        h('div', {}, h('h3', {}, 'Pages being viewed'), simpleTable([['Page'], ['Visitors', true]], d.pages.map((p) => [p.label, String(p.count)]), '')),
        h('div', {}, h('h3', {}, 'Signed-in customers online'),
          simpleTable([['Customer'], ['Looking at'], ['Since']], d.customers.map((c) => [[c.name || '(no name)', h('br'), h('span', { class: 'muted small' }, c.email)], c.page, ago(c.since)]), 'No signed-in customers right now.')))
      : h('p', { class: 'muted small' }, 'Nobody is browsing at the moment. A visitor shows up here a few seconds after opening the shop and drops off about a minute after closing it.'));
}

/** Visitor statistics: one bar per day (or per month for long periods), with empty days filled in. */
function trafficSection(t, days, periodName) {
  if (!t) return null;
  const monthly = !days || days > 90;
  const byKey = new Map();
  for (const r of t.series) {
    const key = monthly ? r.day.slice(0, 7) : r.day;
    const cur = byKey.get(key) || { key, visitors: 0, views: 0 };
    cur.visitors += r.visitors; cur.views += r.views;
    byKey.set(key, cur);
  }
  let points = [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
  if (!monthly) {
    // Every day of the period, so quiet days show as empty bars instead of disappearing.
    const istToday = new Date(Date.now() + 330 * 60_000);
    points = Array.from({ length: days }, (_, i) => {
      const d = new Date(istToday.getTime() - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10);
      return byKey.get(d) || { key: d, visitors: 0, views: 0 };
    });
  }
  return h('section', { class: 'card' },
    h('h2', {}, 'Visitors'),
    h('p', { class: 'muted small' }, 'Counted by the shop itself: daily totals only. No cookies, no tracking scripts, and no visitor is stored.'),
    h('div', { class: 'stats' },
      stat('Visitors', String(t.visitors), 'each browser counted once a day'),
      stat('Page views', String(t.views)),
      stat('Pages per visitor', t.visitors ? (t.views / t.visitors).toFixed(1) : '–')),
    barChart({
      title: `Visitors per ${monthly ? 'month' : 'day'} (${periodName})`, points, unit: monthly ? 'month' : 'day',
      value: (pt) => pt.visitors, format: (v) => String(v), describe: (pt) => `${pt.visitors} visitor${pt.visitors === 1 ? '' : 's'}, ${pt.views} page view${pt.views === 1 ? '' : 's'}`,
    }),
    h('div', { class: 'grid2' },
      h('div', {}, h('h3', {}, 'Most viewed pages'), simpleTable([['Page'], ['Views', true]], t.pages.map((p) => [p.label, String(p.views)]), 'No visits in this period yet.')),
      h('div', {}, h('h3', {}, 'Where visitors came from'),
        h('p', { class: 'muted small' }, 'Other websites and apps that sent visitors (people who typed the address are not listed).'),
        simpleTable([['Site'], ['Visitors', true]], t.sources.map((s) => [s.source, String(s.visits)]), 'No visitors from other sites yet.'))));
}

/** Site health: is everything working, and when was the last backup? */
async function healthSection(box) {
  let d;
  try { d = await api('GET', '/api/admin/health'); } catch (err) { if (box.isConnected) fill(box, h('h2', {}, 'Site health'), h('p', { class: 'error small' }, err.message)); return; }
  if (!box.isConnected) return;
  const backupNote = !d.backups.everyHours ? 'automatic backups are off (BACKUP_EVERY_HOURS=0)'
    : d.backups.lastError ? `LAST BACKUP FAILED: ${d.backups.lastError}`
      : `automatic, every ${d.backups.everyHours} hours`;
  const backupOld = d.backups.everyHours && (d.backups.ageHours === null || d.backups.ageHours > d.backups.everyHours * 2);
  const problems = [
    !d.ok && 'The database is not answering. Restart the site; if it continues, restore the newest backup (see docs/OPERATIONS.md).',
    backupOld && 'No recent backup. Check the "backups" folder and the log for errors.',
    d.emails.gaveUp && `${d.emails.gaveUp} order email(s) could not be sent after several tries. Check the email settings in .env.`,
    d.errors.last24h && `${d.errors.last24h} error(s) in the last 24 hours - see below and the log file.`,
  ].filter(Boolean);
  fill(box,
    h('h2', {}, 'Site health'),
    problems.length
      ? h('div', { class: 'notice notice-warn' }, h('strong', {}, 'Needs a look:'), h('ul', {}, problems.map((p) => h('li', {}, p))))
      : h('p', { class: 'ok-msg' }, '✓ Everything is working.'),
    h('div', { class: 'stats' },
      stat('Database', d.ok ? 'OK' : 'NOT ANSWERING'),
      stat('Running for', d.uptimeHours < 48 ? `${d.uptimeHours} h` : `${Math.round(d.uptimeHours / 24)} days`, `since ${when(d.startedAt)}`),
      stat('Last backup', d.backups.last ? when(d.backups.last) : 'none yet', backupNote),
      stat('Order emails', d.emails.on ? 'On' : 'Off', d.emails.on ? `${d.emails.waiting} waiting, ${d.emails.gaveUp} failed` : 'set up SMTP in .env to send them'),
      stat('Problem alerts', d.alerts.on ? 'On' : 'Off', d.alerts.on ? 'emailed to the admin Gmail, at most hourly' : 'need the order-email settings'),
      stat('Errors (24 h)', d.errors.last24h === null ? '–' : String(d.errors.last24h))),
    d.errors.recent.length
      ? h('details', {}, h('summary', {}, 'Latest errors'), simpleTable([['When'], ['What happened']], d.errors.recent.map((e) => [when(e.at), e.message]), ''))
      : null);
}

async function dashboardView(panel) {
  const days = state.dashDays ?? 30;
  const d = await api('GET', `/api/admin/insights?days=${days}`);
  const s = d.sales; const c = d.customers; const p = d.products; const pl = d.places;
  const periodName = PERIOD_OPTIONS.find(([v]) => v === days)?.[1].toLowerCase() || '';

  const periodSelect = h('select', { 'aria-label': 'Period', onchange: (e) => { state.dashDays = Number(e.target.value); setTab('dashboard'); } },
    PERIOD_OPTIONS.map(([v, label]) => { const o = h('option', { value: String(v) }, label); if (v === days) o.selected = true; return o; }));

  const liveBox = h('section', { class: 'card live', 'aria-live': 'off' }, h('p', { class: 'muted' }, 'Checking who is online…'));
  const healthBox = h('section', { class: 'card', 'aria-live': 'polite' }, h('h2', {}, 'Site health'), h('p', { class: 'muted' }, 'Checking…'));

  const statusRows = s.byStatus.sort((a, b) => b.count - a.count).map((r) => [statusPill(r.status), String(r.count), inr(r.total)]);

  fill(panel,
    h('div', { class: 'toolbar' }, h('h1', { class: 'grow' }, 'Dashboard'), periodSelect),
    healthBox,
    liveBox,
    trafficSection(d.traffic, days, periodName),

    h('section', { class: 'card' },
      h('h2', {}, 'Sales & orders'),
      h('div', { class: 'stats' },
        stat('Revenue', inr(s.revenue), 'paid, confirmed, shipped & delivered'),
        stat('Orders', String(s.orders)),
        stat('Average order', s.orders ? inr(s.averageOrder) : '–'),
        stat('Order requests', String(s.requested), 'waiting for you to confirm'),
        stat('Unfinished payments', String(s.unpaid), 'customer started paying but stopped')),
      barChart({
        title: `Revenue per ${s.series.unit} (${periodName})`, points: s.series.points, unit: s.series.unit,
        value: (pt) => pt.total, format: inr, describe: (pt) => `${inr(pt.total)} from ${pt.n} order${pt.n === 1 ? '' : 's'}`,
      }),
      h('h3', {}, 'Orders by status'),
      simpleTable([['Status'], ['Orders', true], ['Value', true]], statusRows, 'No orders in this period.')),

    h('section', { class: 'card' },
      h('h2', {}, 'Customers'),
      h('div', { class: 'stats' },
        stat('Customer accounts', String(c.total), 'signed in with Google at least once'),
        stat('New accounts', String(c.newInPeriod), periodName),
        stat('Active accounts', String(c.activeLast30Days), 'signed in during the last 30 days'),
        stat('Buyers', String(c.buyers), 'including guests'),
        stat('Repeat buyers', String(c.repeatBuyers), c.buyers ? `${pct(c.repeatBuyers, c.buyers)} of buyers ordered 2+ times` : ''),
        stat('Newsletter', String(c.subscribers), 'subscribers in total')),
      barChart({
        title: `New customer accounts per ${c.signups.unit} (${periodName})`, points: c.signups.points, unit: c.signups.unit,
        value: (pt) => pt.n, format: (v) => String(v), describe: (pt) => `${pt.n} new account${pt.n === 1 ? '' : 's'}`,
      }),
      h('h3', {}, 'Top customers by spend'),
      simpleTable([['Customer'], ['Orders', true], ['Spent', true], ['Last order']],
        c.top.map((t) => [[t.name, h('br'), h('span', { class: 'muted small' }, t.email)], String(t.orders), inr(t.spent), when(t.lastOrder)]),
        'No paid orders in this period yet.')),

    h('div', { class: 'grid2' },
      h('section', { class: 'card' },
        h('h2', {}, 'Best sellers'),
        simpleTable([['Product'], ['Sold', true], ['Revenue', true]], p.bestSellers.map((r) => [r.name, String(r.qty), inr(r.revenue)]), 'Nothing sold in this period yet.')),
      h('section', { class: 'card' },
        h('h2', {}, 'Most wishlisted'),
        h('p', { class: 'muted small' }, 'From signed-in customers (guests keep their wishlist on their own device).'),
        simpleTable([['Product'], ['Customers', true]], p.mostWishlisted.map((r) => [r.name, String(r.customers)]), 'No saved wishlists yet.'))),

    h('section', { class: 'card' },
      h('h2', {}, 'In bags, not bought yet'),
      h('p', { class: 'muted small' }, 'Products sitting in signed-in customers\' bags right now - a hint of what people are considering.'),
      simpleTable([['Product'], ['Customers', true], ['Pieces', true]], p.inBags.map((r) => [r.name, String(r.customers), String(r.qty)]), 'No bags saved right now.')),

    h('div', { class: 'grid2' },
      h('section', { class: 'card' },
        h('h2', {}, 'Top states'),
        simpleTable([['State'], ['Orders', true], ['Value', true]], pl.states.map((r) => [r.state, String(r.orders), inr(r.total)]), 'No paid orders in this period yet.')),
      h('section', { class: 'card' },
        h('h2', {}, 'Top cities'),
        simpleTable([['City'], ['Orders', true], ['Value', true]], pl.cities.map((r) => [[r.city, h('span', { class: 'muted small' }, ` · ${r.state}`)], String(r.orders), inr(r.total)]), 'No paid orders in this period yet.'))),

    h('p', { class: 'muted small' }, `Revenue, sales and customer figures leave out cancelled orders (they appear only under Orders by status). Dates use Indian time. Updated ${when(d.generatedAt)}.`));

  healthSection(healthBox);
  stopLive();
  refreshLive(liveBox);
  state.liveTimer = setInterval(() => refreshLive(liveBox), 15_000);
}

// ---------- start ----------

async function start() {
  let st;
  try { st = await api('GET', '/api/admin/status'); } catch (err) {
    show('view-loading');
    $('#view-loading').replaceChildren(h('p', { class: 'error' }, err.message));
    return;
  }
  if (!st.configured) {
    show('view-setup');
    const missing = Array.isArray(st.missing) ? st.missing : [];
    $('#setup-missing').replaceChildren(...(missing.length
      ? missing.map((m) => h('li', {}, h('code', {}, m), ' is not set'))
      : [h('li', {}, "Which ones are missing is listed in the site's own messages: the window where it was started, or your hosting service's logs.")]));
    return;
  }
  state.googleClientId = st.googleClientId;
  if (st.stage === 'full') { state.signedIn = true; openApp(); return; }
  showSignIn('', { pending: st.stage === 'pending' });
}

start();
