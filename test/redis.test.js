// Rate limits in Redis (server/lib/ratelimit.js + server/lib/redis.js).
//
// Most tests run anywhere: they use a fake Redis client, or a Redis address where nothing listens,
// to prove the site keeps limiting (in memory) and never hangs when Redis is missing or broken.
// The last two need a real Redis and run only when TEST_REDIS_URL is set (GitHub's test run sets
// it); without it they are reported as skipped.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startApp, quiet, ROOT, TEST_REDIS_URL, testRedisPrefix } from './helpers.js';
import { createRateLimiter, createRedisRateLimiter } from '../server/lib/ratelimit.js';
import { openRedis, describeRedis, isPlainRemoteRedis } from '../server/lib/redis.js';
import { parseRedisUrl } from '../server/lib/config.js';

/** A stand-in for the Redis client: records commands and answers with `reply()`. */
function fakeRedis({ ready = true, reply = (n) => Promise.resolve([n, 1, 30_000]) } = {}) {
  const calls = [];
  let count = 0;
  const client = {
    isReady: ready,
    multi() {
      const cmds = [];
      const chain = {
        incr(k) { cmds.push(['INCR', k]); return chain; },
        pExpire(k, ms, mode) { cmds.push(['PEXPIRE', k, ms, mode]); return chain; },
        pTTL(k) { cmds.push(['PTTL', k]); return chain; },
        exec() { calls.push(cmds); count += 1; return reply(count); },
      };
      return chain;
    },
  };
  return { redis: { client }, calls };
}

/** Collects log lines so tests can count warnings. */
function recordingLog() {
  const lines = { info: [], warn: [], error: [] };
  return { lines, log: { info: (m) => lines.info.push(m), warn: (m) => lines.warn.push(m), error: (m) => lines.error.push(m) } };
}

const lookup = (s) => s.request('POST', '/api/orders/lookup', { body: { ref: 'BB-ABCDEFGH', email: 'nobody@example.com' } });

test('REDIS_URL is checked strictly and passwords never appear in messages', () => {
  assert.equal(parseRedisUrl(''), '');
  assert.equal(parseRedisUrl('  '), '');
  assert.equal(parseRedisUrl('redis://localhost:6379'), 'redis://localhost:6379');
  assert.equal(parseRedisUrl('rediss://user:secret@cache.example.com:6380'), 'rediss://user:secret@cache.example.com:6380');
  for (const bad of ['localhost:6379', 'http://localhost:6379', 'redis://', 'not a url']) assert.throws(() => parseRedisUrl(bad), /REDIS_URL/, bad);

  const shown = describeRedis('rediss://user:secret@cache.example.com:6380');
  assert.equal(shown, 'rediss://cache.example.com:6380');
  assert.ok(!shown.includes('secret') && !shown.includes('user'));
  assert.equal(describeRedis('redis://localhost'), 'redis://localhost:6379');

  assert.equal(isPlainRemoteRedis('redis://cache.example.com:6379'), true, 'unencrypted to another computer');
  assert.equal(isPlainRemoteRedis('rediss://cache.example.com:6380'), false);
  assert.equal(isPlainRemoteRedis('redis://localhost:6379'), false);
});

test('Redis limiter: one atomic transaction per request, with the right keys and answers', async () => {
  const { redis, calls } = fakeRedis({ reply: (n) => Promise.resolve([n, n === 1 ? 1 : 0, 42_500]) });
  const hit = createRedisRateLimiter({ redis, fallback: createRateLimiter(), log: quiet, prefix: 'p:' });
  assert.deepEqual(await hit('lookup:1.2.3.4', 2, 60_000), { ok: true, retryAfter: 43 });
  assert.deepEqual(await hit('lookup:1.2.3.4', 2, 60_000), { ok: true, retryAfter: 43 });
  assert.deepEqual(await hit('lookup:1.2.3.4', 2, 60_000), { ok: false, retryAfter: 43 }, 'third request over a limit of 2');
  assert.deepEqual(calls[0], [['INCR', 'p:lookup:1.2.3.4'], ['PEXPIRE', 'p:lookup:1.2.3.4', 60_000, 'NX'], ['PTTL', 'p:lookup:1.2.3.4']]);
  assert.equal(hit.backend(), 'redis');
});

test('Redis not connected yet: counted in memory at once, nothing sent to Redis', async () => {
  const { redis, calls } = fakeRedis({ ready: false });
  const { lines, log } = recordingLog();
  const hit = createRedisRateLimiter({ redis, fallback: createRateLimiter(), log });
  assert.equal((await hit('k', 1, 60_000)).ok, true);
  assert.equal((await hit('k', 1, 60_000)).ok, false, 'the memory fallback still enforces the limit');
  assert.equal(calls.length, 0);
  assert.equal(hit.backend(), 'memory');
  assert.equal(lines.warn.length, 0, 'still connecting is normal, not a warning');
  // No client object at all (package still loading) behaves the same.
  const none = createRedisRateLimiter({ redis: { client: null }, fallback: createRateLimiter(), log: quiet });
  assert.equal((await none('k', 1, 60_000)).ok, true);
});

test('Redis failing: falls back to memory, warns once, and says when Redis is back', async () => {
  let failing = true;
  const { redis } = fakeRedis({ reply: (n) => (failing ? Promise.reject(new Error('READONLY replica')) : Promise.resolve([n, 1, 1000])) });
  const { lines, log } = recordingLog();
  const hit = createRedisRateLimiter({ redis, fallback: createRateLimiter(), log });
  assert.equal((await hit('k', 2, 60_000)).ok, true);
  assert.equal((await hit('k', 2, 60_000)).ok, true);
  assert.equal((await hit('k', 2, 60_000)).ok, false, 'memory keeps counting while Redis fails');
  assert.equal(lines.warn.length, 1, 'one warning, not one per request');
  assert.match(lines.warn[0], /READONLY replica/);
  assert.equal(hit.backend(), 'memory');
  failing = false;
  assert.equal((await hit('other', 5, 60_000)).ok, true);
  assert.equal(hit.backend(), 'redis');
  assert.equal(lines.info.length, 1);
  assert.match(lines.info[0], /back/);
});

test('Redis too slow or answering nonsense: the request is never held up', async () => {
  const slow = fakeRedis({ reply: () => new Promise(() => { /* never answers */ }) });
  const hit = createRedisRateLimiter({ redis: slow.redis, fallback: createRateLimiter(), log: quiet, timeoutMs: 100 });
  const t0 = Date.now();
  assert.equal((await hit('k', 1, 60_000)).ok, true);
  assert.ok(Date.now() - t0 < 1000, `answered after ${Date.now() - t0} ms`);
  assert.equal(hit.backend(), 'memory');

  for (const bad of [null, [], ['x', 1, 5], [0, 1, 5]]) {
    const odd = fakeRedis({ reply: () => Promise.resolve(bad) });
    const h = createRedisRateLimiter({ redis: odd.redis, fallback: createRateLimiter(), log: quiet });
    assert.equal((await h('k', 1, 60_000)).ok, true, JSON.stringify(bad));
    assert.equal(h.backend(), 'memory', JSON.stringify(bad));
  }
});

test('a real server with an unreachable Redis keeps answering and keeps limiting', async () => {
  // Port 1: nothing listens there, so every connection attempt is refused.
  const s = await startApp({ config: { redisUrl: 'redis://127.0.0.1:1' }, waitRedis: false });
  try {
    const t0 = Date.now();
    for (let i = 0; i < 8; i += 1) assert.equal((await lookup(s)).status, 404);
    const blocked = await lookup(s);
    assert.equal(blocked.status, 429, 'the 9th lookup is refused: the memory fallback is in charge');
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.ok(Date.now() - t0 < 5000, `9 requests took ${Date.now() - t0} ms`);
    assert.equal(s.app.rateLimitBackend(), 'memory');
  } finally { await s.stop(); }
});

test('every rate-limit call in the server is awaited', () => {
  // A forgotten `await` would let the request through before the limit is checked.
  const files = [];
  const walk = (dir) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) walk(p); else if (p.endsWith('.js')) files.push(p);
    }
  };
  walk(path.join(ROOT, 'server'));
  let calls = 0;
  for (const f of files) {
    for (const [i, line] of fs.readFileSync(f, 'utf8').split('\n').entries()) {
      if (!/\blimit\(req\b/.test(line) || /function limit\(/.test(line)) continue;
      calls += 1;
      assert.match(line, /\bawait limit\(req\b/, `${path.relative(ROOT, f)}:${i + 1} calls limit() without await`);
    }
  }
  assert.ok(calls >= 13, `found ${calls} rate-limit calls`);
});

// ---------- These two need a real Redis (TEST_REDIS_URL) ----------
const NEEDS_REDIS = TEST_REDIS_URL ? false : 'needs a real Redis: set TEST_REDIS_URL (GitHub\'s test run does)';

test('real Redis: counts, sets an expiry on every key, and frees the window when it ends', { skip: NEEDS_REDIS }, async () => {
  const redis = openRedis({ url: TEST_REDIS_URL, log: quiet });
  try {
    assert.equal(await redis.ready(10_000), true, 'connected');
    const prefix = testRedisPrefix();
    const hit = createRedisRateLimiter({ redis, fallback: createRateLimiter(), log: quiet, prefix });
    assert.deepEqual(await hit('k:1', 2, 1500), { ok: true, retryAfter: 2 });
    assert.equal((await hit('k:1', 2, 1500)).ok, true);
    assert.equal((await hit('k:1', 2, 1500)).ok, false);
    assert.equal(hit.backend(), 'redis', 'really counted in Redis, not the fallback');
    const ttl = await redis.client.pTTL(`${prefix}k:1`);
    assert.ok(ttl > 0 && ttl <= 1500, `key expires by itself (ttl ${ttl} ms)`);
    await new Promise((r) => setTimeout(r, 1700));
    assert.equal((await hit('k:1', 2, 1500)).ok, true, 'a new window has started');
  } finally { await redis.close(); }
});

test('real Redis: two servers share one limit, and it survives a restart', { skip: NEEDS_REDIS }, async () => {
  const shared = testRedisPrefix();
  const running = [];
  const start = async () => { const s = await startApp({ config: { redisPrefix: shared } }); running.push(s); return s; };
  const stop = async (s) => { running.splice(running.indexOf(s), 1); await s.stop(); };
  try {
    const a = await start();
    const b = await start();
    assert.equal(a.app.rateLimitBackend(), 'redis');
    for (let i = 0; i < 4; i += 1) assert.equal((await lookup(a)).status, 404);
    for (let i = 0; i < 4; i += 1) assert.equal((await lookup(b)).status, 404);
    assert.equal((await lookup(b)).status, 429, 'server B knows about the 4 lookups made on server A');
    await stop(a);
    const c = await start();
    assert.equal((await lookup(c)).status, 429, 'a freshly started server still remembers the limit');
  } finally {
    for (const s of [...running]) await s.stop();
  }
});
