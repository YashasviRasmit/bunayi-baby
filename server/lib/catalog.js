import fs from 'node:fs';
import path from 'node:path';

const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TAGS = ['keychains', 'floral', 'characters'];
const BADGES = ['', 'New Arrival', 'Bestseller'];
const IMAGE_RE = /^([a-z0-9]+(?:-[a-z0-9]+)*?)(?:-(\d{1,2}))?\.(jpe?g|png|webp|avif)$/;
const GALLERY_RE = /^[\w\- ()]+\.(jpe?g|png|webp|avif)$/i;

// Products shown in the home page collage. The first one is the page's main image and is preloaded.
export const HERO_IDS = ['berry-besties', 'sunny-side', 'shell-yeah', 'little-blooms'];

const fail = (msg) => { throw new Error(`catalog.json: ${msg}`); };
const str = (v, what, max, { allowEmpty = false } = {}) => {
  if (typeof v !== 'string' || v.length > max || (!allowEmpty && !v.trim())) fail(`${what} must be text (max ${max} characters).`);
  return v.trim();
};
const money = (v, what, { allowZero = false } = {}) => {
  if (!Number.isInteger(v) || v < (allowZero ? 0 : 1) || v > 100000) fail(`${what} must be a whole number of rupees${allowZero ? '' : ' above 0'} (max 1,00,000).`);
  return v;
};
const httpsUrl = (v, what) => {
  if (v === '' || v === undefined) return '';
  let u;
  try { u = new URL(v); } catch { fail(`${what} is not a valid link.`); }
  if (u.protocol !== 'https:') fail(`${what} must start with https://`);
  return u.href;
};

/** Validates the raw JSON strictly and returns a clean, frozen catalogue. */
export function parseCatalog(raw) {
  if (!raw || typeof raw !== 'object') fail('file is empty or not an object.');
  const s = raw.store || fail('"store" section is missing.');
  if (typeof s.pricesFinal !== 'boolean') fail('store.pricesFinal must be true or false.');
  if (!Number.isInteger(s.maxQtyPerItem) || s.maxQtyPerItem < 1 || s.maxQtyPerItem > 99) fail('store.maxQtyPerItem must be 1-99.');
  const email = s.contactEmail || '';
  if (email && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) fail('store.contactEmail is not a valid email.');
  const whatsapp = s.social?.whatsapp || '';
  if (whatsapp && !/^[1-9]\d{9,14}$/.test(whatsapp)) fail('store.social.whatsapp must be digits only with country code, e.g. 919876543210.');

  const store = {
    name: str(s.name, 'store.name', 60),
    pricesFinal: s.pricesFinal,
    maxQtyPerItem: s.maxQtyPerItem,
    shipping: {
      flatFee: money(s.shipping?.flatFee, 'store.shipping.flatFee', { allowZero: true }),
      freeAbove: money(s.shipping?.freeAbove, 'store.shipping.freeAbove', { allowZero: true }),
    },
    deliveryNote: str(s.deliveryNote ?? '', 'store.deliveryNote', 400, { allowEmpty: true }),
    careNote: str(s.careNote ?? '', 'store.careNote', 400, { allowEmpty: true }),
    contactEmail: email,
    social: {
      instagram: httpsUrl(s.social?.instagram, 'store.social.instagram'),
      pinterest: httpsUrl(s.social?.pinterest, 'store.social.pinterest'),
      whatsapp,
    },
  };

  if (!Array.isArray(raw.collections) || raw.collections.length === 0) fail('"collections" must be a non-empty list.');
  const collectionIds = new Set();
  const collections = raw.collections.map((c, i) => {
    if (!ID_RE.test(c?.id || '')) fail(`collections[${i}].id must be lowercase-with-dashes.`);
    if (collectionIds.has(c.id)) fail(`collection id "${c.id}" is used twice.`);
    collectionIds.add(c.id);
    return { id: c.id, title: str(c.title, `collection ${c.id} title`, 60), blurb: str(c.blurb, `collection ${c.id} blurb`, 160) };
  });

  if (!Array.isArray(raw.products) || raw.products.length === 0) fail('"products" must be a non-empty list.');
  if (raw.products.length > 500) fail('too many products (max 500).');
  const productsById = new Map();
  const products = raw.products.map((p, i) => {
    const where = `product "${p?.id ?? i}"`;
    if (!ID_RE.test(p?.id || '') || p.id.length > 60) fail(`products[${i}].id must be lowercase-with-dashes.`);
    if (productsById.has(p.id)) fail(`product id "${p.id}" is used twice.`);
    if (!collectionIds.has(p.collection)) fail(`${where}: collection "${p.collection}" does not exist.`);
    if (!Array.isArray(p.tags) || p.tags.some((t) => !TAGS.includes(t))) fail(`${where}: tags may only contain ${TAGS.join(', ')}.`);
    if (!BADGES.includes(p.badge ?? '')) fail(`${where}: badge must be "", "New Arrival" or "Bestseller".`);
    if (typeof p.inStock !== 'boolean') fail(`${where}: inStock must be true or false.`);
    if (!Array.isArray(p.details) || p.details.length > 12) fail(`${where}: details must be a list (max 12).`);
    if (!Array.isArray(p.variants) || p.variants.length > 12) fail(`${where}: variants must be a list (max 12).`);
    const variantIds = new Set();
    const variants = p.variants.map((v) => {
      if (!ID_RE.test(v?.id || '')) fail(`${where}: variant id must be lowercase-with-dashes.`);
      if (variantIds.has(v.id)) fail(`${where}: variant id "${v.id}" is used twice.`);
      variantIds.add(v.id);
      if (v.swatch !== undefined && !/^#[0-9a-fA-F]{6}$/.test(v.swatch)) fail(`${where}: variant swatch must be a colour like #D96868.`);
      return { id: v.id, label: str(v.label, `${where} variant label`, 40), swatch: v.swatch || '' };
    });
    const product = {
      id: p.id,
      name: str(p.name, `${where} name`, 80),
      subtitle: str(p.subtitle ?? '', `${where} subtitle`, 80, { allowEmpty: true }),
      price: money(p.price, `${where} price`),
      collection: p.collection,
      tags: [...p.tags],
      badge: p.badge ?? '',
      description: str(p.description, `${where} description`, 1200),
      details: p.details.map((d) => str(d, `${where} detail`, 200)),
      variants,
      inStock: p.inStock,
    };
    productsById.set(product.id, product);
    return product;
  });

  // Optional: reviews of custom orders, shown on the /custom-orders page.
  //   "customReviews": [{ "name": "Aanya S.", "text": "...", "piece": "Name keychain" }]
  const rawReviews = raw.customReviews ?? [];
  if (!Array.isArray(rawReviews) || rawReviews.length > 50) fail('"customReviews" must be a list (max 50).');
  const customReviews = rawReviews.map((r, i) => {
    if (!r || typeof r !== 'object') fail(`customReviews[${i}] must have a "name" and a "text".`);
    return {
      name: str(r.name, `customReviews[${i}].name`, 40),
      text: str(r.text, `customReviews[${i}].text`, 600),
      piece: str(r.piece ?? '', `customReviews[${i}].piece`, 60, { allowEmpty: true }),
    };
  });

  return { store, collections, products, productsById, customReviews };
}

/**
 * Loads the catalogue, reloads it when the file changes, and discovers product photos
 * from public/images/products (named <product-id>.jpg, <product-id>-2.jpg, ...).
 */
export function createCatalog({ catalogFile, publicDir, log = console }) {
  let current = null;
  let mtime = 0;
  let checkedAt = 0;
  let imageCache = { at: 0, byProduct: new Map(), gallery: [], custom: [] };

  function load() {
    const stat = fs.statSync(catalogFile);
    const parsed = parseCatalog(JSON.parse(fs.readFileSync(catalogFile, 'utf8')));
    current = parsed;
    mtime = stat.mtimeMs;
  }
  load(); // throws at startup if the file is wrong - better than serving a broken shop

  function get() {
    const now = Date.now();
    if (now - checkedAt > 2000) {
      checkedAt = now;
      try {
        if (fs.statSync(catalogFile).mtimeMs !== mtime) { load(); log.info('[catalog] reloaded'); }
      } catch (err) {
        // Keep serving the last good catalogue if an edit introduced a mistake.
        log.error(`[catalog] change ignored: ${err.message}`);
        try { mtime = fs.statSync(catalogFile).mtimeMs; } catch { /* ignore */ }
      }
    }
    return current;
  }

  function list(dir) {
    try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name); } catch { return []; }
  }

  /** "?v=<last-modified>" - changes whenever the photo is replaced, so browsers can cache it for a year. */
  const version = (file) => { try { return `?v=${Math.floor(fs.statSync(file).mtimeMs).toString(36)}`; } catch { return ''; } };

  function images() {
    const now = Date.now();
    if (now - imageCache.at < 3000) return imageCache;
    const byProduct = new Map();
    const ids = get().productsById;
    const smallNames = new Set(list(path.join(publicDir, 'images', 'products', 'sm')));
    const mediumNames = new Set(list(path.join(publicDir, 'images', 'products', 'md')));
    for (const name of list(path.join(publicDir, 'images', 'products'))) {
      const m = IMAGE_RE.exec(name.toLowerCase());
      if (!m || name !== name.toLowerCase()) continue;
      // "<id>-2.jpg" could also be a product whose id ends in "-2": prefer an exact id match.
      const full = name.replace(/\.[^.]+$/, '');
      const id = ids.has(full) ? full : m[1];
      const order = ids.has(full) ? 1 : Number(m[2] || 1);
      if (!ids.has(id)) continue;
      if (!byProduct.has(id)) byProduct.set(id, []);
      // Phone-sized version made by the photo optimiser (falls back to the full image).
      const v = version(path.join(publicDir, 'images', 'products', name));
      const small = smallNames.has(name) ? `/images/products/sm/${name}${v}` : `/images/products/${name}${v}`;
      const medium = mediumNames.has(name) ? `/images/products/md/${name}${v}` : `/images/products/${name}${v}`;
      byProduct.get(id).push({ order, url: `/images/products/${name}${v}`, small, medium });
    }
    for (const arr of byProduct.values()) arr.sort((a, b) => a.order - b.order || a.url.localeCompare(b.url));
    // Loose photo folders, newest name last: the Instagram strip (gallery/) and custom-order examples (custom/).
    const folder = (name, max) => list(path.join(publicDir, 'images', name))
      .filter((n) => GALLERY_RE.test(n)).sort().slice(0, max)
      .map((n) => `/images/${name}/${encodeURIComponent(n)}${version(path.join(publicDir, 'images', name, n))}`);
    imageCache = { at: now, byProduct, gallery: folder('gallery', 12), custom: folder('custom', 24) };
    return imageCache;
  }

  /** What the browser is allowed to see. */
  function toPublic(checkout) {
    const c = get();
    const img = images();
    return {
      store: c.store,
      collections: c.collections,
      products: c.products.map((p) => {
        const shots = (img.byProduct.get(p.id) || []).slice(0, 8);
        return { ...p, images: shots.map((i) => i.url), imagesMedium: shots.map((i) => i.medium), imagesSmall: shots.map((i) => i.small) };
      }),
      gallery: img.gallery,
      custom: img.custom,
      customReviews: c.customReviews,
      heroIds: HERO_IDS.filter((id) => c.productsById.has(id)),
      checkout,
    };
  }

  return { get, toPublic };
}
