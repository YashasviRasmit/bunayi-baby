// Authenticator-app codes (TOTP, RFC 6238): SHA-1, 30-second steps, 6 digits - the settings that
// Google Authenticator, Microsoft Authenticator, 1Password, Authy etc. all use by default.
// Used by the admin sign-in (server/routes/admin.js) and the setup tool (server/tools/admin-setup.js).
import crypto from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const STEP_S = 30;
const DIGITS = 6;

export function base32Encode(buf) {
  let bits = '';
  for (const byte of buf) bits += byte.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i + 5 <= bits.length; i += 5) out += ALPHABET[parseInt(bits.slice(i, i + 5), 2)];
  const rest = bits.length % 5;
  if (rest) out += ALPHABET[parseInt(bits.slice(bits.length - rest).padEnd(5, '0'), 2)];
  return out;
}

export function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=]+/g, '');
  if (!/^[A-Z2-7]+$/.test(clean)) throw new Error('not a base32 secret');
  let bits = '';
  for (const ch of clean) bits += ALPHABET.indexOf(ch).toString(2).padStart(5, '0');
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

/** A new random 160-bit secret (32 base32 characters), the standard authenticator-app size. */
export const newSecret = () => base32Encode(crypto.randomBytes(20));

/** The 30-second time step that `ms` falls in. */
export const stepAt = (ms) => Math.floor(ms / 1000 / STEP_S);

/** The 6-digit code for one time step (RFC 4226 HOTP with the step as the counter). */
export function codeForStep(key, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 10 ** DIGITS).padStart(DIGITS, '0');
}

/**
 * Checks `code` against the current step and one step either side (allows for a phone clock that
 * is a little off). Returns the matching step number, or null. Every candidate is compared in
 * constant time and all of them are always checked, so the response time reveals nothing.
 */
export function matchStep(base32Secret, code, nowMs = Date.now(), window = 1) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return null;
  const key = base32Decode(base32Secret);
  const given = Buffer.from(code);
  const now = stepAt(nowMs);
  let found = null;
  for (let s = now - window; s <= now + window; s += 1) {
    const same = crypto.timingSafeEqual(given, Buffer.from(codeForStep(key, s)));
    if (same && found === null) found = s;
  }
  return found;
}

/** The link an authenticator app reads from the QR code. */
export function otpauthUrl(base32Secret, { issuer = 'Bunayi Baby', account = 'admin' } = {}) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const q = new URLSearchParams({ secret: base32Secret, issuer, algorithm: 'SHA1', digits: String(DIGITS), period: String(STEP_S) });
  return `otpauth://totp/${label}?${q}`;
}
