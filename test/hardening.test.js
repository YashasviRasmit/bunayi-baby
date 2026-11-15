// Launch safety check (server/lib/config.js) and the rate limiter's memory cap (server/lib/ratelimit.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchProblems } from '../server/lib/config.js';
import { createRateLimiter } from '../server/lib/ratelimit.js';

test('the site refuses to go online without production mode and an https address', () => {
  const ok = { host: '0.0.0.0', isProd: true, publicOrigin: 'https://shop.example' };
  assert.deepEqual(launchProblems(ok), []);
  assert.deepEqual(launchProblems({ host: '127.0.0.1', isProd: false, publicOrigin: '' }), [], 'private preview is fine');
  assert.deepEqual(launchProblems({ host: 'localhost', isProd: true, publicOrigin: '' }), []);
  assert.equal(launchProblems({ ...ok, isProd: false }).length, 1, 'NODE_ENV missing');
  assert.equal(launchProblems({ ...ok, publicOrigin: '' }).length, 1, 'PUBLIC_ORIGIN missing');
  assert.equal(launchProblems({ ...ok, publicOrigin: 'http://shop.example' }).length, 1, 'not https');
  assert.equal(launchProblems({ host: '192.168.1.5', isProd: false, publicOrigin: '' }).length, 2);
});

test('rate limiter: limits per key and never stores more than its cap', () => {
  const hit = createRateLimiter({ maxBuckets: 50 });
  assert.equal(hit('a:1', 2, 60_000).ok, true);
  assert.equal(hit('a:1', 2, 60_000).ok, true);
  assert.equal(hit('a:1', 2, 60_000).ok, false);
  // A flood from 1000 different addresses: still works, and an address that keeps coming back is still limited.
  for (let i = 0; i < 1000; i += 1) {
    assert.equal(hit(`flood:${i}`, 2, 60_000).ok, true);
    assert.ok(hit.size() <= 50, 'never more entries than the cap');
  }
  assert.ok(hit.size() >= 40, 'only the oldest tenth is dropped at a time');
  hit('b:1', 1, 60_000);
  assert.equal(hit('b:1', 1, 60_000).ok, false);
});

test('behind a proxy, only a real IP address from X-Forwarded-For is used for rate limits', async () => {
  const { startApp } = await import('./helpers.js');
  const s = await startApp({ config: { trustProxy: true } });
  const lookup = (xff) => s.request('POST', '/api/orders/lookup', { body: { ref: 'BB-ABCDEFGH', email: 'nobody@example.com' }, headers: { 'X-Forwarded-For': xff } });
  try {
    // A real address: limited per address (8 lookups, then refused).
    for (let i = 0; i < 8; i += 1) assert.equal((await lookup('203.0.113.7')).status, 404);
    assert.equal((await lookup('203.0.113.7')).status, 429);
    assert.equal((await lookup('1.1.1.1, 203.0.113.7')).status, 429, 'the right-most entry counts, earlier ones can be forged');
    assert.equal((await lookup('2001:db8::1')).status, 404, 'another real address has its own allowance');
    // Made-up text is ignored: every such request is counted against the connection's own address,
    // so inventing new values cannot dodge the limit (or stuff arbitrary keys into the limiter).
    const junk = [];
    for (let i = 0; i < 10; i += 1) junk.push((await lookup('not-an-ip-' + i + '-' + 'x'.repeat(200))).status);
    assert.deepEqual(junk.slice(0, 8), Array(8).fill(404));
    assert.deepEqual(junk.slice(8), [429, 429]);
  } finally { await s.stop(); }
});
