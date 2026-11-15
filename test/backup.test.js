// npm run backup (server/tools/backup.js). Every test uses a temporary data folder - the real
// data/bunayi.db is never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { ROOT } from './helpers.js';
import { openDb } from '../server/lib/db.js';
import { backupShop } from '../server/tools/backup.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bunayi-backup-'));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const cleanup = (d) => { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Windows may hold a file */ } };

/** A data folder with a real shop database (same schema as the site) and a catalogue file. */
function shopData() {
  const dir = tmp();
  const dbFile = path.join(dir, 'bunayi.db');
  const db = openDb(dbFile);
  db.addSubscriber('asha@example.com');
  db.addSubscriber('ravi@example.com');
  const catalogFile = path.join(dir, 'catalog.json');
  fs.copyFileSync(path.join(ROOT, 'data', 'catalog.json'), catalogFile);
  return { dir, dbFile, catalogFile, db };
}

test('backup: a checked copy of the database and product list, made while the site has it open', () => {
  const s = shopData(); // s.db stays open, like the running site
  try {
    const before = sha(s.dbFile);
    const toDir = path.join(s.dir, 'backups');
    const r = backupShop({ dbFile: s.dbFile, catalogFile: s.catalogFile, toDir, now: new Date('2026-11-15T09:30:05Z') });
    assert.equal(path.basename(r.file), 'bunayi-2026-11-15_09-30-05.db');
    assert.equal(path.basename(r.catalogFile), 'catalog-2026-11-15_09-30-05.json');
    assert.deepEqual([r.orders, r.customers, r.subscribers], [0, 0, 2]);
    assert.equal(sha(s.dbFile), before, 'the live database is not changed');
    assert.equal(sha(r.catalogFile), sha(s.catalogFile));
    const copy = new DatabaseSync(r.file, { readOnly: true });
    try {
      assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.deepEqual(copy.prepare('SELECT email FROM subscribers ORDER BY email').all().map((x) => x.email), ['asha@example.com', 'ravi@example.com']);
    } finally { copy.close(); }
    // The site can keep writing after a backup.
    s.db.addSubscriber('meera@example.com');
    assert.equal(s.db.listSubscribers().length, 3);
  } finally { s.db.close(); cleanup(s.dir); }
});

test('backup: keeps only the newest N and never touches other files', () => {
  const s = shopData();
  try {
    const toDir = path.join(s.dir, 'backups');
    fs.mkdirSync(toDir);
    fs.writeFileSync(path.join(toDir, 'notes.txt'), 'mine');
    fs.writeFileSync(path.join(toDir, 'other.db'), 'not a backup of ours');
    const days = ['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13'];
    let last;
    for (const d of days) last = backupShop({ dbFile: s.dbFile, catalogFile: s.catalogFile, toDir, keep: 2, now: new Date(`${d}T08:00:00Z`) });
    assert.equal(last.removed.length, 2, 'one old database copy + its product list removed on the last run');
    assert.deepEqual(fs.readdirSync(toDir).sort(), [
      'bunayi-2026-11-12_08-00-00.db', 'bunayi-2026-11-13_08-00-00.db',
      'catalog-2026-11-12_08-00-00.json', 'catalog-2026-11-13_08-00-00.json',
      'notes.txt', 'other.db',
    ]);
    // keep: 0 = never delete.
    backupShop({ dbFile: s.dbFile, catalogFile: s.catalogFile, toDir, keep: 0, now: new Date('2026-11-14T08:00:00Z') });
    assert.equal(fs.readdirSync(toDir).filter((f) => f.endsWith('.db') && f.startsWith('bunayi-')).length, 3);
  } finally { s.db.close(); cleanup(s.dir); }
});

test('backup: clear messages instead of half-made backups', () => {
  const s = shopData();
  try {
    const toDir = path.join(s.dir, 'backups');
    assert.throws(() => backupShop({ dbFile: path.join(s.dir, 'missing.db'), catalogFile: s.catalogFile, toDir }), /no database/);
    const now = new Date('2026-11-15T10:00:00Z');
    backupShop({ dbFile: s.dbFile, catalogFile: s.catalogFile, toDir, now });
    assert.throws(() => backupShop({ dbFile: s.dbFile, catalogFile: s.catalogFile, toDir, now }), /already exists/);
    for (const keep of [-1, 1.5, Number.NaN]) assert.throws(() => backupShop({ dbFile: s.dbFile, catalogFile: s.catalogFile, toDir, keep }), /--keep/, String(keep));
    // A file that is not a database is refused, and nothing is left behind.
    const fake = path.join(s.dir, 'fake.db');
    fs.writeFileSync(fake, 'this is not a database file at all, just some text');
    const other = path.join(s.dir, 'other-backups');
    assert.throws(() => backupShop({ dbFile: fake, catalogFile: null, toDir: other, now }));
    assert.deepEqual(fs.readdirSync(other), []);
  } finally { s.db.close(); cleanup(s.dir); }
});

test('backup files and a new backup folder are private to the shop account (Linux/macOS)', { skip: process.platform === 'win32' && 'Windows uses folder permissions instead of file modes' }, () => {
  const s = shopData();
  try {
    const toDir = path.join(s.dir, 'new-backups');
    const r = backupShop({ dbFile: s.dbFile, catalogFile: s.catalogFile, toDir, now: new Date('2026-11-15T11:00:00Z') });
    const mode = (f) => fs.statSync(f).mode & 0o777;
    assert.equal(mode(r.file), 0o600, 'database copy: owner read/write only');
    assert.equal(mode(r.catalogFile), 0o600, 'product list copy: owner read/write only');
    assert.equal(mode(toDir) & 0o077, 0, 'nobody else can open the new folder');
  } finally { s.db.close(); cleanup(s.dir); }
});

test('npm run backup: works end to end on a chosen data folder and explains bad options', () => {
  const s = shopData();
  s.db.close();
  try {
    const script = path.join(ROOT, 'server', 'tools', 'backup.js');
    const env = { ...process.env, DATA_DIR: s.dir }; // never the real data folder
    const toDir = path.join(s.dir, 'usb');
    const ok = spawnSync(process.execPath, [script, '--to', toDir, '--keep', '5'], { env, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /Backup done and checked/);
    assert.match(ok.stdout, /0 order\(s\), 0 customer account\(s\) and 2 newsletter sign-up\(s\)/);
    assert.equal(fs.readdirSync(toDir).filter((f) => f.endsWith('.db')).length, 1);

    const help = spawnSync(process.execPath, [script, '--help'], { env, encoding: 'utf8' });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /npm run backup/);

    for (const bad of [['--nope'], ['--to'], ['--keep', 'lots']]) {
      const r = spawnSync(process.execPath, [script, ...bad, ...(bad[0] === '--keep' ? ['--to', toDir] : [])], { env, encoding: 'utf8' });
      assert.equal(r.status, 1, bad.join(' '));
      assert.match(r.stderr, /Backup NOT made/, bad.join(' '));
    }
  } finally { cleanup(s.dir); }
});
