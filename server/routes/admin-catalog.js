// Admin: editing data/catalog.json (store settings + products) safely.
//   - every change is checked by the same strict validator the shop uses (parseCatalog)
//   - optimistic concurrency: a save is refused if the file changed since the editor loaded it
//     (e.g. edited in another tab, or by hand), so nobody silently overwrites someone else's work
//   - atomic write (temp file + rename): the shop never reads a half-written file
//   - the previous version is kept in data/catalog-backups/ (newest 20)
// The shop reloads catalog.json automatically within a couple of seconds.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseCatalog } from '../lib/catalog.js';

// Mirrors the rules in server/lib/catalog.js (parseCatalog has the final say).
export const TAGS = ['keychains', 'floral', 'characters'];
export const BADGES = ['', 'New Arrival', 'Bestseller'];
const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const KEEP_BACKUPS = 20;

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' ? v.trim() : v);

export function createCatalogEditor({ catalogFile, HttpError }) {
  const backupDir = path.join(path.dirname(catalogFile), 'catalog-backups');
  const invalid = (message) => new HttpError(422, 'VALIDATION', message);

  function read() {
    const buf = fs.readFileSync(catalogFile);
    return { buf, raw: JSON.parse(buf.toString('utf8')), version: sha256(buf) };
  }

  function backup(buf) {
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:.]/g, '');
    fs.writeFileSync(path.join(backupDir, `catalog-${stamp}-${crypto.randomBytes(3).toString('hex')}.json`), buf);
    const old = fs.readdirSync(backupDir).filter((f) => /^catalog-[0-9TZ]+-[0-9a-f]{6}\.json$/.test(f)).sort();
    for (const f of old.slice(0, Math.max(0, old.length - KEEP_BACKUPS))) fs.rmSync(path.join(backupDir, f), { force: true });
  }

  function writeAtomic(content) {
    const tmp = path.join(path.dirname(catalogFile), `.catalog-${crypto.randomBytes(6).toString('hex')}.tmp`);
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.renameSync(tmp, catalogFile); } catch (err) { fs.rmSync(tmp, { force: true }); throw err; }
  }

  /**
   * Applies `change(draft)` to a copy of the current file and saves it - only if the file is still
   * the version the editor loaded (`expectedVersion`) and the result passes validation.
   * Everything here is synchronous, so two saves can never interleave.
   */
  function save(expectedVersion, change) {
    const current = read();
    if (typeof expectedVersion !== 'string' || expectedVersion !== current.version) {
      throw new HttpError(409, 'CONFLICT', 'The catalogue was changed somewhere else since you opened it. Reload to get the latest version, then make your change again.');
    }
    const draft = structuredClone(current.raw);
    const result = change(draft);
    try { parseCatalog(draft); } catch (err) { throw invalid(String(err.message).replace(/^catalog\.json:\s*/, '')); }
    const content = `${JSON.stringify(draft, null, 2)}\n`;
    backup(current.buf);
    writeAtomic(content);
    return { version: sha256(Buffer.from(content)), result };
  }

  // ---------- Turning form input into catalogue entries (only known fields are copied) ----------

  const strings = (v, what, max) => {
    if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== 'string')) throw invalid(`${what} must be a list of text (max ${max}).`);
    return v.map((x) => x.trim()).filter(Boolean);
  };

  function cleanVariants(v) {
    if (!Array.isArray(v) || v.length > 12) throw invalid('Colour options must be a list (max 12).');
    return v.map((x) => {
      if (!isObject(x)) throw invalid('Each colour option needs a name.');
      const label = text(x.label);
      if (typeof label !== 'string' || !label) throw invalid('Each colour option needs a name.');
      const id = typeof x.id === 'string' && ID_RE.test(x.id) ? x.id
        : label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      const out = { id, label };
      const swatch = text(x.swatch);
      if (swatch) out.swatch = swatch;
      return out;
    });
  }

  /** The editable product fields, merged over the existing entry (unknown extra keys are kept). */
  function productFrom(input, existing = {}) {
    if (!isObject(input)) throw invalid('The product was not valid.');
    return {
      ...existing,
      name: text(input.name),
      subtitle: text(input.subtitle ?? ''),
      price: input.price,
      collection: input.collection,
      tags: strings(input.tags ?? [], 'Tags', 3),
      badge: input.badge ?? '',
      description: text(input.description),
      details: strings(input.details ?? [], 'Details', 12),
      variants: cleanVariants(input.variants ?? []),
      inStock: input.inStock,
    };
  }

  function storeFrom(input, existing) {
    if (!isObject(input)) throw invalid('The store settings were not valid.');
    const social = isObject(input.social) ? input.social : {};
    const shipping = isObject(input.shipping) ? input.shipping : {};
    return {
      ...existing,
      pricesFinal: input.pricesFinal,
      maxQtyPerItem: input.maxQtyPerItem ?? existing.maxQtyPerItem,
      shipping: { ...existing.shipping, flatFee: shipping.flatFee, freeAbove: shipping.freeAbove },
      deliveryNote: text(input.deliveryNote ?? ''),
      careNote: text(input.careNote ?? ''),
      contactEmail: text(input.contactEmail ?? ''),
      social: {
        ...existing.social,
        instagram: text(social.instagram ?? ''),
        pinterest: text(social.pinterest ?? ''),
        whatsapp: text(social.whatsapp ?? '').replace(/[\s+-]/g, ''),
      },
    };
  }

  // ---------- Operations used by the routes ----------

  function load() {
    const { raw, version } = read();
    return { version, store: raw.store, collections: raw.collections, products: raw.products, customReviews: raw.customReviews ?? [], tags: TAGS, badges: BADGES };
  }

  /** Replaces the whole list of custom-order reviews (shown on /custom-orders). Only known fields are kept. */
  function updateCustomReviews(version, input) {
    if (!Array.isArray(input) || input.length > 50) throw invalid('Reviews must be a list (max 50).');
    const reviews = input.map((r) => {
      if (!isObject(r)) throw invalid('Each review needs a name and the review text.');
      const out = { name: text(r.name), text: text(r.text) };
      const piece = text(r.piece ?? '');
      if (piece) out.piece = piece;
      return out;
    });
    return save(version, (d) => { d.customReviews = reviews; });
  }

  const updateStore = (version, input) => save(version, (d) => { d.store = storeFrom(input, d.store); });

  function updateProduct(version, id, input) {
    return save(version, (d) => {
      const i = d.products.findIndex((p) => p.id === id);
      if (i < 0) throw new HttpError(404, 'NOT_FOUND', 'That product no longer exists. Reload the page.');
      d.products[i] = { ...productFrom(input, d.products[i]), id };
    });
  }

  function addProduct(version, input) {
    const id = isObject(input) && typeof input.id === 'string' ? input.id.trim() : '';
    if (!ID_RE.test(id) || id.length > 60) throw invalid('The product code must be lowercase letters, numbers and dashes, e.g. "sunny-side".');
    // "<id>-2" is how a product's second photo is named, so ids ending in -<number> would clash.
    if (/-\d+$/.test(id)) throw invalid('The product code must not end in a dash and a number (that pattern is used for extra photos).');
    return save(version, (d) => {
      if (d.products.some((p) => p.id === id)) throw invalid(`There is already a product with the code "${id}".`);
      d.products.push({ id, ...productFrom(input) });
    });
  }

  function deleteProduct(version, id) {
    return save(version, (d) => {
      const i = d.products.findIndex((p) => p.id === id);
      if (i < 0) throw new HttpError(404, 'NOT_FOUND', 'That product no longer exists. Reload the page.');
      if (d.products.length === 1) throw invalid('The shop needs at least one product.');
      return d.products.splice(i, 1)[0];
    });
  }

  function productIds() { try { return new Set(read().raw.products.map((p) => p.id)); } catch { return new Set(); } }

  return { load, updateStore, updateCustomReviews, updateProduct, addProduct, deleteProduct, productIds, backupDir };
}
