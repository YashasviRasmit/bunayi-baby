/**
 * Rate limiters keyed by "<bucket>:<ip>": a fixed number of requests per time window.
 * createRateLimiter() keeps the counters in memory; createRedisRateLimiter() keeps them in Redis
 * and falls back to a memory limiter whenever Redis is unavailable.
 * Callers always `await` the result: the Redis one answers asynchronously.
 */
const MAX_BUCKETS = 100_000;

export function createRateLimiter({ maxBuckets = MAX_BUCKETS } = {}) {
  const buckets = new Map();

  const sweep = () => {
    const now = Date.now();
    for (const [k, b] of buckets) if (now >= b.reset) buckets.delete(k);
  };
  setInterval(sweep, 60_000).unref();

  function hit(key, limit, windowMs) {
    const now = Date.now();
    if (buckets.size >= maxBuckets && !buckets.has(key)) {
      // Memory guard under a flood from a huge number of addresses: drop what has expired, and if
      // that is not enough, forget the oldest tenth so the table can never grow without limit.
      sweep();
      if (buckets.size >= maxBuckets) {
        let drop = Math.ceil(maxBuckets / 10);
        for (const k of buckets.keys()) { buckets.delete(k); if ((drop -= 1) <= 0) break; }
      }
    }
    let b = buckets.get(key);
    if (!b || now >= b.reset) { b = { count: 0, reset: now + windowMs }; buckets.set(key, b); }
    b.count += 1;
    return { ok: b.count <= limit, retryAfter: Math.max(1, Math.ceil((b.reset - now) / 1000)) };
  }
  /** How many entries are stored right now (used by the tests). */
  hit.size = () => buckets.size;
  hit.backend = () => 'memory';
  return hit;
}

/**
 * The same fixed-window limiter, with the counters kept in Redis. That way they survive a
 * restart, and every server process using the same Redis shares one set of limits.
 *
 * One request = one atomic MULTI transaction:
 *   INCR key                    count this request
 *   PEXPIRE key windowMs NX     start the window on the first request only (NX: Redis 7+)
 *   PTTL key                    time left in the window, for the Retry-After header
 *
 * If Redis is not connected, fails, or does not answer within `timeoutMs`, the request is counted
 * by `fallback` (the memory limiter) instead, so limits keep working, just per process. Never
 * throws, never waits longer than `timeoutMs`.
 *
 * `redis` is the holder from server/lib/redis.js (only `redis.client` is used).
 */
export function createRedisRateLimiter({ redis, fallback, log = console, prefix = 'bb:rl:', timeoutMs = 250 }) {
  let degraded = false; // currently counting in memory because Redis failed
  let lastWarn = 0;

  function withTimeout(promise) {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs); });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
  }

  function useFallback(reason, key, limit, windowMs) {
    const t = Date.now();
    if (!degraded || t - lastWarn > 60_000) {
      lastWarn = t;
      log.warn(`[ratelimit] Redis unavailable (${reason}): counting in this server's memory until it is back`);
    }
    degraded = true;
    return fallback(key, limit, windowMs);
  }

  async function hit(key, limit, windowMs) {
    const client = redis?.client;
    // Not connected (yet): use memory straight away rather than waiting.
    if (!client?.isReady) return fallback(key, limit, windowMs);
    const k = prefix + key;
    let replies;
    try {
      replies = await withTimeout(client.multi().incr(k).pExpire(k, windowMs, 'NX').pTTL(k).exec());
    } catch (err) {
      return useFallback(err?.message || String(err), key, limit, windowMs);
    }
    const count = Number(replies?.[0]);
    const msLeft = Number(replies?.[2]);
    if (!Number.isInteger(count) || count < 1) return useFallback('unexpected reply', key, limit, windowMs);
    if (degraded) { degraded = false; log.info('[ratelimit] Redis is back: rate limits are shared again'); }
    const ms = msLeft > 0 ? msLeft : windowMs;
    return { ok: count <= limit, retryAfter: Math.max(1, Math.ceil(ms / 1000)) };
  }

  /** 'redis' when the last request was counted in Redis, else 'memory'. */
  hit.backend = () => (redis?.client?.isReady && !degraded ? 'redis' : 'memory');
  return hit;
}
