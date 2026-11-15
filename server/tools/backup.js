// Owner tool: a safe copy of the shop's database and product list. Usage:
//   npm run backup                          copy into the "backups" folder inside the data folder
//   npm run backup -- --to "E:\Bunayi backups"   copy somewhere else (e.g. a USB drive)
//   npm run backup -- --keep 30             keep the newest 30 backups there (default 14; 0 = keep all)
//
// Safe while the site is running: SQLite's VACUUM INTO writes a consistent snapshot (a plain file copy
// taken while the site is writing can be damaged). The source is opened read-only, so a backup can
// never change the live database. Every new copy is checked with PRAGMA integrity_check.
//
// To restore: stop the site (Ctrl + C), copy the backup file over data/bunayi.db (keep the old file
// somewhere first), copy the matching catalog-....json over data/catalog.json if needed, start again.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const DB_NAME = /^bunayi-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.db$/;
const CATALOG_NAME = /^catalog-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.json$/;

/**
 * Backups hold customer names, phones and addresses: on Linux/macOS make each file readable only by the
 * account that runs the shop (0600). Windows ignores this (it uses folder permissions instead).
 */
const makePrivate = (file) => { try { fs.chmodSync(file, 0o600); } catch { /* not supported here */ } };

/** "2026-11-15_09-30-05" (UTC), sortable and safe in file names on every system. */
const stampOf = (date) => date.toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-');

/** Deletes the oldest files matching `pattern` in `dir` so that `keep` remain. Returns what was removed. */
function prune(dir, pattern, keep) {
  if (!keep) return [];
  const files = fs.readdirSync(dir).filter((f) => pattern.test(f)).sort();
  const old = files.slice(0, Math.max(0, files.length - keep));
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  return old;
}

/**
 * Makes one backup. Returns { file, catalogFile, orders, customers, subscribers, removed }.
 * Throws an Error with a plain-language message when something is wrong.
 */
export function backupShop({ dbFile, catalogFile, toDir, keep = 14, now = new Date() }) {
  if (!Number.isInteger(keep) || keep < 0) throw new Error('--keep must be a whole number (0 = keep every backup).');
  if (!fs.existsSync(dbFile)) throw new Error(`There is no database at ${dbFile} yet (it is created the first time the site starts).`);
  fs.mkdirSync(toDir, { recursive: true, mode: 0o700 }); // a new folder is private too (Linux/macOS)
  const stamp = stampOf(now);
  const target = path.join(toDir, `bunayi-${stamp}.db`);
  if (fs.existsSync(target)) throw new Error(`A backup named ${path.basename(target)} already exists. Wait a second and try again.`);

  const source = new DatabaseSync(dbFile, { readOnly: true });
  try {
    source.exec('PRAGMA busy_timeout = 10000'); // wait for a moment if the site is in the middle of a write
    source.prepare('VACUUM INTO ?').run(target);
  } finally {
    source.close();
  }
  makePrivate(target);

  // Check the copy really is a healthy database before calling it a backup.
  const copy = new DatabaseSync(target, { readOnly: true });
  let counts;
  try {
    const health = copy.prepare('PRAGMA integrity_check').get();
    if (health?.integrity_check !== 'ok') throw new Error(`The backup failed its health check (${health?.integrity_check}).`);
    const tables = new Set(copy.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    const count = (t) => (tables.has(t) ? copy.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n : 0);
    counts = { orders: count('orders'), customers: count('customers'), subscribers: count('subscribers') };
  } catch (err) {
    copy.close();
    fs.rmSync(target, { force: true });
    throw err;
  }
  copy.close();

  let catalogCopy = null;
  if (catalogFile && fs.existsSync(catalogFile)) {
    catalogCopy = path.join(toDir, `catalog-${stamp}.json`);
    fs.copyFileSync(catalogFile, catalogCopy);
    makePrivate(catalogCopy);
  }

  const removed = [...prune(toDir, DB_NAME, keep), ...prune(toDir, CATALOG_NAME, keep)];
  return { file: target, catalogFile: catalogCopy, ...counts, removed };
}

function parseArgs(argv) {
  const out = { to: null, keep: 14, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--to') out.to = argv[(i += 1)];
    else if (a === '--keep') out.keep = Number(argv[(i += 1)]);
    else throw new Error(`Unknown option "${a}". Try: npm run backup -- --help`);
  }
  if (out.to === undefined || out.to === '') throw new Error('--to needs a folder, e.g. npm run backup -- --to "E:\\Bunayi backups"');
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
    return;
  }
  const { config } = await import('../lib/config.js');
  const toDir = path.resolve(args.to || path.join(config.dataDir, 'backups'));
  const r = backupShop({ dbFile: config.dbFile, catalogFile: config.catalogFile, toDir, keep: args.keep });
  console.log('Backup done and checked.');
  console.log(`  Database:     ${r.file}`);
  if (r.catalogFile) console.log(`  Product list: ${r.catalogFile}`);
  console.log(`  It contains ${r.orders} order(s), ${r.customers} customer account(s) and ${r.subscribers} newsletter sign-up(s).`);
  if (r.removed.length) console.log(`  Removed ${r.removed.length} older backup file(s), keeping the newest ${args.keep}.`);
  console.log('Keep a copy somewhere else too (a USB drive or cloud storage you trust): a backup on the same disk');
  console.log('does not help if that disk fails. The backup holds customer details, so keep it private.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(`Backup NOT made: ${err.message}`); process.exitCode = 1; });
}
