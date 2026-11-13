// Optional connection to Redis (used for the shared rate-limit counters, see ratelimit.js).
//
// Design rules:
//   - The site never waits for Redis to start, and never stops working without it: callers check
//     `holder.client?.isReady` and use their memory fallback while Redis is missing.
//   - Commands fail at once while disconnected (disableOfflineQueue) instead of piling up, so a
//     Redis outage can never make page requests hang.
//   - It reconnects by itself with a growing pause (0.25 s up to 5 s).
//   - Log lines name the host only, never a password from REDIS_URL.

/** "redis://host:port" without any user name or password - safe to print. */
export function describeRedis(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.hostname}:${u.port || 6379}`;
  } catch {
    return 'redis (invalid address)';
  }
}

/** True when the address is plain (unencrypted) redis:// to another computer. */
export function isPlainRemoteRedis(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'redis:' && !['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Starts connecting to Redis in the background and returns at once with a holder:
 *   holder.client          the Redis client once the package has loaded (null before that)
 *   holder.ready(ms)       resolves true when connected, or false after `ms` milliseconds
 *   holder.close()         disconnects and stops reconnecting (safe to call more than once)
 *   holder.where           "redis://host:port", for messages
 */
export function openRedis({ url, log = console, connectTimeoutMs = 2000 }) {
  const where = describeRedis(url);
  let markReady;
  const readyOnce = new Promise((resolve) => { markReady = resolve; });
  const holder = {
    client: null,
    where,
    closed: false,
    ready(ms = 5000) {
      if (holder.client?.isReady) return Promise.resolve(true);
      let timer;
      return Promise.race([
        readyOnce.then(() => true),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
      ]).finally(() => clearTimeout(timer));
    },
    async close() {
      if (holder.closed) return;
      holder.closed = true;
      const c = holder.client;
      if (!c) return;
      try {
        if (c.isReady) await c.close();
        else c.destroy(); // still connecting / reconnecting: stop at once
      } catch {
        try { c.destroy(); } catch { /* already gone */ }
      }
    },
  };

  let lastErrorLog = 0;
  import('@redis/client')
    .then(({ createClient }) => {
      if (holder.closed) return;
      const client = createClient({
        url,
        // RESP2 (the classic protocol) works with every Redis-compatible service; this client would
        // otherwise start with HELLO 3 (RESP3), which some hosted services do not support. The
        // rate limiter only needs plain integer replies, which are the same in both.
        RESP: 2,
        disableOfflineQueue: true,
        socket: {
          connectTimeout: connectTimeoutMs,
          reconnectStrategy: (retries) => Math.min(250 * 2 ** Math.min(retries, 5), 5000),
        },
      });
      // Without an 'error' listener a connection problem would crash the whole server.
      client.on('error', (err) => {
        const t = Date.now();
        if (t - lastErrorLog > 60_000) { lastErrorLog = t; log.warn(`[redis] ${where}: ${err?.message || err}`); }
      });
      client.on('ready', () => { log.info(`[redis] connected to ${where}`); markReady(); });
      holder.client = client;
      client.connect().catch((err) => { if (!holder.closed) log.warn(`[redis] could not connect to ${where}: ${err?.message || err}`); });
    })
    .catch((err) => log.error(`[redis] the Redis client package could not be loaded (${err.message}). Run "npm install".`));

  return holder;
}
