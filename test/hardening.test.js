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
