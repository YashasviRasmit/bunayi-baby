// Owner tool for the admin page. Usage:
//   npm run admin-setup                    create the authenticator-app secret, show the QR code, save it in .env
//   npm run admin-setup -- --reset         replace an existing secret (signs out all admin sessions)
//   npm run admin-setup -- --check 123456  test a code from your app against the saved secret
//   npm run admin-setup -- --reset-google  forget which Google account was used (needed after changing
//                                          ADMIN_EMAIL to a different Google account) and sign out everywhere
//   npm run admin-setup -- --signout-all   sign out every admin session (e.g. a lost phone or laptop)
// It never prints any other value from .env.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { newSecret, otpauthUrl, matchStep } from '../routes/admin-totp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENV_FILE = path.join(ROOT, '.env');
const EXAMPLE_FILE = path.join(ROOT, '.env.example');
const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const LINE_RE = /^[ \t]*ADMIN_TOTP_SECRET[ \t]*=[ \t]*(.*?)[ \t]*$/m;

function readEnvText() {
  if (fs.existsSync(ENV_FILE)) return fs.readFileSync(ENV_FILE, 'utf8');
  if (fs.existsSync(EXAMPLE_FILE)) return fs.readFileSync(EXAMPLE_FILE, 'utf8');
  return '';
}
const currentSecret = (text) => (LINE_RE.exec(text)?.[1] || '').replace(/^["']|["']$/g, '').replace(/\s+/g, '').toUpperCase();

function writeEnvSecret(secret) {
  const created = !fs.existsSync(ENV_FILE);
  let text = readEnvText();
  const line = `ADMIN_TOTP_SECRET=${secret}`;
  text = LINE_RE.test(text) ? text.replace(LINE_RE, () => line) : `${text.replace(/\s*$/, '')}\n\n# Authenticator-app secret for the admin page (made by npm run admin-setup)\n${line}\n`;
  const tmp = `${ENV_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, ENV_FILE);
  return created;
}

/** Opens the shop database (only for the sign-out / reset commands). */
async function openShopDb() {
  let config;
  try { ({ config } = await import('../lib/config.js')); } catch (err) {
    console.error(`Could not read the settings in .env: ${err.message}`);
    process.exit(1);
  }
  if (!fs.existsSync(config.dbFile)) return null;
  return new DatabaseSync(config.dbFile);
}
const tableExists = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

function signOutAll(db) {
  if (!db || !tableExists(db, 'sessions')) return 0;
  return Number(db.prepare("DELETE FROM sessions WHERE kind = 'admin'").run().changes);
}
function audit(db, event, detail) {
  if (db && tableExists(db, 'admin_audit')) db.prepare('INSERT INTO admin_audit (at, event, actor, ip, detail) VALUES (?,?,?,?,?)').run(new Date().toISOString(), event, 'admin-setup', 'this computer', JSON.stringify(detail));
}

async function main() {
  if (has('--help') || has('-h')) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
    return;
  }

  if (has('--check')) {
    const code = String(args[args.indexOf('--check') + 1] || '').replace(/\s+/g, '');
    const secret = currentSecret(readEnvText());
    if (!secret) { console.log('No ADMIN_TOTP_SECRET in .env yet. Run: npm run admin-setup'); process.exitCode = 1; return; }
    if (!/^\d{6}$/.test(code)) { console.log('Type the 6-digit code after --check, e.g.  npm run admin-setup -- --check 123456'); process.exitCode = 1; return; }
    if (matchStep(secret, code) !== null) console.log('That code is correct - your authenticator app is set up properly.');
    else { console.log('That code does not match. Check the phone\'s clock is set automatically, scan the QR code again, or run with --reset.'); process.exitCode = 1; }
    return;
  }

  if (has('--signout-all') || has('--reset-google')) {
    const db = await openShopDb();
    let pins = 0;
    if (has('--reset-google') && db && tableExists(db, 'admin_state')) {
      pins = Number(db.prepare("DELETE FROM admin_state WHERE key LIKE 'google\\_sub:%' ESCAPE '\\'").run().changes);
    }
    const n = signOutAll(db);
    audit(db, has('--reset-google') ? 'reset_google' : 'sign_out_all', { sessions: n });
    db?.close();
    if (has('--reset-google')) console.log(pins ? 'The remembered Google account was forgotten. The next successful admin sign-in will be remembered instead.' : 'No Google account was remembered yet - nothing to reset.');
    console.log(`Signed out ${n} admin session${n === 1 ? '' : 's'}.`);
    return;
  }

  const existing = currentSecret(readEnvText());
  if (existing && fs.existsSync(ENV_FILE) && !has('--reset')) {
    console.log('An authenticator secret is already saved in .env, so nothing was changed.');
    console.log('  - To test your app:         npm run admin-setup -- --check 123456');
    console.log('  - To make a new one (e.g. new phone; the old app entry stops working):');
    console.log('                              npm run admin-setup -- --reset');
    return;
  }

  let QRCode;
  try { QRCode = (await import('qrcode')).default; } catch {
    console.error('The QR code tool is not installed. Run "npm install" once, then try again.');
    process.exit(1);
  }
  const secret = newSecret();
  const qr = await QRCode.toString(otpauthUrl(secret), { type: 'terminal', small: true, errorCorrectionLevel: 'M' });
  const created = writeEnvSecret(secret);

  let signedOut = 0;
  if (has('--reset')) {
    const db = await openShopDb();
    signedOut = signOutAll(db);
    audit(db, 'totp_reset', { sessions: signedOut });
    db?.close();
  }

  console.log('\nBunayi Baby admin - authenticator app setup\n');
  console.log('1. On your phone, open Google Authenticator (or Microsoft Authenticator, 1Password, Authy...).');
  console.log('2. Tap "+" / "Add a code" and scan this QR code:\n');
  console.log(qr);
  console.log('   Cannot scan? Choose "Enter a setup key" and type this key (time-based):');
  console.log(`   ${secret.match(/.{1,4}/g).join(' ')}\n`);
  console.log(`3. Saved as ADMIN_TOTP_SECRET in ${created ? 'a new .env file (copied from .env.example)' : '.env'}.`);
  console.log('4. Check it works:  npm run admin-setup -- --check <the 6 digits your app shows>');
  console.log('5. Restart the site so it picks up the new secret.\n');
  if (has('--reset')) console.log(`The old secret no longer works. Signed out ${signedOut} admin session${signedOut === 1 ? '' : 's'}.\n`);
  console.log('Keep this key private: anyone with it AND your Google account could get into the admin page.');
  console.log('Close or clear this terminal window when you are done.');
}

await main();
