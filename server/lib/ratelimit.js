/** Fixed-window, in-memory rate limiter keyed by "<bucket>:<ip>". */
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
  return hit;
}
