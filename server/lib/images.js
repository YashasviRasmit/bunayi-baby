// Photo optimiser. Drop original photos into /photos (and /photos/gallery, /photos/custom) and this turns each
// one into small, fast WebP files for the website:
//   photos/berry-besties.jpg  ->  public/images/products/berry-besties.webp      (max 1200 px)
//                                 public/images/products/md/berry-besties.webp   (max 800 px)
//                                 public/images/products/sm/berry-besties.webp   (max 480 px, for phones and thumbnails)
// Originals are never changed or deleted, and never served to visitors.
import fs from 'node:fs';
import path from 'node:path';

const INPUT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.tif', '.tiff', '.gif']);
const UNSUPPORTED = new Set(['.heic', '.heif']);

/** "Berry Besties (2).JPG" -> "berry-besties-2" */
export const slugify = (name) => name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

const listFiles = (dir) => {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name); } catch { return []; }
};
const isFresh = (out, srcMtime) => { try { return fs.statSync(out).mtimeMs >= srcMtime; } catch { return false; } };

/**
 * `photosDir` is optional (default: <root>/photos). The admin page passes its own folder so that
 * tests can use a temporary one.
 */
export async function optimisePhotos({ root, publicDir, photosDir = path.join(root, 'photos'), log = console }) {
  const result = { converted: 0, upToDate: 0, failed: [], available: true };
  let sharp;
  try { sharp = (await import('sharp')).default; } catch {
    result.available = false;
    return result;
  }
  sharp.cache(false);

  const jobs = [
    { from: photosDir, to: path.join(publicDir, 'images', 'products'), sizes: [['', 1200, 80], ['md', 800, 76], ['sm', 480, 72]] },
    { from: path.join(photosDir, 'gallery'), to: path.join(publicDir, 'images', 'gallery'), sizes: [['', 800, 76]] },
    // Example photos of past custom orders, shown on the /custom-orders page.
    { from: path.join(photosDir, 'custom'), to: path.join(publicDir, 'images', 'custom'), sizes: [['', 800, 76]] },
  ];

  for (const job of jobs) {
    for (const name of listFiles(job.from)) {
      const ext = path.extname(name).toLowerCase();
      if (UNSUPPORTED.has(ext)) { result.failed.push(`${name} (HEIC is not supported - please export it as JPG)`); continue; }
      if (!INPUT.has(ext)) continue;
      const slug = slugify(name);
      if (!slug) continue;
      const src = path.join(job.from, name);
      let srcMtime;
      try { srcMtime = fs.statSync(src).mtimeMs; } catch { continue; }

      for (const [sub, max, quality] of job.sizes) {
        const outDir = sub ? path.join(job.to, sub) : job.to;
        const out = path.join(outDir, `${slug}.webp`);
        if (isFresh(out, srcMtime)) { result.upToDate += 1; continue; }
        try {
          fs.mkdirSync(outDir, { recursive: true });
          const tmp = `${out}.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`; // unique: two runs may overlap
          await sharp(src, { failOn: 'error' })
            .rotate() // respect the phone's orientation, then drop all metadata (including GPS location)
            .resize({ width: max, height: Math.round(max * 1.34), fit: 'inside', withoutEnlargement: true })
            .webp({ quality, effort: 5 })
            .toFile(tmp);
          fs.renameSync(tmp, out); // visitors never see a half-written file
          result.converted += 1;
        } catch (err) {
          result.failed.push(`${name} (${err.message})`);
          break;
        }
      }
    }
  }
  if (result.converted) log.info(`[photos] optimised ${result.converted} image file(s)`);
  for (const f of result.failed) log.warn(`[photos] could not convert ${f}`);
  return result;
}

/** Runs the optimiser at start-up and again whenever something changes in /photos. */
export function watchPhotos(opts) {
  const dir = path.join(opts.root, 'photos');
  fs.mkdirSync(path.join(dir, 'gallery'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'custom'), { recursive: true });
  let running = false;
  let again = false;
  let timer = null;
  const run = async () => {
    if (running) { again = true; return; }
    running = true;
    try {
      const r = await optimisePhotos(opts);
      if (!r.available) (opts.log || console).warn('[photos] image converter is not installed - run "npm install" once to enable WebP conversion');
      // A file that was still being copied fails once; try again shortly.
      if (r.failed.length && !again) { clearTimeout(timer); timer = setTimeout(run, 5000); timer.unref(); }
    } finally {
      running = false;
      if (again) { again = false; run(); }
    }
  };
  try {
    const watcher = fs.watch(dir, { recursive: true }, () => { clearTimeout(timer); timer = setTimeout(run, 1500); timer.unref(); });
    watcher.on('error', () => {});
    watcher.unref();
  } catch { /* watching unsupported: photos are still processed at every start */ }
  return run();
}
