// Page views. Each returns { title, body, after? } - `after(root)` wires up page-only behaviour.
import { html, raw, mount, $, $$, state, cart, wishlist, account, money, api, go, TAGS, CATEGORIES, lastOrder } from './lib.js';
import { icon, art } from './art.js';
import { media, SIZES, srcsetOf, productGrid, productCard, sectionHead, wishButton, searchProducts, toast, openPanel } from './ui.js';
import { normaliseEmail } from './shared/rules.js';

const byIds = (ids) => ids.map((id) => state.byId.get(id)).filter(Boolean);
const firstWithPhoto = (products) => products.find((p) => p.images.length) || products[0];

// ---------- Home ----------
const SAMPLE_REVIEWS = [
  { name: 'Aanya S.', text: 'The stitches are so neat and the colours are even prettier in person. It lives on my tote bag now.' },
  { name: 'Rhea M.', text: 'Bought one as a small birthday gift and it was the favourite present of the day. So thoughtfully made.' },
  { name: 'Kavya P.', text: 'Tiny, sweet and clearly made with a lot of patience. I smile every time I pick up my keys.' },
];

const WHY = [
  ['hand', 'Handmade with Love', 'Every piece is crafted by hand.'],
  ['sparkle', 'One of a Kind', 'Celebrate the charm of handmade creations.'],
  ['gift', 'Made for Gifting', 'Thoughtful little presents for every occasion.'],
  ['yarn', 'Cute Meets Creative', 'Unique designs that make everyday accessories special.'],
];

/**
 * The shop's Instagram, taken from the link in catalog.json (so the "@name" can never disagree with it).
 * `dm` opens a direct message to the shop (ig.me) when the handle is known, else the profile.
 */
function instagram() {
  const url = state.catalog.store.social.instagram || '';
  const m = /^https:\/\/(?:www\.)?instagram\.com\/([A-Za-z0-9._]{1,30})\/?(?:[?#].*)?$/.exec(url);
  return { url, label: m ? `@${m[1]}` : 'On Instagram', handle: m ? m[1] : '', dm: m ? `https://ig.me/m/${m[1]}` : url };
}

/** Home page products: new arrivals first, then the rest in catalogue order. */
function featuredProducts(count) {
  const list = state.catalog.products.filter((p) => p.inStock);
  const rank = (p) => (p.badge === 'New Arrival' ? 0 : p.badge === 'Bestseller' ? 1 : 2);
  return list.map((p, i) => [p, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([p]) => p).slice(0, count);
}

/** Pill links to the category pages (Keychains, Floral Collection, Cute Characters). */
const categoryChips = (activeTag = '') => html`
  <nav class="chip-group category-chips" aria-label="Shop by type">
    ${CATEGORIES.map((c) => html`<a class="chip" href="${c.path}" ${c.tag === activeTag ? raw('aria-current="page"') : ''}>${TAGS[c.tag]}</a>`)}
    <a class="chip" href="/shop">Shop all</a>
  </nav>`;

export function homeView() {
  const { products, collections, store, gallery } = state.catalog;
  // On phones and tablets the photo collage is hidden (so products show sooner); don't download its photos there.
  const narrow = window.matchMedia('(max-width: 899px)').matches; // must match the .collage rule in styles.css
  const featured = featuredProducts(8);
  const heroPicks = byIds(state.catalog.heroIds || []);
  while (heroPicks.length < 4) heroPicks.push(products[heroPicks.length % products.length]);
  const storyPicks = byIds(['daisy-dreams', 'rosy-whispers', 'flutter-friends']);
  while (storyPicks.length < 3) storyPicks.push(products[storyPicks.length % products.length]);
  const instaTiles = gallery.length
    ? gallery.slice(0, 6).map((src) => html`<img src="${src}" alt="A moment from the Bunayi Baby studio" loading="lazy" decoding="async">`)
    : byIds(['citrus-cuties', 'berry-besties', 'little-blooms', 'shell-yeah', 'sunny-side', 'flutter-friends']).map((p) => media(p, { thumb: true }));
  const { url: insta, label: instaLabel } = instagram();

  const body = html`
    <section class="hero">
      <div class="wrap hero-grid">
        <div class="hero-copy">
          <p class="script">handmade crochet, made slowly ♡</p>
          <h1>Little Things.<br><em>Made with Big Love.</em></h1>
          <p class="lede">From tiny strawberries to blooming flowers, discover handmade crochet treasures that make ordinary days a little more special.</p>
          <div class="cta-row">
            <a class="btn btn-primary" href="/shop">Shop the Collection</a>
            <a class="btn btn-ghost" href="/our-story">Discover Our Story</a>
          </div>
          ${art.loops('hero-loops')}
        </div>
        <div class="collage">
          ${heroPicks.map((p, i) => html`<a class="frame frame-${i + 1}" href="/product/${p.id}">${media(p, { eager: !narrow, sizes: SIZES.hero, priority: !narrow && i === 0 })}</a>`)}
          ${art.yarn('float d-yarn')}${art.daisy('float d-daisy')}${art.bloom('float d-bloom')}${art.heart('float d-heart')}
        </div>
      </div>
    </section>

    <section class="wrap home-products" aria-labelledby="home-products-title">
      <div class="home-products-top">
        <header class="section-head">
          <p class="script">fresh off the hook</p>
          <h2 id="home-products-title">New Arrivals &amp; Favourites</h2>
        </header>
        ${categoryChips()}
      </div>
      ${productGrid(featured, { eager: narrow ? 2 : 0 })}
      <p class="center"><a class="btn btn-primary" href="/shop">See all ${products.length} pieces</a></p>
    </section>

    <section class="section wrap">
      ${sectionHead('find your favourite', 'Shop by Collection')}
      <div class="collections">
        ${collections.map((c, i) => {
          const inside = products.filter((p) => p.collection === c.id);
          return html`
            <a class="collection c-${i + 1} reveal" href="/shop?c=${c.id}">
              <div class="collection-media">${media(firstWithPhoto(inside), { alt: '', sizes: SIZES.wide })}</div>
              <div class="collection-text">
                <h3>${c.title}</h3>
                <p>${c.blurb}</p>
                <span class="link">Explore Collection ${icon('arrow')}</span>
              </div>
            </a>`;
        })}
      </div>
    </section>

    <section class="section wrap">
      ${sectionHead('the little differences', 'Why Bunayi Baby?')}
      <div class="why">
        ${WHY.map(([ic, title, text]) => html`<div class="why-item reveal"><span class="why-icon">${icon(ic)}</span><h3>${title}</h3><p>${text}</p></div>`)}
      </div>
    </section>

    <section class="wrap custom-band-wrap">
      <a class="custom-band reveal" href="/custom-orders">
        <span class="why-icon" aria-hidden="true">${icon('yarn')}</span>
        <span class="custom-band-text">
          <span class="script">made just for you</span>
          <strong>Have something special in mind?</strong>
          <span class="muted">Your colours, your idea, stitched by hand. See past custom pieces and how to ask.</span>
        </span>
        <span class="link">Custom Orders ${icon('arrow')}</span>
      </a>
    </section>

    <section class="section wrap">
      ${sectionHead('kind words', 'Love Notes From Our Customers')}
      <div class="reviews">
        ${SAMPLE_REVIEWS.map((r) => html`
          <figure class="review reveal">
            <span class="sample-tag">Sample review</span>
            <div class="stars" role="img" aria-label="Sample rating: 5 out of 5 stars">${[1, 2, 3, 4, 5].map(() => icon('star'))}</div>
            <blockquote>${r.text}</blockquote>
            <figcaption>${r.name}</figcaption>
          </figure>`)}
      </div>
      <p class="center muted small">These are placeholder notes to show the layout. Real customer reviews will appear here after launch.</p>
    </section>

    <section class="section wrap insta">
      ${sectionHead(instaLabel, 'Little Things Happening on Instagram')}
      <div class="insta-grid reveal">
        ${instaTiles.map((tile) => html`<div class="insta-tile">${tile}</div>`)}
      </div>
      <p class="center">
        ${insta
          ? html`<a class="btn btn-primary" href="${insta}" target="_blank" rel="noopener noreferrer">${icon('instagram')} Follow Our Little World</a>`
          : html`<span class="btn btn-primary is-disabled" aria-disabled="true">${icon('instagram')} Follow Our Little World</span><br><span class="muted small">Instagram link coming soon</span>`}
      </p>
    </section>

    <section class="section story-band">
      <div class="wrap story">
        <div class="scrapbook reveal">
          ${storyPicks.map((p, i) => html`<figure class="snap snap-${i + 1}"><span class="tape" aria-hidden="true"></span>${media(p, { sizes: SIZES.half })}<figcaption class="script">${p.name.toLowerCase()}</figcaption></figure>`)}
          ${art.leaf('float d-leaf')}
        </div>
        <div class="story-copy reveal">
          <p class="script">our story</p>
          <h2>Not Just Yarn. A Little Piece of Happiness.</h2>
          <p>At Bunayi Baby, we believe the smallest things can bring the biggest smiles. Every creation begins with a simple strand of yarn and turns into something special through time, creativity and countless little stitches.</p>
          <p>From colourful fruit charms to blooming crochet flowers, each piece is thoughtfully handmade to bring a little joy into your everyday life.</p>
          <a class="btn btn-primary" href="/our-story">More About Bunayi Baby</a>
        </div>
      </div>
    </section>`;
  return { title: '', body };
}

// ---------- Category pages (Keychains, Floral Collection, Cute Characters) ----------
export function categoryView(tag) {
  return ({ query }) => {
    const cat = CATEGORIES.find((c) => c.tag === tag);
    const title = TAGS[tag];
    const sort = SORTS[query.get('sort')] && query.get('sort') !== 'featured' ? query.get('sort') : '';
    const list = state.catalog.products.filter((p) => p.tags.includes(tag));
    if (sort) list.sort(SORTS[sort][1]);
    const others = state.catalog.products.filter((p) => !p.tags.includes(tag)).slice(0, 4);

    const body = html`
      <section class="page-head">
        <div class="wrap">
          <p class="script">${cat.kicker}</p>
          <h1>${title}</h1>
          <p class="lede">${cat.blurb}</p>
        </div>
      </section>
      <section class="wrap shop">
        ${categoryChips(tag)}
        <div class="shop-bar">
          <p class="muted" role="status">${list.length} ${list.length === 1 ? 'piece' : 'pieces'}</p>
          <label class="sort">Sort
            <select id="category-sort">${Object.entries(SORTS).map(([id, [label]]) => html`<option value="${id}" ${(sort || 'featured') === id ? raw('selected') : ''}>${label}</option>`)}</select>
          </label>
        </div>
        ${list.length
          ? productGrid(list, { eager: 2 })
          : html`<div class="empty">${art.yarn('empty-art')}<p class="script">new pieces are on the hook</p><p class="muted">Nothing here just yet - have a look at everything else.</p><a class="btn btn-primary" href="/shop">See Everything</a></div>`}
      </section>
      ${list.length && others.length ? html`
        <section class="section wrap">
          ${sectionHead('you might also love', 'More Little Things')}
          ${productGrid(others)}
          <p class="center"><a class="btn btn-ghost" href="/shop">Shop All</a></p>
        </section>` : ''}`;

    const after = (root) => {
      $('#category-sort', root)?.addEventListener('change', (e) => {
        const v = e.target.value === 'featured' ? '' : e.target.value;
        go(v ? `${cat.path}?sort=${encodeURIComponent(v)}` : cat.path, { soft: true });
      });
    };
    return { title, body, after };
  };
}

// ---------- Shop ----------
const SORTS = {
  featured: ['Featured', null],
  'price-asc': ['Price: low to high', (a, b) => a.price - b.price],
  'price-desc': ['Price: high to low', (a, b) => b.price - a.price],
  name: ['Name: A to Z', (a, b) => a.name.localeCompare(b.name)],
};

function shopUrl(current, changes) {
  const next = { ...current, ...changes };
  const params = new URLSearchParams();
  for (const key of ['c', 'tag', 'q', 'sort']) if (next[key]) params.set(key, next[key]);
  const qs = params.toString();
  return qs ? `/shop?${qs}` : '/shop';
}

export function shopView({ query }) {
  const cur = {
    c: state.collections.has(query.get('c')) ? query.get('c') : '',
    tag: TAGS[query.get('tag')] ? query.get('tag') : '',
    q: (query.get('q') || '').slice(0, 60).trim(),
    sort: SORTS[query.get('sort')] && query.get('sort') !== 'featured' ? query.get('sort') : '',
  };
  let list = cur.q ? searchProducts(cur.q) : [...state.catalog.products];
  if (cur.c) list = list.filter((p) => p.collection === cur.c);
  if (cur.tag) list = list.filter((p) => p.tags.includes(cur.tag));
  if (cur.sort) list.sort(SORTS[cur.sort][1]);

  const collection = state.collections.get(cur.c);
  const title = cur.q ? `Results for “${cur.q}”` : collection ? collection.title : cur.tag ? TAGS[cur.tag] : 'Shop All';
  const sub = collection ? collection.blurb : 'Every piece is handmade, one loop at a time.';
  const chip = (label, href, active) => html`<a class="chip" href="${href}" data-soft ${active ? raw('aria-current="true"') : ''}>${label}</a>`;
  const filtered = cur.c || cur.tag || cur.q;

  const body = html`
    <section class="page-head">
      <div class="wrap">
        <p class="script">the collection</p>
        <h1>${title}</h1>
        <p class="lede">${sub}</p>
      </div>
    </section>
    <section class="wrap shop">
      <div class="filters">
        <div class="chip-group" role="group" aria-label="Filter by collection">
          ${chip('All', shopUrl(cur, { c: '' }), !cur.c)}
          ${state.catalog.collections.map((c) => chip(c.title, shopUrl(cur, { c: c.id }), cur.c === c.id))}
        </div>
        <div class="chip-group" role="group" aria-label="Filter by type">
          ${chip('Any type', shopUrl(cur, { tag: '' }), !cur.tag)}
          ${Object.entries(TAGS).map(([id, label]) => chip(label, shopUrl(cur, { tag: id }), cur.tag === id))}
        </div>
      </div>
      <div class="shop-bar">
        <p class="muted" role="status">${list.length} ${list.length === 1 ? 'piece' : 'pieces'}${filtered ? html` · <a href="/shop" data-soft>Clear filters</a>` : ''}</p>
        <form class="shop-search" data-shop-search role="search">
          <label class="sr-only" for="shop-q">Search within the shop</label>
          <input id="shop-q" type="search" name="q" maxlength="60" value="${cur.q}" placeholder="Search…" autocomplete="off">
        </form>
        <label class="sort">Sort
          <select id="shop-sort">${Object.entries(SORTS).map(([id, [label]]) => html`<option value="${id}" ${(cur.sort || 'featured') === id ? raw('selected') : ''}>${label}</option>`)}</select>
        </label>
      </div>
      ${list.length
        ? productGrid(list)
        : html`<div class="empty">${art.yarn('empty-art')}<p class="script">nothing here just yet</p><p class="muted">Try a different filter or search.</p><a class="btn btn-primary" href="/shop" data-soft>See Everything</a></div>`}
    </section>`;

  const after = (root) => {
    $('#shop-sort', root).addEventListener('change', (e) => go(shopUrl(cur, { sort: e.target.value === 'featured' ? '' : e.target.value }), { soft: true }));
    const form = $('[data-shop-search]', root);
    let timer;
    const apply = () => { const q = form.q.value.slice(0, 60).trim(); if (q !== cur.q) go(shopUrl(cur, { q }), { soft: true }); };
    form.addEventListener('submit', (e) => { e.preventDefault(); clearTimeout(timer); apply(); });
    form.q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(apply, 350); });
  };
  return { title, body, after };
}

// ---------- Product ----------
export function productView({ params }) {
  const p = state.byId.get(params.id);
  if (!p) return notFoundView();
  const { store } = state.catalog;
  const collection = state.collections.get(p.collection);
  const others = state.catalog.products.filter((x) => x.id !== p.id);
  const related = [...others.filter((x) => x.collection === p.collection), ...others.filter((x) => x.collection !== p.collection && x.tags.some((t) => p.tags.includes(t))), ...others]
    .filter((x, i, arr) => arr.indexOf(x) === i).slice(0, 4);
  const shots = p.images.length ? p.images : [null];

  const body = html`
    <section class="wrap pdp">
      <nav class="crumbs" aria-label="Breadcrumb">
        <a href="/">Home</a><span aria-hidden="true">/</span><a href="/shop?c=${collection.id}">${collection.title}</a><span aria-hidden="true">/</span><span aria-current="page">${p.name}</span>
      </nav>
      <div class="pdp-grid">
        <div class="gallery">
          <div class="gallery-main" data-gallery-main>${media(p, { eager: true, sizes: SIZES.main, priority: true })}${p.badge ? html`<span class="badge">${p.badge}</span>` : ''}</div>
          ${shots.length > 1 ? html`
            <div class="thumbs" role="group" aria-label="Product photos">
              ${shots.map((src, i) => html`<button type="button" class="thumb" data-shot="${i}" aria-label="Show photo ${i + 1}" aria-pressed="${i === 0 ? 'true' : 'false'}"><img src="${p.imagesSmall?.[i] || src}" alt="" loading="lazy" decoding="async"></button>`)}
            </div>` : ''}
        </div>
        <div class="pdp-info">
          <p class="script">${collection.title.toLowerCase()}</p>
          <h1>${p.name}</h1>
          <p class="pdp-sub">${p.subtitle}</p>
          <p class="pdp-price">${money(p.price)}</p>
          ${p.inStock && Number.isInteger(p.stockLeft) && p.stockLeft <= 3 ? html`<p class="pdp-left">Only ${p.stockLeft} left</p>` : ''}
          <p class="pdp-desc">${p.description}</p>
          <form data-buy novalidate>
            ${p.variants.length ? html`
              <fieldset class="options">
                <legend>Colour: <span data-variant-label>${p.variants[0].label}</span></legend>
                <div class="swatches">
                  ${p.variants.map((v, i) => html`
                    <label class="swatch" title="${v.label}">
                      <input type="radio" name="variant" value="${v.id}" ${i === 0 ? raw('checked') : ''}>
                      <span class="swatch-dot" data-swatch="${v.swatch}"></span>
                      <span class="sr-only">${v.label}</span>
                    </label>`)}
                </div>
              </fieldset>` : ''}
            <div class="buy-row">
              <div class="stepper big" role="group" aria-label="Quantity">
                <button type="button" data-step="-1" aria-label="Decrease quantity">${icon('minus')}</button>
                <span data-qty aria-live="polite">1</span>
                <button type="button" data-step="1" aria-label="Increase quantity">${icon('plus')}</button>
              </div>
              ${wishButton(p, 'wish-inline')}
            </div>
            ${p.inStock ? html`
              <div class="buy-actions">
                <button type="submit" class="btn btn-primary btn-block" value="add">${icon('bag')} Add to Cart</button>
                <button type="submit" class="btn btn-berry btn-block" value="buy">Buy Now</button>
              </div>` : html`<p class="notice">This little one is sold out right now. Save it to your wishlist and check back soon.</p>`}
          </form>
          <div class="accordion">
            <details open><summary>${icon('hand')} Handmade details</summary><ul>${p.details.map((d) => html`<li>${d}</li>`)}</ul></details>
            ${store.deliveryNote ? html`<details><summary>${icon('truck')} Delivery</summary><p>${store.deliveryNote} See <a href="/shipping">shipping information</a>.</p></details>` : ''}
            ${store.careNote ? html`<details><summary>${icon('sparkle')} Care</summary><p>${store.careNote}</p></details>` : ''}
          </div>
          <p class="small muted pdp-custom">Want it in other colours or a little different? <a href="/custom-orders">Ask for a custom piece</a>.</p>
        </div>
      </div>
    </section>
    <section class="section wrap">
      ${sectionHead('you might also love', 'More Little Things')}
      <div class="grid">${related.map(productCard)}</div>
    </section>`;

  const after = (root) => {
    const max = store.maxQtyPerItem;
    let qty = 1;
    const qtyEl = $('[data-qty]', root);
    for (const el of $$('[data-swatch]', root)) el.style.backgroundColor = el.dataset.swatch; // set via JS: inline style attributes are blocked by our CSP
    for (const btn of $$('[data-step]', root)) {
      btn.addEventListener('click', () => { qty = Math.min(max, Math.max(1, qty + Number(btn.dataset.step))); qtyEl.textContent = String(qty); });
    }
    const form = $('[data-buy]', root);
    form.addEventListener('change', (e) => {
      if (e.target.name !== 'variant') return;
      const v = p.variants.find((x) => x.id === e.target.value);
      if (v) $('[data-variant-label]', root).textContent = v.label;
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!p.inStock) return;
      const variantId = p.variants.length ? form.variant.value : '';
      const result = cart.add(p.id, variantId, qty);
      const buyNow = e.submitter?.value === 'buy';
      if (result === 'full') return toast('Your bag is full. Please check out before adding more.');
      if (result === 'capped') toast(`You already have the maximum of ${max} in your bag.`);
      if (buyNow) return go('/checkout');
      if (result === 'added') { toast(`${p.name} added to your bag`); openPanel('cart'); }
    });
    const main = $('[data-gallery-main] img', root);
    for (const btn of $$('[data-shot]', root)) {
      btn.addEventListener('click', () => {
        const src = p.images[Number(btn.dataset.shot)];
        if (!src || !main) return;
        const set = srcsetOf(p, Number(btn.dataset.shot));
        if (set) main.srcset = set; else main.removeAttribute('srcset');
        main.src = src;
        $$('[data-shot]', root).forEach((b) => b.setAttribute('aria-pressed', b === btn ? 'true' : 'false'));
      });
    }
  };
  return { title: `${p.name} · ${p.subtitle}`, body, after };
}

// ---------- Wishlist ----------
export function wishlistView() {
  const items = wishlist.products();
  const body = html`
    <section class="page-head"><div class="wrap"><p class="script">saved for later</p><h1>Your Wishlist</h1></div></section>
    <section class="wrap section-tight">
      ${items.length ? productGrid(items) : html`
        <div class="empty">${art.heart('empty-art small-art')}<p class="script">no favourites yet</p>
        <p class="muted">Tap the heart on anything you love and it will wait for you here.</p>
        <a class="btn btn-primary" href="/shop">Find Something Sweet</a></div>`}
      <p class="center muted small">${account.customer
        ? 'Your wishlist is saved to your account, so it follows you to any device you sign in on.'
        : account.loginAvailable
          ? html`Your wishlist is saved on this device. <a href="/account">Sign in</a> to keep it on all your devices.`
          : 'Your wishlist is saved on this device only.'}</p>
    </section>`;
  return { title: 'Wishlist', body };
}

// ---------- Order tracking (used on the account page, see account.js) ----------
const STATUS = {
  pending_payment: ['Awaiting payment', 'We have not received a payment for this order yet.'],
  requested: ['Order request received', 'No payment has been taken. We will contact you to confirm your order and arrange payment.'],
  paid: ['Payment received', 'Thank you! Your order is confirmed and we are getting it ready.'],
  confirmed: ['Confirmed', 'Your order is confirmed and being made ready.'],
  shipped: ['On its way', 'Your parcel has been dispatched.'],
  delivered: ['Delivered', 'Your order has been delivered. Enjoy!'],
  cancelled: ['Cancelled', 'This order was cancelled.'],
};
export const statusOf = (s) => STATUS[s] || ['In progress', ''];
export const dateOf = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' }); };

/** "Find my order" form (order number + email). Wire it up with wireTrackOrder(root). */
export const trackOrderForm = () => html`
  <form class="card-form" data-lookup novalidate>
    <div class="field"><label for="lk-ref">Order number</label><input id="lk-ref" name="ref" maxlength="11" placeholder="BB-XXXXXXXX" autocomplete="off" autocapitalize="characters" required></div>
    <div class="field"><label for="lk-email">Email address</label><input id="lk-email" name="email" type="email" maxlength="254" autocomplete="email" required></div>
    <button class="btn btn-primary" type="submit">Find My Order</button>
    <p class="form-msg" role="alert"></p>
  </form>
  <div data-lookup-result aria-live="polite"></div>`;

export function wireTrackOrder(root) {
  const form = $('[data-lookup]', root);
  if (!form) return;
  const msg = $('.form-msg', form);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const ref = form.ref.value.trim().toUpperCase();
    const email = normaliseEmail(form.email.value);
    mount($('[data-lookup-result]', root), html``);
    if (!/^BB-[A-Z0-9]{8}$/.test(ref) || !email) { msg.textContent = 'Please enter your order number (like BB-AB12CD34) and a valid email.'; return; }
    msg.textContent = '';
    const btn = $('button[type="submit"]', form);
    btn.disabled = true;
    try {
      const o = await api.post('/api/orders/lookup', { ref, email });
      const [label, text] = statusOf(o.status);
      if (!root.isConnected) return;
      mount($('[data-lookup-result]', root), html`
        <div class="order-card">
          <p class="script">order ${o.ref}</p>
          <h2>${label}</h2><p>${text}</p>
          <ul class="plain">${o.items.map((l) => html`<li>${l.qty} × ${l.name}${l.variantLabel ? html` (${l.variantLabel})` : ''}</li>`)}</ul>
          <p class="muted small">Placed on ${dateOf(o.createdAt)} · Total ${money(o.total)}</p>
        </div>`);
    } catch (err) { msg.textContent = err.message; } finally { btn.disabled = false; }
  });
}

// ---------- Order confirmation ----------
export function orderView({ params }) {
  const body = html`<section class="wrap narrow section-tight" data-order><div class="boot"><p class="script">finding your order…</p></div></section>`;
  const after = async (root) => {
    const host = $('[data-order]', root);
    let polls = 0;
    const load = async () => {
      let o;
      try { o = await api.get(`/api/orders/${encodeURIComponent(params.token)}`); } catch (err) {
        if (!host.isConnected) return;
        if (err.status === 0) {
          // No signal: keep the order number on screen and try again as soon as the phone is back online.
          const last = lastOrder.get();
          const ref = last && last.token === params.token ? last.ref : '';
          mount(host, html`<div class="empty"><p class="script">no signal</p><h1>You seem to be offline</h1>
            <p class="muted">${ref ? html`Your order number is <strong>${ref}</strong>. ` : ''}If you paid, your payment is safe: it is confirmed with the bank even without this page. This page updates by itself when you are back online.</p>
            <button type="button" class="btn btn-primary" data-order-retry>Try Again</button></div>`);
          $('[data-order-retry]', host).addEventListener('click', load);
          window.addEventListener('online', () => { if (host.isConnected) load(); }, { once: true });
          return;
        }
        mount(host, html`<div class="empty"><p class="script">hmm</p><h1>We could not find that order</h1><p class="muted">${err.status === 404 ? 'This order link is not valid.' : err.message}</p><a class="btn btn-primary" href="/account">Track an Order</a></div>`);
        return;
      }
      if (!host.isConnected) return;
      const [label, text] = statusOf(o.status);
      const pending = o.status === 'pending_payment';
      mount(host, html`
        <div class="order-card big">
          ${pending ? '' : art.bloom('order-art')}
          <p class="script">${pending ? 'almost there' : `thank you, ${o.firstName} ♡`}</p>
          <h1>${label}</h1>
          <p class="lede">${text}</p>
          ${pending ? html`<p class="notice">If you completed the payment a moment ago, this page will update by itself. If you closed the payment window, nothing was charged and your bag is still saved. <a href="/checkout">Return to checkout</a>.</p>` : ''}
          <dl class="facts">
            <div><dt>Order number</dt><dd><strong>${o.ref}</strong></dd></div>
            <div><dt>Placed on</dt><dd>${dateOf(o.createdAt)}</dd></div>
            <div><dt>Updates to</dt><dd>${o.email}</dd></div>
            <div><dt>Shipping to</dt><dd>${o.shipTo.city}, ${o.shipTo.state} ${o.shipTo.pincode}</dd></div>
          </dl>
          <ul class="summary-lines">
            ${o.items.map((l) => html`<li><span>${l.qty} × ${l.name}${l.variantLabel ? html` <span class="muted">(${l.variantLabel})</span>` : ''}</span><span>${money(l.lineTotal)}</span></li>`)}
          </ul>
          <div class="sum-row"><span>Subtotal</span><span>${money(o.subtotal)}</span></div>
          <div class="sum-row"><span>Shipping</span><span>${o.shipping ? money(o.shipping) : 'Free'}</span></div>
          <div class="sum-row total"><span>${o.status === 'paid' ? 'Total paid' : 'Total'}</span><strong>${money(o.total)}</strong></div>
          <p class="muted small">Please save your order number. You can check on this order any time from <a href="/account">Track an Order</a>.</p>
          <a class="btn btn-ghost" href="/shop">Keep Browsing</a>
        </div>`);
      // While waiting for the bank: check every 4 s for half a minute, then every 15 s for 5 more minutes.
      if (pending && polls < 28) { polls += 1; setTimeout(() => { if (host.isConnected) load(); }, polls <= 8 ? 4000 : 15000); }
      if (pending && polls >= 28) {
        mount($('.order-card', host).appendChild(document.createElement('div')), html`<button type="button" class="btn btn-primary" data-order-recheck>Check Again</button>`);
        $('[data-order-recheck]', host).addEventListener('click', () => { polls = 20; load(); });
      }
    };
    await load();
  };
  return { title: 'Your order', body, after };
}

// ---------- Story + information pages ----------
export function storyView() {
  const picks = byIds(['sunny-side', 'berry-besties', 'little-blooms']);
  const body = html`
    <section class="page-head"><div class="wrap"><p class="script">our story</p><h1>Not Just Yarn. A Little Piece of Happiness.</h1></div></section>
    <section class="wrap story section-tight">
      <div class="scrapbook reveal">
        ${picks.map((p, i) => html`<figure class="snap snap-${i + 1}"><span class="tape" aria-hidden="true"></span>${media(p, { sizes: SIZES.half })}<figcaption class="script">${p.name.toLowerCase()}</figcaption></figure>`)}
      </div>
      <div class="story-copy reveal">
        <p>At Bunayi Baby, we believe the smallest things can bring the biggest smiles. Every creation begins with a simple strand of yarn and turns into something special through time, creativity and countless little stitches.</p>
        <p>From colourful fruit charms to blooming crochet flowers, each piece is thoughtfully handmade to bring a little joy into your everyday life.</p>
        <p>Nothing here comes off a factory line. Each strawberry, sunflower and tiny turtle is shaped by hand, which means no two are ever exactly alike. That is our favourite part.</p>
        <p class="script big-script">A Little Love, Stitched Into Every Loop.</p>
        <a class="btn btn-primary" href="/shop">Shop the Collection</a>
      </div>
    </section>`;
  return { title: 'Our Story', body };
}

// ---------- Custom orders ----------
const CUSTOM_MESSAGE = 'Hey, I want to make a custom product';
const CUSTOM_STEPS = [
  ['instagram', 'Message us on Instagram', 'Send us a DM saying you would like a custom piece. Add a photo or a few words about your idea if you have one.'],
  ['yarn', 'We plan it together', 'We chat about colours, size and design, and tell you the price and how long it will take before anything is made.'],
  ['gift', 'Handmade, just for you', 'Once you are happy with the plan, we crochet it by hand and send it to your door.'],
];

export function customView() {
  const { custom = [], customReviews = [] } = state.catalog;
  const ig = instagram();
  const body = html`
    <section class="page-head">
      <div class="wrap">
        <p class="script">made just for you</p>
        <h1>Custom Orders</h1>
        <p class="lede">Dreaming of a keychain in your favourite colours, a flower for someone special, or a little character that is all yours? We love making one-of-a-kind pieces.</p>
        <button type="button" class="btn btn-primary" data-jump-order>How to Order a Custom Piece</button>
      </div>
    </section>

    <section class="section-tight wrap">
      ${sectionHead('a few we have made', 'Past Custom Pieces', custom.length ? 'Every one started as a message. Yours could be next.' : '')}
      ${custom.length
        ? html`<div class="custom-grid reveal">${custom.map((src) => html`<div class="insta-tile"><img src="${src}" alt="A custom crochet piece made by Bunayi Baby" loading="lazy" decoding="async"></div>`)}</div>`
        : html`<p class="center muted">Photos of past custom pieces are coming soon. Until then, have a look at the <a href="/shop">shop</a> for ideas.</p>`}
    </section>

    ${customReviews.length ? html`
      <section class="section wrap">
        ${sectionHead('kind words', 'From Our Custom Order Customers')}
        <div class="reviews custom-reviews">
          ${customReviews.map((r) => html`
            <figure class="review reveal">
              <blockquote>${r.text}</blockquote>
              <figcaption>${r.name}${r.piece ? html`<span class="muted small"> · ${r.piece}</span>` : ''}</figcaption>
            </figure>`)}
        </div>
      </section>` : ''}

    <section class="wrap section-tight custom-how" id="how-to-order" tabindex="-1">
      ${sectionHead('it is easy', 'How to Order')}
      <ol class="custom-steps">
        ${CUSTOM_STEPS.map(([ic, title, text], i) => html`
          <li class="why-item reveal"><span class="why-icon" aria-hidden="true">${icon(ic)}</span><h2><span class="sr-only">Step ${i + 1}: </span>${title}</h2><p>${text}</p></li>`)}
      </ol>

      <div class="custom-ask reveal">
        <p class="script">just send us this</p>
        <p class="custom-msg" data-custom-msg>“${CUSTOM_MESSAGE}”</p>
        ${ig.url
          ? html`
            <div class="custom-actions">
              <a class="btn btn-primary" href="${ig.dm}" target="_blank" rel="noopener noreferrer">${icon('instagram')} Message us on Instagram</a>
              <button type="button" class="btn btn-ghost" data-copy-msg>Copy the message</button>
            </div>
            <p class="muted small" role="status" aria-live="polite" data-copy-status>Opens Instagram${ig.handle ? html` (${ig.label})` : ''} in a new tab. Paste the message and tell us your idea.</p>`
          : html`<p class="notice">Our Instagram link is being set up. Meanwhile you can reach us from the <a href="/contact">contact page</a>.</p>`}
      </div>
    </section>

    <section class="wrap narrow prose section-tight">
      <h2>Good to know</h2>
      <ul>
        <li>Custom pieces are made to order, so they usually take a little longer than items from the shop. We will tell you the timing before we start.</li>
        <li>The price depends on the size and detail of the design. You will always know it before you decide.</li>
        <li>Being handmade, your piece will be close to what we plan together but never machine-identical. That is part of its charm.</li>
      </ul>
    </section>`;

  const after = (root) => {
    // Scrolls to the "How to Order" part (a plain #link would make the router redraw the page).
    $('[data-jump-order]', root).addEventListener('click', () => {
      const how = $('#how-to-order', root);
      const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      how.focus({ preventScroll: true }); // focus first: focusing afterwards would cancel the smooth scroll
      how.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
    });
    const btn = $('[data-copy-msg]', root);
    if (!btn) return;
    btn.addEventListener('click', async () => {
      const status = $('[data-copy-status]', root);
      try {
        await navigator.clipboard.writeText(CUSTOM_MESSAGE);
        status.textContent = 'Copied! Now open Instagram and paste it into a message to us.';
      } catch {
        // Clipboard blocked (older browser or no permission): select the text so it can be copied by hand.
        const range = document.createRange();
        range.selectNodeContents($('[data-custom-msg]', root));
        const sel = window.getSelection();
        sel.removeAllRanges(); sel.addRange(range);
        status.textContent = 'Press and hold (or Ctrl + C) to copy the selected message.';
      }
    });
  };
  return { title: 'Custom Orders', body, after };
}

const draft = html`<p class="notice">This page is a starting draft. The shop owner should review and finalise it before launch.</p>`;

const INFO = {
  contact: () => {
    const { social, contactEmail } = state.catalog.store;
    const ways = [
      contactEmail && html`<li>Email: <a href="mailto:${contactEmail}">${contactEmail}</a></li>`,
      social.whatsapp && html`<li>WhatsApp: <a href="https://wa.me/${social.whatsapp}" target="_blank" rel="noopener noreferrer">message us</a></li>`,
      social.instagram && html`<li>Instagram: <a href="${social.instagram}" target="_blank" rel="noopener noreferrer">send us a DM</a></li>`,
    ].filter(Boolean);
    return ['Contact Us', 'say hello', html`
      <p>Questions about an order, a <a href="/custom-orders">custom request</a>, or just want to say hi? We would love to hear from you.</p>
      ${ways.length ? html`<ul>${ways}</ul>` : html`<p class="notice">Our contact details are being set up and will appear here very soon.</p>`}
      <p>Already ordered? <a href="/account">Track your order here</a>.</p>`];
  },
  shipping: () => ['Shipping Information', 'on its way to you', html`${draft}
    <h2>Made first, then shipped</h2><p>${state.catalog.store.deliveryNote || 'Every piece is handmade.'}</p>
    <h2>Where we deliver</h2><p>We currently accept orders with delivery addresses in India.</p>
    <h2>Shipping charges</h2><p>Any shipping charge is always shown in your order summary at checkout before you place the order.</p>
    <h2>Tracking</h2><p>You can check the status of your order any time on the <a href="/account">Track an Order</a> page.</p>`],
  returns: () => ['Returns and Refunds', 'if something is not right', html`${draft}
    <p>Each Bunayi Baby piece is handmade, so small differences in size, shape and colour from the photographs are natural and not defects.</p>
    <p>If your order arrives damaged or is not what you ordered, please <a href="/contact">contact us</a> with your order number and a photo, and we will make it right.</p>
    <p class="muted">The exact return window and refund method will be confirmed here before launch.</p>`],
  faqs: () => ['FAQs', 'good to know', html`
    <details open><summary>Is everything really handmade?</summary><p>Yes. Every piece is crocheted by hand, one stitch at a time.</p></details>
    <details><summary>Will mine look exactly like the photo?</summary><p>Very close, but never identical. Slight variations are part of the charm of handmade.</p></details>
    <details><summary>How do I look after my crochet piece?</summary><p>${state.catalog.store.careNote || 'Handle gently and keep it dry.'}</p></details>
    <details><summary>Is my wishlist saved to an account?</summary><p>${account.loginAvailable
      ? html`It can be. If you <a href="/account">sign in with Google</a>, your bag and wishlist are saved to your account and follow you to any device you sign in on. Without signing in, they stay on the device and browser you are using.`
      : 'Not yet. Your bag and wishlist are saved on the device and browser you are using.'}</p></details>
    <details><summary>How do I check on my order?</summary><p>Use the <a href="/account">Track an Order</a> page with your order number and email${account.loginAvailable ? ', or sign in with Google there to see all your orders' : ''}.</p></details>`],
  privacy: () => ['Privacy Policy', 'your information', html`${draft}
    <h2>What we collect</h2><p>When you place an order we collect your name, email, phone number and delivery address, plus the items you ordered. If you join the newsletter we store your email address.</p>
    <h2>Why</h2><p>Only to prepare, deliver and support your order, and to send the newsletter if you asked for it.</p>
    <h2>Payments</h2><p>When online payment is enabled it is handled by Razorpay. Card, UPI and bank details are entered on Razorpay's secure form and are never seen or stored by this website.</p>
    <h2>Signing in with Google</h2><p>Signing in is optional - you can always order as a guest. If you choose "Sign in with Google", Google shares your name, your email address and an account ID number with us; we never see your Google password. We store these so we can show you your orders: the ones you place while signed in, and earlier orders placed with the same email address. If you choose to, we also store the delivery details you save (name, email, phone and address) to fill in checkout for you, plus your bag and wishlist so they are available on any device you sign in on.</p>
    <p>Google's sign-in script is loaded from accounts.google.com only on the page where the sign-in button is shown, and Google's own privacy policy applies to it. You can remove your saved delivery details from your account page at any time.</p>
    <h2>Visitor statistics</h2><p>To see which pages are popular, the shop keeps daily totals: how many visitors and page views each day, and which website or app sent visitors (for example "instagram.com"). Only these totals are saved. No cookie is used for this, no outside analytics service is involved, and nothing that could identify you (no address, no visitor number) is stored.</p>
    <h2>Who is browsing right now</h2><p>While a page of this shop is open and on screen, your browser tells us about every 30 seconds which page you are on, together with a random number that identifies this browser (not you). We keep this only in memory, for about a minute, so the shop owner can see how many people are browsing and which pages they are looking at. If you are signed in, the shop owner can also see your name and email next to the page you are on. Order links are never shared this way. Nothing about this is saved or used for advertising. We also keep a record of when customers sign in and out, together with the internet (IP) address used, to protect accounts. Only the newest entries are kept and only the shop owner can see them.</p>
    <h2>On your device</h2><p>Your bag, your wishlist and the random browser number above are kept in your browser's local storage. If you sign in, we set one essential cookie that keeps you signed in (for up to 30 days, or until you sign out). When you sign out, the copy of your bag and wishlist on that device is cleared; they stay saved in your account. We do not use advertising or tracking cookies.</p>
    <h2>Third parties</h2><p>Fonts and scripts are served from this website itself, except Google's sign-in script (only where the sign-in button is shown) and Razorpay's payment window (only when you pay online). We do not sell or share your personal information for marketing.</p>
    <h2>Your choices</h2><p>If you signed in with Google, you can delete your account yourself at any time on the <a href="/account">Your Account</a> page: this removes your account, saved details and synced bag and wishlist, and signs you out on every device. Orders are kept as the shop's sales records but are no longer linked to an account. To have order details corrected or removed, or to leave the newsletter, please <a href="/contact">contact us</a>.</p>`],
  terms: () => ['Terms and Conditions', 'the small print', html`${draft}
    <p>By placing an order with Bunayi Baby you agree to these terms.</p>
    <h2>Products</h2><p>All items are handmade; colours and sizes may vary slightly from photographs.</p>
    <h2>Prices</h2><p>Prices are in Indian Rupees (₹). The total shown at checkout is the amount you will be asked to pay.</p>
    <h2>Orders</h2><p>An order is confirmed once payment has been received. We may cancel and fully refund an order we are unable to fulfil.</p>
    <h2>Contact</h2><p>Questions about these terms? <a href="/contact">Get in touch</a>.</p>`],
};

export function infoView(key) {
  return () => {
    const [title, kicker, content] = INFO[key]();
    const body = html`
      <section class="page-head"><div class="wrap"><p class="script">${kicker}</p><h1>${title}</h1></div></section>
      <section class="wrap narrow prose section-tight">${content}</section>`;
    return { title, body };
  };
}

export function notFoundView() {
  const body = html`
    <section class="wrap narrow section-tight"><div class="empty">${art.yarn('empty-art')}
      <p class="script">we dropped a stitch</p><h1>Page not found</h1>
      <p class="muted">The page you are looking for has wandered off.</p>
      <a class="btn btn-primary" href="/shop">Back to the Shop</a></div></section>`;
  return { title: 'Page not found', body };
}
