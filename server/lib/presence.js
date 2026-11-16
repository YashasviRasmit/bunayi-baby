// Live visitors ("who is on the shop right now"), kept in memory only.
// Each open shop tab sends a tiny "ping" about every 30 seconds while it is visible (see
// public/js/app.js). A visitor counts as online until 75 seconds after their last ping.
// Nothing here is written to disk; a restart simply starts the count again from zero.

export const ONLINE_MS = 75_000;
const MAX_VISITORS = 5000; // memory guard: pings from new visitors are ignored beyond this

const STATIC_PAGES = new Set(['/', '/shop', '/keychains', '/floral-collection', '/cute-characters', '/wishlist', '/checkout', '/account', '/our-story', '/custom-orders', '/contact', '/shipping', '/returns', '/faqs', '/privacy', '/terms']);

/**
 * Reduces a page address to something safe to keep and show: query strings are dropped, and
 * private order links (/order/<secret>) become just "/order" so their secret is never stored.
 */
export function cleanPage(value) {
  if (typeof value !== 'string' || value.length > 200) return '/other';
  const p = value.split(/[?#]/, 1)[0];
  if (STATIC_PAGES.has(p)) return p;
  if (/^\/product\/[a-z0-9-]{1,60}$/.test(p)) return p;
  if (/^\/order\//.test(p)) return '/order';
  return '/other';
}

export function createPresence({ now = () => Date.now() } = {}) {
  const visitors = new Map(); // visitor id -> { page, customerId, lastSeen, since }

  function sweep() {
    const cutoff = now() - ONLINE_MS;
    for (const [id, v] of visitors) if (v.lastSeen < cutoff) visitors.delete(id);
  }
  setInterval(sweep, 30_000).unref();

  return {
    /** Records a ping. Returns false when ignored (bad id or memory guard). */
    ping(visitorId, { page, customerId = null }) {
      if (typeof visitorId !== 'string' || !/^[A-Za-z0-9_-]{16,40}$/.test(visitorId)) return false;
      const t = now();
      const known = visitors.get(visitorId);
      if (!known) {
        if (visitors.size >= MAX_VISITORS) { sweep(); if (visitors.size >= MAX_VISITORS) return false; }
        visitors.set(visitorId, { page: cleanPage(page), customerId, lastSeen: t, since: t });
      } else {
        known.page = cleanPage(page);
        known.customerId = customerId;
        known.lastSeen = t;
      }
      return true;
    },
    /** Says a visitor has left (tab closed / hidden), so they drop off the count at once. */
    leave(visitorId) {
      if (typeof visitorId === 'string') visitors.delete(visitorId);
    },
    /** Everyone seen within the last ONLINE_MS. */
    online() {
      const cutoff = now() - ONLINE_MS;
      const out = [];
      for (const v of visitors.values()) if (v.lastSeen >= cutoff) out.push({ ...v });
      return out;
    },
  };
}
