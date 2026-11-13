// Admin: product photos. Originals live in the photos folder (ctx.photosDir) named
//   <product-id>.jpg, <product-id>-2.jpg, <product-id>-3.png ...   (the first one is the main photo)
// and the optimiser (server/lib/images.js) turns each into WebP files in public/images/products/
// (plus md/ and sm/ sizes). This module only ever builds file names itself from a validated product
// id and a number - names from the browser are never used as paths.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { optimisePhotos, slugify } from '../lib/images.js';

export const MAX_PHOTO_BYTES = 15 * 1024 * 1024;
export const MAX_PHOTOS_PER_PRODUCT = 8;
const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ORIGINAL_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.tif', '.tiff', '.gif']); // what the optimiser reads
const UPLOAD_EXT = { jpeg: '.jpg', png: '.png', webp: '.webp', avif: '.avif' };
const MIN_SIDE = 200;
const MAX_PIXELS = 80_000_000;

const listFiles = (dir) => {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name); } catch { return []; }
};
const mtime = (file) => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };

/** Recognises the file from its first bytes (never from its name or the browser's Content-Type). */
export function sniffImage(buf) {
  if (buf.length < 16) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (buf.toString('latin1', 4, 8) === 'ftyp' && /^avi[fs]$/.test(buf.toString('latin1', 8, 12))) return 'avif';
  return null;
}

export function createPhotoManager({ photosDir, publicDir, log, HttpError, productIds }) {
  const productsDir = path.join(publicDir, 'images', 'products');
  const generatedDirs = [productsDir, path.join(productsDir, 'md'), path.join(productsDir, 'sm')];

  // One photo job at a time: two uploads for the same product must not pick the same file name.
  let chain = Promise.resolve();
  const serial = (fn) => { const run = chain.then(fn); chain = run.catch(() => {}); return run; };

  function checkId(id) {
    if (typeof id !== 'string' || !ID_RE.test(id) || id.length > 60 || !productIds().has(id)) throw new HttpError(404, 'NOT_FOUND', 'Product not found.');
  }

  /**
   * The product's photo "slots", main photo first. A slot is one photo: its original file(s) in the
   * photos folder and/or its generated WebP files. slug = "<id>" or "<id>-<n>".
   */
  function slots(id) {
    const re = new RegExp(`^${id}(?:-(\\d{1,2}))?$`); // id is [a-z0-9-] only (checked), so this is safe
    const others = productIds();
    const bySlug = new Map();
    const slot = (slug, m) => {
      if (!bySlug.has(slug)) bySlug.set(slug, { slug, order: slug === id ? 1 : Number(m[1]), originals: [], generated: false });
      return bySlug.get(slug);
    };
    // Another product's own id (e.g. "foo-2") is not a photo of "foo".
    const mine = (slug) => { const m = re.exec(slug); return m && (slug === id || !others.has(slug)) ? m : null; };
    for (const name of listFiles(photosDir)) {
      if (!ORIGINAL_EXT.has(path.extname(name).toLowerCase())) continue;
      const slug = slugify(name);
      const m = mine(slug);
      if (m) slot(slug, m).originals.push(name);
    }
    for (const name of listFiles(productsDir)) {
      if (!name.endsWith('.webp') || name !== name.toLowerCase()) continue;
      const slug = name.slice(0, -5);
      const m = mine(slug);
      if (m) slot(slug, m).generated = true;
    }
    return [...bySlug.values()].sort((a, b) => a.order - b.order || a.slug.localeCompare(b.slug));
  }

  function describe(id) {
    return slots(id).map((s, i) => {
      const small = path.join(productsDir, 'sm', `${s.slug}.webp`);
      const large = path.join(productsDir, `${s.slug}.webp`);
      const v = (f) => `?v=${Math.floor(mtime(f)).toString(36)}`;
      return {
        slug: s.slug,
        main: i === 0,
        hasOriginal: s.originals.length > 0,
        ready: fs.existsSync(large),
        thumb: fs.existsSync(small) ? `/images/products/sm/${s.slug}.webp${v(small)}` : fs.existsSync(large) ? `/images/products/${s.slug}.webp${v(large)}` : null,
        full: fs.existsSync(large) ? `/images/products/${s.slug}.webp${v(large)}` : null,
      };
    });
  }

  const optimise = () => optimisePhotos({ root: path.dirname(photosDir), photosDir, publicDir, log });

  /**
   * Renames the product's photos so they are numbered 1..n in `ordered` order (main photo first).
   * Two phases (everything to a temporary name, then to its final name) so swapping two photos
   * never overwrites one with the other. Rolls back if anything fails.
   */
  function applyOrder(id, ordered) {
    const moves = [];
    const targets = new Set();
    ordered.forEach((s, i) => {
      const target = i === 0 ? id : `${id}-${i + 1}`;
      for (const name of s.originals) {
        const ext = path.extname(name).toLowerCase();
        moves.push({ dir: photosDir, from: name, to: `${target}${ext}`, original: true, slug: s.slug });
      }
      for (const dir of generatedDirs) {
        if (fs.existsSync(path.join(dir, `${s.slug}.webp`))) moves.push({ dir, from: `${s.slug}.webp`, to: `${target}.webp`, original: false, slug: s.slug });
      }
    });
    for (const m of moves) {
      const key = path.join(m.dir, m.to).toLowerCase();
      if (targets.has(key)) throw new HttpError(409, 'PHOTO_CLASH', `Two original photos in the photos folder would both become "${m.to}". Please remove the extra copy from the photos folder first.`);
      targets.add(key);
    }
    const todo = moves.filter((m) => m.from !== m.to);
    if (!todo.length) return;

    // Was each slot's WebP up to date before? (Then it stays marked up to date after renaming.)
    const fresh = new Map();
    for (const s of ordered) {
      const src = Math.max(0, ...s.originals.map((n) => mtime(path.join(photosDir, n))));
      fresh.set(s.slug, generatedDirs.every((d) => !fs.existsSync(path.join(d, `${s.slug}.webp`)) || mtime(path.join(d, `${s.slug}.webp`)) >= src));
    }

    const tag = crypto.randomBytes(4).toString('hex');
    const done = []; // [dir, fromName, toName] in the order they happened
    const mv = (dir, a, b) => { fs.renameSync(path.join(dir, a), path.join(dir, b)); done.push([dir, a, b]); };
    try {
      todo.forEach((m, i) => { m.tmp = `.reorder-${tag}-${i}.tmp`; mv(m.dir, m.from, m.tmp); });
      for (const m of todo) {
        if (fs.existsSync(path.join(m.dir, m.to))) throw new Error(`${m.to} already exists`);
        mv(m.dir, m.tmp, m.to);
      }
    } catch (err) {
      for (const [dir, a, b] of done.reverse()) { try { fs.renameSync(path.join(dir, b), path.join(dir, a)); } catch { /* best effort */ } }
      log.error(`[admin] photo reorder failed: ${err.message}`);
      throw new HttpError(500, 'PHOTO_ERROR', 'The photos could not be reordered. Nothing was changed.');
    }
    // New modification times, so browsers fetch the renamed photos instead of using a cached copy.
    const now = new Date();
    const older = new Date(now.getTime() - 60_000);
    for (const m of todo.filter((x) => x.original)) { try { fs.utimesSync(path.join(m.dir, m.to), now, now); } catch { /* ignore */ } }
    for (const m of todo.filter((x) => !x.original)) {
      const t = fresh.get(m.slug) ? now : older; // an out-of-date WebP stays out of date and is redone
      try { fs.utimesSync(path.join(m.dir, m.to), t, t); } catch { /* ignore */ }
    }
  }

  async function upload(id, buf) {
    checkId(id);
    const kind = sniffImage(buf);
    if (!kind) throw new HttpError(415, 'BAD_IMAGE', 'Please choose a JPG, PNG, WebP or AVIF photo.');
    let sharp;
    try { sharp = (await import('sharp')).default; } catch { throw new HttpError(503, 'NO_CONVERTER', 'The photo converter is not installed. Run "npm install" once, then restart the site.'); }
    let meta;
    try {
      meta = await sharp(buf, { failOn: 'error', limitInputPixels: MAX_PIXELS }).metadata();
      // Decode the whole picture once: a damaged or disguised file fails here.
      await sharp(buf, { failOn: 'error', limitInputPixels: MAX_PIXELS }).rotate().resize(64, 64, { fit: 'inside' }).raw().toBuffer();
    } catch {
      throw new HttpError(422, 'BAD_IMAGE', 'This file is not a photo we can read. Please choose a JPG, PNG, WebP or AVIF photo.');
    }
    const format = meta.format === 'heif' && meta.compression === 'av1' ? 'avif' : meta.format;
    if (format !== kind) throw new HttpError(422, 'BAD_IMAGE', 'This file is not a photo we can read. Please choose a JPG, PNG, WebP or AVIF photo.');
    if (!(meta.width >= MIN_SIDE && meta.height >= MIN_SIDE)) throw new HttpError(422, 'BAD_IMAGE', `This photo is too small (at least ${MIN_SIDE} x ${MIN_SIDE} pixels please).`);

    return serial(async () => {
      checkId(id);
      const current = slots(id);
      if (current.length >= MAX_PHOTOS_PER_PRODUCT) throw new HttpError(409, 'TOO_MANY_PHOTOS', `A product can have up to ${MAX_PHOTOS_PER_PRODUCT} photos. Delete one first.`);
      applyOrder(id, current); // tidy numbering (1..n) so the next number is free
      const slug = current.length === 0 ? id : `${id}-${current.length + 1}`;
      fs.mkdirSync(photosDir, { recursive: true });
      const finalName = `${slug}${UPLOAD_EXT[kind]}`;
      const tmp = path.join(photosDir, `.upload-${crypto.randomBytes(6).toString('hex')}.tmp`);
      fs.writeFileSync(tmp, buf, { flag: 'wx' });
      fs.renameSync(tmp, path.join(photosDir, finalName));
      await optimise();
      if (!generatedDirs.every((d) => fs.existsSync(path.join(d, `${slug}.webp`)))) {
        removeFiles(id, slug);
        throw new HttpError(422, 'BAD_IMAGE', 'This photo could not be converted for the website. Please try a different file.');
      }
      return { slug, file: finalName, format: kind, width: meta.width, height: meta.height };
    });
  }

  function removeFiles(id, slug) {
    const s = slots(id).find((x) => x.slug === slug);
    if (!s) return false;
    for (const name of s.originals) fs.rmSync(path.join(photosDir, name), { force: true });
    for (const dir of generatedDirs) fs.rmSync(path.join(dir, `${slug}.webp`), { force: true });
    return true;
  }

  function remove(id, slug) {
    return serial(async () => {
      checkId(id);
      if (typeof slug !== 'string' || !slots(id).some((s) => s.slug === slug)) throw new HttpError(404, 'NOT_FOUND', 'Photo not found. Reload the page.');
      removeFiles(id, slug);
      applyOrder(id, slots(id)); // close the gap: the next photo moves up
      return { ok: true };
    });
  }

  function reorder(id, order) {
    return serial(async () => {
      checkId(id);
      const current = slots(id);
      const bySlug = new Map(current.map((s) => [s.slug, s]));
      const ok = Array.isArray(order) && order.length === current.length && new Set(order).size === order.length && order.every((s) => bySlug.has(s));
      if (!ok) throw new HttpError(409, 'CONFLICT', 'The photos changed since the page loaded. Reload and try again.');
      applyOrder(id, order.map((s) => bySlug.get(s)));
      await optimise(); // redo any WebP that was out of date
      return { ok: true };
    });
  }

  return { list: (id) => { checkId(id); return describe(id); }, upload, remove, reorder, slots };
}
