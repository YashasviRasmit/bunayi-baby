// Privacy-friendly visitor statistics for the admin Dashboard: page views, visitors per day and where
// visitors came from (e.g. instagram.com). Built from the live-visitor pings the shop already sends.
//
// Only daily TOTALS are stored. No visitor id, IP address, cookie or customer is ever written: the
// visitor id is kept in memory for the current day only, to count each visitor once.
// Days are Indian days (Asia/Kolkata), like the rest of the Dashboard.

const DAY_MS = 86_400_000;
const IST_MS = 330 * 60_000;
const MAX_TRACKED = 50_000; // memory guard for the "seen today" list
const KEEP_DAYS = 400;

/** "2026-11-20" for the Indian date of `ms`. */
export const istDay = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 10);

/**
 * Turns a referrer address or utm_source into a short site name: "https://l.instagram.com/x" ->
 * "instagram.com". Our own site and anything odd become "" (not counted as a source).
 */
export function cleanSource(value, ownHost = '') {
  if (typeof value !== 'string' || !value || value.length > 300) return '';
  let host = value.trim().toLowerCase();
  if (/^https?:\/\//.test(host)) { try { host = new URL(host).hostname; } catch { return ''; } }
  host = host.replace(/^(www|m|l|lm|mobile)\./, '');
  if (!/^[a-z0-9][a-z0-9.-]{0,59}$/.test(host)) return '';
  if (ownHost && (host === ownHost.replace(/^www\./, '') || host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host))) return '';
  return host;
}

export function createAnalytics(raw, { now = () => Date.now(), log = console } = {}) {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS traffic_pages (
      day TEXT NOT NULL, page TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, page)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS traffic_days (
      day TEXT PRIMARY KEY, visitors INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS traffic_sources (
      day TEXT NOT NULL, source TEXT NOT NULL, visits INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, source)
    ) WITHOUT ROWID;
  `);
  const q = {
    viewN: raw.prepare('INSERT INTO traffic_pages (day, page, views) VALUES (?, ?, ?) ON CONFLICT (day, page) DO UPDATE SET views = views + ?'),
    visitorN: raw.prepare('INSERT INTO traffic_days (day, visitors) VALUES (?, ?) ON CONFLICT (day) DO UPDATE SET visitors = visitors + ?'),
    sourceN: raw.prepare('INSERT INTO traffic_sources (day, source, visits) VALUES (?, ?, ?) ON CONFLICT (day, source) DO UPDATE SET visits = visits + ?'),
    days: raw.prepare('SELECT day, visitors FROM traffic_days WHERE day >= ? ORDER BY day'),
    viewsByDay: raw.prepare('SELECT day, SUM(views) AS views FROM traffic_pages WHERE day >= ? GROUP BY day ORDER BY day'),
    pages: raw.prepare('SELECT page, SUM(views) AS views FROM traffic_pages WHERE day >= ? GROUP BY page ORDER BY views DESC, page LIMIT 15'),
    sources: raw.prepare('SELECT source, SUM(visits) AS visits FROM traffic_sources WHERE day >= ? GROUP BY source ORDER BY visits DESC, source LIMIT 10'),
    prune: [
      raw.prepare('DELETE FROM traffic_pages WHERE day < ?'),
      raw.prepare('DELETE FROM traffic_days WHERE day < ?'),
      raw.prepare('DELETE FROM traffic_sources WHERE day < ?'),
    ],
  };
  let day = '';
  let seen = new Map(); // visitor id -> last page counted (today only, memory only)

  // Counts wait in memory and are saved together every few seconds in ONE database transaction:
  // writing on every ping made pings 15 times slower during a crowd. A crash loses at most a few
  // seconds of counts. Keys are "day|page" and "day|source".
  let pending = { visitors: new Map(), views: new Map(), sources: new Map() };
  const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);
  function flush() {
    const p = pending;
    if (!p.visitors.size && !p.views.size && !p.sources.size) return;
    pending = { visitors: new Map(), views: new Map(), sources: new Map() };
    try {
      raw.exec('BEGIN');
      for (const [d, n] of p.visitors) q.visitorN.run(d, n, n);
      for (const [k, n] of p.views) { const i = k.indexOf('|'); q.viewN.run(k.slice(0, i), k.slice(i + 1), n, n); }
      for (const [k, n] of p.sources) { const i = k.indexOf('|'); q.sourceN.run(k.slice(0, i), k.slice(i + 1), n, n); }
      raw.exec('COMMIT');
    } catch (err) {
      try { raw.exec('ROLLBACK'); } catch { /* nothing to undo */ }
      log.error(`[analytics] could not save visitor counts: ${err.message}`);
    }
  }
  const timer = setInterval(flush, 5000);
  timer.unref();

  return {
    flush,
    stop() { clearInterval(timer); flush(); },
    /**
     * One ping from the shop: `page` is already cleaned (see presence.cleanPage). Counts a page view
     * when the visitor moved to a different page, and a visitor (plus their source) once per day.
     */
    record(visitorId, page, source = '') {
      if (typeof visitorId !== 'string' || !/^[A-Za-z0-9_-]{16,40}$/.test(visitorId) || typeof page !== 'string') return;
      const today = istDay(now());
      if (today !== day) {
        day = today;
        seen = new Map();
        try { const cutoff = istDay(now() - KEEP_DAYS * DAY_MS); for (const p of q.prune) p.run(cutoff); } catch (err) { log.error(`[analytics] ${err.message}`); }
      }
      const last = seen.get(visitorId);
      if (last === undefined) {
        if (seen.size >= MAX_TRACKED) return; // very busy day: stop counting new visitors rather than use more memory
        bump(pending.visitors, today);
        if (source) bump(pending.sources, `${today}|${source}`);
      }
      if (last !== page) {
        bump(pending.views, `${today}|${page}`);
        seen.set(visitorId, page);
      }
    },

    /** Totals for the last `days` days (0 = everything kept): daily series, top pages, top sources. */
    summary(days = 30) {
      flush(); // include the counts still waiting in memory
      const from = days ? istDay(now() - (days - 1) * DAY_MS) : '0000-00-00';
      const visitorsByDay = new Map(q.days.all(from).map((r) => [r.day, r.visitors]));
      const viewsByDay = new Map(q.viewsByDay.all(from).map((r) => [r.day, r.views]));
      const allDays = [...new Set([...visitorsByDay.keys(), ...viewsByDay.keys()])].sort();
      const series = allDays.map((d) => ({ day: d, visitors: visitorsByDay.get(d) || 0, views: viewsByDay.get(d) || 0 }));
      return {
        visitors: series.reduce((n, r) => n + r.visitors, 0),
        views: series.reduce((n, r) => n + r.views, 0),
        series,
        pages: q.pages.all(from).map((r) => ({ page: r.page, views: r.views })),
        sources: q.sources.all(from).map((r) => ({ source: r.source, visits: r.visits })),
      };
    },
  };
}
