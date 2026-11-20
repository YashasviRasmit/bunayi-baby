import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Load .env if present (values already set in the environment win).
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* no .env file - fine */ }

const env = process.env;
const bool = (v) => /^(1|true|yes|on)$/i.test(v || '');

/** An on/off setting. Empty = `fallback`; anything that is not clearly on or off stops the start-up. */
export function readSwitch(name, value, fallback) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!v) return fallback;
  if (/^(1|true|yes|on)$/.test(v)) return true;
  if (/^(0|false|no|off)$/.test(v)) return false;
  throw new Error(`${name} must be "on" or "off" (it is "${String(value).slice(0, 20)}").`);
}

function readOrigin(value) {
  if (!value) return '';
  let url;
  try { url = new URL(value); } catch { throw new Error(`PUBLIC_ORIGIN is not a valid URL: ${value}`); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('PUBLIC_ORIGIN must start with https:// (or http:// for local use).');
  return url.origin;
}

function readRazorpay() {
  const keyId = (env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (env.RAZORPAY_KEY_SECRET || '').trim();
  const webhookSecret = (env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  if (!keyId && !keySecret) return null;
  // Fail closed: a half-configured gateway must never start taking orders.
  if (!keyId || !keySecret) throw new Error('Set BOTH RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET, or neither.');
  if (!/^rzp_(test|live)_[A-Za-z0-9]{6,40}$/.test(keyId)) throw new Error('RAZORPAY_KEY_ID does not look like a Razorpay key (rzp_test_... or rzp_live_...).');
  return { keyId, keySecret, webhookSecret, live: keyId.startsWith('rzp_live_') };
}

/**
 * Email settings (all optional). Works with any SMTP service; for Gmail use smtp.gmail.com, port 465
 * and an "app password" (never the normal Gmail password).
 */
function readMail() {
  const host = (env.SMTP_HOST || '').trim();
  const user = (env.SMTP_USER || '').trim();
  const pass = (env.SMTP_PASS || '').replace(/\s+/g, ''); // Gmail shows app passwords with spaces
  if (!host && !user && !pass) return null;
  if (!host || !user || !pass) throw new Error('Set SMTP_HOST, SMTP_USER and SMTP_PASS together (or none of them).');
  if (!/^[a-z0-9.-]{3,253}$/i.test(host)) throw new Error('SMTP_HOST must be a server name, e.g. smtp.gmail.com');
  const port = Number(env.SMTP_PORT || 465);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SMTP_PORT must be a port number (465 or 587).');
  const from = (env.MAIL_FROM || '').trim() || (user.includes('@') ? `Bunayi Baby <${user}>` : '');
  const address = '[^\\s@<>]+@[^\\s@<>]+\\.[^\\s@<>]+';
  if (!new RegExp(`^(?:[^<>@\\r\\n]{1,60} <${address}>|${address})$`).test(from)) {
    throw new Error('MAIL_FROM must look like: Bunayi Baby <you@example.com>');
  }
  return { host, port, user, pass, from };
}

function readGoogleClientId() {
  const id = (env.GOOGLE_CLIENT_ID || '').trim();
  if (id && !/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(id)) throw new Error('GOOGLE_CLIENT_ID does not look like a Google OAuth client ID (....apps.googleusercontent.com).');
  return id;
}

function readAdmin() {
  const email = (env.ADMIN_EMAIL || '').trim().toLowerCase();
  const totpSecret = (env.ADMIN_TOTP_SECRET || '').trim().toUpperCase().replace(/\s+/g, '');
  if (email && !/^[^\s@<>]+@(gmail\.com|googlemail\.com)$/.test(email)) throw new Error('ADMIN_EMAIL must be a Gmail address (...@gmail.com).');
  if (totpSecret && !/^[A-Z2-7]{32,}$/.test(totpSecret)) throw new Error('ADMIN_TOTP_SECRET must be a base32 secret of at least 32 characters (create one with: npm run admin-setup).');
  return { email, totpSecret };
}

/**
 * REDIS_URL (optional): where the shared rate-limit counters live, e.g. redis://localhost:6379 or
 * rediss://user:password@host:6380 (rediss = encrypted). Empty = keep them in this server's memory.
 */
export function parseRedisUrl(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  let url;
  try { url = new URL(text); } catch { throw new Error('REDIS_URL is not a valid address. Example: redis://localhost:6379'); }
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') throw new Error('REDIS_URL must start with redis:// or rediss:// (encrypted).');
  if (!url.hostname) throw new Error('REDIS_URL needs a host name, e.g. redis://localhost:6379');
  return text;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Reasons this configuration must not be started (empty = fine). The site may only be reachable
 * from other computers when it runs in production mode with an https:// address: otherwise the
 * sign-in cookies would be sent without their HTTPS-only protection.
 */
export function launchProblems(cfg) {
  const problems = [];
  const open = !LOOPBACK.has(String(cfg.host).toLowerCase());
  if (open && !cfg.isProd) problems.push('HOST opens the site to other computers, but NODE_ENV is not "production". Set NODE_ENV=production (or HOST=127.0.0.1 to keep the site private to this computer).');
  if (open && !cfg.publicOrigin) problems.push('HOST opens the site to other computers, but PUBLIC_ORIGIN is not set. Set it to your live address, e.g. PUBLIC_ORIGIN=https://www.example.com');
  if (cfg.isProd && cfg.publicOrigin && !cfg.publicOrigin.startsWith('https://')) problems.push('PUBLIC_ORIGIN must start with https:// when NODE_ENV is "production".');
  return problems;
}

const port = Number(env.PORT || 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT must be a number between 0 and 65535.');

// How long an unpaid online order keeps its items out of stock before they go back on sale.
const stockHoldMinutes = Number(env.STOCK_HOLD_MINUTES || 15);
if (!Number.isInteger(stockHoldMinutes) || stockHoldMinutes < 5 || stockHoldMinutes > 1440) throw new Error('STOCK_HOLD_MINUTES must be a whole number from 5 to 1440.');

const dataDir = env.DATA_DIR ? path.resolve(env.DATA_DIR) : path.join(ROOT, 'data');

/** A whole number setting within [min, max]; empty = `fallback`. */
function wholeNumber(name, value, fallback, min, max) {
  if (value === undefined || String(value).trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  return n;
}

export const config = Object.freeze({
  port,
  host: env.HOST || '127.0.0.1',
  isProd: env.NODE_ENV === 'production',
  publicOrigin: readOrigin((env.PUBLIC_ORIGIN || '').trim()),
  trustProxy: bool(env.TRUST_PROXY),
  allowOrderRequests: bool(env.ALLOW_ORDER_REQUESTS),
  googleClientId: readGoogleClientId(),
  admin: readAdmin(),
  razorpay: readRazorpay(),
  // PAYMENTS_ENABLED=off: stop starting NEW online payments without removing the Razorpay keys.
  // Payments already in progress can still be confirmed.
  paymentsEnabled: readSwitch('PAYMENTS_ENABLED', env.PAYMENTS_ENABLED, true),
  stockHoldMinutes,
  mail: readMail(),
  // EMAILS_ENABLED=off: keep the SMTP settings but send nothing.
  emailsEnabled: readSwitch('EMAILS_ENABLED', env.EMAILS_ENABLED, true),
  redisUrl: parseRedisUrl(env.REDIS_URL),
  redisPrefix: 'bb:rl:', // every rate-limit key starts with this
  dataDir,
  catalogFile: path.join(dataDir, 'catalog.json'),
  dbFile: path.join(dataDir, 'bunayi.db'),
  publicDir: path.join(ROOT, 'public'),
  // Automatic backups while the site runs: every N hours (0 = off), keeping the newest BACKUP_KEEP.
  backupEveryHours: wholeNumber('BACKUP_EVERY_HOURS', env.BACKUP_EVERY_HOURS, 24, 0, 720),
  backupKeep: wholeNumber('BACKUP_KEEP', env.BACKUP_KEEP, 14, 1, 1000),
  backupDir: env.BACKUP_DIR ? path.resolve(env.BACKUP_DIR) : path.join(dataDir, 'backups'),
  // Log files: one per day in <data>/logs, newest LOG_KEEP_DAYS kept (0 = console only, no files).
  logKeepDays: wholeNumber('LOG_KEEP_DAYS', env.LOG_KEEP_DAYS, 30, 0, 3650),
  logDir: path.join(dataDir, 'logs'),
  // ALERT_EMAILS=off: no problem alerts to ADMIN_EMAIL (they need the order-email settings too).
  alertEmails: readSwitch('ALERT_EMAILS', env.ALERT_EMAILS, true),
});
