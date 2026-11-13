// Tests for the shared sign-in foundation (server/lib/auth.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createGoogleVerifier, createSessions, createCookieJar, parseCookies } from '../server/lib/auth.js';
import { TEST_CLIENT_ID, fakeGoogle } from './helpers.js';

test('Google ID token verification', async () => {
  const g = fakeGoogle();
  const verify = createGoogleVerifier({ clientId: TEST_CLIENT_ID, fetchImpl: g.fetchImpl });
  const who = await verify(g.sign({ email: 'Asha@example.com' }));
  assert.deepEqual([who.sub, who.email, who.name], ['1000000000001', 'asha@example.com', 'Asha Rao']);

  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const now = Math.floor(Date.now() / 1000);
  const bad = {
    'forged signature': g.sign({}, { key: other }),
    'other app': g.sign({ aud: '999-other.apps.googleusercontent.com' }),
    'wrong issuer': g.sign({ iss: 'https://evil.example' }),
    expired: g.sign({ exp: now - 600 }),
    'from the future': g.sign({ iat: now + 600 }),
    'unverified email': g.sign({ email_verified: false }),
    'issued too long ago (replay)': g.sign({ iat: now - 3600, exp: now + 600 }),
    'unknown key': g.sign({}, { kid: 'nope' }),
    garbage: 'a.b.c',
    'alg none': `${Buffer.from('{"alg":"none","kid":"test-kid"}').toString('base64url')}.${Buffer.from('{}').toString('base64url')}.`,
  };
  for (const [label, token] of Object.entries(bad)) await assert.rejects(verify(token), undefined, label);
  await assert.rejects(createGoogleVerifier({ clientId: '', fetchImpl: g.fetchImpl })(g.sign()), undefined, 'unconfigured');
});

test('sessions store only a hash and expire', () => {
  const db = new DatabaseSync(':memory:');
  const s = createSessions(db);
  const token = s.create('customer', 7, { ttlMs: 60_000, data: { a: 1 } });
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(s.get(token, 'customer').subject, '7');
  assert.equal(s.get(token, 'admin'), null, 'kinds are separate');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions WHERE token_hash = ?').get(token).n, 0, 'raw token never stored');
  s.destroy(token);
  assert.equal(s.get(token, 'customer'), null);
  const short = s.create('admin', 'x@example.com', { ttlMs: -1 });
  assert.equal(s.get(short, 'admin'), null, 'expired');
  const a = s.create('admin', 'x@example.com', { ttlMs: 60_000 });
  s.destroyAllFor('admin', 'x@example.com');
  assert.equal(s.get(a, 'admin'), null);
});

test('cookies', () => {
  const headers = {};
  const res = { getHeader: (k) => headers[k], setHeader: (k, v) => { headers[k] = v; } };
  createCookieJar({ isProd: true }).set(res, 'bb_sid', 'abc', { maxAgeS: 60, sameSite: 'Lax' });
  createCookieJar({ isProd: true }).clear(res, 'bb_admin', { sameSite: 'Strict' });
  assert.equal(headers['Set-Cookie'].length, 2);
  assert.match(headers['Set-Cookie'][0], /^__Host-bb_sid=abc; Path=\/; HttpOnly; SameSite=Lax; Max-Age=60; Secure$/);
  assert.deepEqual(parseCookies({ headers: { cookie: 'a=1; b=x y; a=2; c=<script>' } }), { a: '1' });
});

test('unknown key ids cannot make the server hammer Google', async () => {
  const g = fakeGoogle();
  const verify = createGoogleVerifier({ clientId: TEST_CLIENT_ID, fetchImpl: g.fetchImpl });
  await verify(g.sign());
  for (let i = 0; i < 20; i += 1) await assert.rejects(verify(g.sign({}, { kid: `made-up-${i}` })));
  assert.ok(g.keyFetches() <= 2, `fetched Google keys ${g.keyFetches()} times`);
});
