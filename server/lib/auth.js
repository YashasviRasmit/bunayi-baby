// Shared sign-in building blocks used by BOTH the customer accounts module and the admin module:
//   - verifyGoogleIdToken(): checks a "Sign in with Google" credential (ID token) on the server
//   - createSessions():      server-side sessions stored in SQLite (only a hash of the token is stored)
//   - cookie helpers:        HttpOnly, SameSite, Secure + __Host- prefix in production
import crypto from 'node:crypto';

const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const CLOCK_SKEW_S = 60;

export class AuthError extends Error {}

const b64urlJson = (part) => {
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { throw new AuthError('malformed token'); }
};

/**
 * Creates a verifier for Google ID tokens. Google's public keys are fetched over HTTPS and cached
 * (respecting Cache-Control max-age). `fetchImpl` can be replaced in tests.
 */
export function createGoogleVerifier({ clientId, fetchImpl = fetch, now = () => Date.now(), maxTokenAgeS = 600 }) {
  let keys = null; // Map kid -> KeyObject
  let keysExpireAt = 0;
  let inflight = null;
  let lastForcedAt = 0;

  async function loadKeys(force = false) {
    if (force) {
      // An unknown key id forces a re-download, but at most once a minute: tokens with made-up
      // key ids must not be able to make this server hammer Google.
      if (keys && now() - lastForcedAt < 60_000) return keys;
      lastForcedAt = now();
    }
    if (!force && keys && now() < keysExpireAt) return keys;
    if (inflight) return inflight;
    inflight = (async () => {
      const res = await fetchImpl(GOOGLE_JWKS_URL, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new AuthError(`could not fetch Google keys (HTTP ${res.status})`);
      const body = await res.json();
      if (!Array.isArray(body?.keys)) throw new AuthError('unexpected Google keys response');
      const next = new Map();
      for (const jwk of body.keys) {
        if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string') continue;
        try { next.set(jwk.kid, crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' })); } catch { /* skip bad key */ }
      }
      if (next.size === 0) throw new AuthError('no usable Google keys');
      const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') || '')?.[1] || 3600);
      keys = next;
      keysExpireAt = now() + Math.min(Math.max(maxAge, 60), 24 * 3600) * 1000;
      return keys;
    })();
    try { return await inflight; } finally { inflight = null; }
  }

  /** Returns { sub, email, name, picture } or throws AuthError. */
  return async function verify(token) {
    if (!clientId) throw new AuthError('Google sign-in is not configured');
    if (typeof token !== 'string' || token.length > 4096) throw new AuthError('malformed token');
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) throw new AuthError('malformed token');
    const header = b64urlJson(parts[0]);
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new AuthError('unsupported token');

    let key = (await loadKeys()).get(header.kid);
    if (!key) key = (await loadKeys(true)).get(header.kid); // Google rotated its keys
    if (!key) throw new AuthError('unknown signing key');

    const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
    if (!ok) throw new AuthError('bad signature');

    const c = b64urlJson(parts[1]);
    const t = Math.floor(now() / 1000);
    if (!GOOGLE_ISSUERS.has(c.iss)) throw new AuthError('wrong issuer');
    if (c.aud !== clientId) throw new AuthError('wrong audience');
    if (!Number.isFinite(c.exp) || c.exp < t - CLOCK_SKEW_S) throw new AuthError('token expired');
    if (!Number.isFinite(c.iat) || c.iat > t + CLOCK_SKEW_S) throw new AuthError('token not yet valid');
    // "Sign in with Google" hands over a freshly minted token; an old one is a replay attempt.
    if (c.iat < t - maxTokenAgeS) throw new AuthError('token too old');
    if (typeof c.sub !== 'string' || !/^[0-9]{1,64}$/.test(c.sub)) throw new AuthError('bad subject');
    if (c.email_verified !== true || typeof c.email !== 'string') throw new AuthError('email not verified');
    return {
      sub: c.sub,
      email: c.email.toLowerCase(),
      name: typeof c.name === 'string' ? c.name.slice(0, 80) : '',
      picture: typeof c.picture === 'string' && c.picture.startsWith('https://') ? c.picture.slice(0, 500) : '',
    };
  };
}

// ---------- Sessions ----------
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/**
 * Server-side sessions. The browser only ever holds a random 256-bit token in an HttpOnly cookie;
 * the database stores its SHA-256 hash, so a leaked database cannot be used to log in.
 * kind: 'customer' | 'admin'.  subject: customer id or admin email.  data: small JSON object.
 */
export function createSessions(rawDb) {
  rawDb.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('customer','admin')),
      subject TEXT NOT NULL,
      data_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      idle_expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_subject ON sessions (kind, subject);
  `);
  const q = {
    insert: rawDb.prepare('INSERT INTO sessions (token_hash, kind, subject, data_json, created_at, expires_at, idle_expires_at) VALUES (?,?,?,?,?,?,?)'),
    get: rawDb.prepare('SELECT * FROM sessions WHERE token_hash = ? AND kind = ?'),
    touch: rawDb.prepare('UPDATE sessions SET idle_expires_at = ? WHERE token_hash = ?'),
    setData: rawDb.prepare('UPDATE sessions SET data_json = ? WHERE token_hash = ?'),
    del: rawDb.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    delSubject: rawDb.prepare('DELETE FROM sessions WHERE kind = ? AND subject = ?'),
    sweep: rawDb.prepare('DELETE FROM sessions WHERE expires_at < ? OR idle_expires_at < ?'),
  };
  const timer = setInterval(() => { const n = Date.now(); try { q.sweep.run(n, n); } catch { /* db closed */ } }, 10 * 60_000);
  timer.unref();

  return {
    /** Returns the raw token to put in the cookie. ttlMs = absolute lifetime, idleMs = inactivity limit. */
    create(kind, subject, { ttlMs, idleMs = ttlMs, data = {} }) {
      const token = crypto.randomBytes(32).toString('base64url');
      const n = Date.now();
      q.insert.run(sha256(token), kind, String(subject), JSON.stringify(data), n, n + ttlMs, n + idleMs);
      return token;
    },
    /** Returns { subject, data, createdAt, expiresAt } or null. Slides the idle timeout forward. */
    get(token, kind, { idleMs } = {}) {
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
      const h = sha256(token);
      const row = q.get.get(h, kind);
      if (!row) return null;
      const n = Date.now();
      if (row.expires_at < n || row.idle_expires_at < n) { q.del.run(h); return null; }
      if (idleMs) q.touch.run(Math.min(row.expires_at, n + idleMs), h);
      let data = {};
      try { data = JSON.parse(row.data_json); } catch { /* keep empty */ }
      return { subject: row.subject, data, createdAt: row.created_at, expiresAt: row.expires_at };
    },
    setData(token, data) { q.setData.run(JSON.stringify(data), sha256(token)); },
    destroy(token) { if (typeof token === 'string') q.del.run(sha256(token)); },
    destroyAllFor(kind, subject) { q.delSubject.run(kind, String(subject)); },
  };
}

// ---------- Cookies ----------
export function parseCookies(req) {
  const out = {};
  const header = String(req.headers.cookie || '');
  if (header.length > 8192) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const name = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (/^[\w-]{1,64}$/.test(name) && /^[\w-]{0,200}$/.test(value) && !(name in out)) out[name] = value;
  }
  return out;
}

/**
 * Cookie settings for this deployment. In production cookies get the __Host- prefix and Secure,
 * which locks them to this exact host over HTTPS.
 */
export function createCookieJar({ isProd }) {
  const full = (base) => (isProd ? `__Host-${base}` : base);
  function append(res, cookie) {
    const prev = res.getHeader('Set-Cookie');
    res.setHeader('Set-Cookie', prev ? [...(Array.isArray(prev) ? prev : [prev]), cookie] : [cookie]);
  }
  return {
    name: full,
    read(req, base) { return parseCookies(req)[full(base)] || null; },
    /** sameSite: 'Lax' (customer) or 'Strict' (admin). maxAgeS in seconds. */
    set(res, base, value, { maxAgeS, sameSite = 'Lax' }) {
      append(res, `${full(base)}=${value}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${Math.floor(maxAgeS)}${isProd ? '; Secure' : ''}`);
    },
    clear(res, base, { sameSite = 'Lax' } = {}) {
      append(res, `${full(base)}=; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=0${isProd ? '; Secure' : ''}`);
    },
  };
}
