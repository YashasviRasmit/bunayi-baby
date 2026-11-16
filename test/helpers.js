// Shared test helpers (not a test file itself): fake Google sign-in, a throwaway server, TOTP codes.
// Used by test/auth.test.js, test/account.test.js and test/admin.test.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TEST_CLIENT_ID = '1234567890-testclientid.apps.googleusercontent.com';
export const ADMIN_EMAIL = 'owner.bunayi@example.com';
export const ADMIN_SUB = '2000000000002';
// 32 base32 characters = 160-bit secret, the standard authenticator-app size.
export const ADMIN_TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
export const quiet = { info() {}, warn() {}, error() {} };

/**
 * Redis for tests: only TEST_REDIS_URL is used (never REDIS_URL from .env, which may be a real
 * shop's Redis). Unset = test servers keep rate limits in memory. GitHub's test run sets it.
 */
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL || '';
/** A key prefix of its own for each test server, so tests sharing one Redis never meet. */
export const testRedisPrefix = () => `bbtest:${crypto.randomBytes(6).toString('hex')}:`;

/**
 * When a test server uses Redis, waits until it is connected (else the first requests would be
 * counted in memory and rate-limit tests would see split counts). Fails loudly instead of quietly
 * testing the memory fallback when TEST_REDIS_URL was given but Redis cannot be reached.
 */
export async function waitForRedis(app, cfg) {
  if (!cfg.redisUrl) return;
  if (!(await app.redisReady(10_000))) {
    await app.closeRedis();
    throw new Error(`Redis at ${cfg.redisUrl} did not answer within 10 s (TEST_REDIS_URL is set).`);
  }
}

/** A fake Google: signs ID tokens with a local RSA key and serves the matching key set. */
export function fakeGoogle() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-kid', alg: 'RS256', use: 'sig' };
  let keyFetches = 0;
  const fetchImpl = async (url, init) => {
    if (String(url) === 'https://www.googleapis.com/oauth2/v3/certs') {
      keyFetches += 1;
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' } });
    }
    throw new Error(`unexpected fetch ${url} ${init?.method || ''}`);
  };
  /** Signs an ID token. Defaults describe a normal customer; override any claim. */
  function sign(claims = {}, { kid = 'test-kid', key = privateKey } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const body = {
      iss: 'https://accounts.google.com', aud: TEST_CLIENT_ID, sub: '1000000000001',
      email: 'asha@example.com', email_verified: true, name: 'Asha Rao', iat: now, exp: now + 3600, ...claims,
    };
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const data = `${enc({ alg: 'RS256', kid, typ: 'JWT' })}.${enc(body)}`;
    return `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), key).toString('base64url')}`;
  }
  /** A token for the shop owner's admin Google account. */
  const signAdmin = (claims = {}) => sign({ sub: ADMIN_SUB, email: ADMIN_EMAIL, name: 'Shop Owner', ...claims });
  return { fetchImpl, sign, signAdmin, keyFetches: () => keyFetches };
}

/** RFC 6238 code (SHA-1, 30 s, 6 digits) for a base32 secret. `stepOffset` shifts by 30 s steps. */
export function totp(base32Secret, { stepOffset = 0, at = Date.now() } = {}) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of base32Secret.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30) + stepOffset));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/**
 * Starts a real server on a random port with its own temporary data + photos folders and the
 * fake Google wired in. Returns helpers for requests with cookies.
 * `mailer(message)` receives order emails instead of a real mail service (default: emails off);
 * `now()` replaces the clock used for stock holds and email retries.
 */
export async function startApp({ pricesFinal = true, allowOrderRequests = true, admin = true, google = true, mutate, config = {}, waitRedis = true, mailer = null, now } = {}) {
  const { createApp } = await import('../server/server.js');
  const g = fakeGoogle();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunayi-test-'));
  const photosDir = path.join(dataDir, 'photos');
  fs.mkdirSync(path.join(photosDir, 'gallery'), { recursive: true });
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'catalog.json'), 'utf8'));
  catalog.store.pricesFinal = pricesFinal;
  catalog.store.shipping = { flatFee: 60, freeAbove: 500 };
  mutate?.(catalog);
  const catalogFile = path.join(dataDir, 'catalog.json');
  fs.writeFileSync(catalogFile, JSON.stringify(catalog, null, 2));
  const cfg = {
    dataDir, catalogFile, dbFile: path.join(dataDir, 'test.db'), razorpay: null, allowOrderRequests,
    publicOrigin: '', isProd: false, trustProxy: false,
    // Never the real shop's settings: no real emails, payments switch on, default stock hold.
    mail: null, emailsEnabled: true, paymentsEnabled: true, stockHoldMinutes: 15,
    googleClientId: google ? TEST_CLIENT_ID : '',
    admin: admin ? { email: ADMIN_EMAIL, totpSecret: ADMIN_TOTP_SECRET } : { email: '', totpSecret: '' },
    redisUrl: TEST_REDIS_URL, redisPrefix: testRedisPrefix(),
    ...config,
  };
  const app = createApp({ log: quiet, fetch: g.fetchImpl, photosDir, config: cfg, mailer, now });
  if (waitRedis) await waitForRedis(app, cfg);
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  /** fetch() with an optional cookie string; JSON bodies are encoded automatically. */
  async function request(method, url, { body, cookie, headers = {} } = {}) {
    const h = { ...headers };
    if (cookie) h.Cookie = cookie;
    let payload = body;
    if (body !== undefined && typeof body !== 'string' && !Buffer.isBuffer(body)) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    return fetch(base + url, { method, headers: h, body: payload, redirect: 'manual' });
  }
  /** Turns a response's Set-Cookie headers into a Cookie header value (ignores cleared cookies). */
  function cookieFrom(res, previous = '') {
    const jar = new Map(previous.split('; ').filter(Boolean).map((c) => [c.slice(0, c.indexOf('=')), c.slice(c.indexOf('=') + 1)]));
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (!value || /Max-Age=0/i.test(line)) jar.delete(name); else jar.set(name, value);
    }
    return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  // Stops the server (which closes its database) and deletes this test's temporary folder.
  const stop = () => new Promise((r) => { app.server.closeAllConnections(); app.server.close(r); })
    .then(() => app.closeRedis()) // an open Redis connection would keep the test process running
    .then(() => { try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Windows may still hold a file; harmless */ } });
  return { app, base, google: g, catalogFile, dataDir, photosDir, request, cookieFrom, stop };
}
