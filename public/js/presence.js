// Tells the shop "this tab is open on <page>" so the owner's admin page can show how many people
// are browsing right now. Sends only a random visitor id and the page path (order links are
// reduced to "/order" by the server) - see server/lib/presence.js and the privacy policy.
//
// How often: one ping when the page has loaded, one when the visitor moves to another page, and a
// "still here" ping every 30 s while the tab is on screen. Pings are never closer than 3 s apart
// (quick clicks share one), and a ping that would say nothing new is skipped.

const EVERY_MS = 30_000;
const MIN_GAP_MS = 3_000;
const KEY = 'bunayi.visitor.v1';
let visitor = null;
let timer = null;
let trailing = null;
let lastSent = 0;
let lastPage = '';
let present = false; // the server currently counts us as online
let ready = false;
let source = null; // where this visit came from (the other site's name), sent once

/** "instagram.com" for a visitor who arrived from Instagram; utm_source wins when a link carries one. */
function arrivedFrom() {
  try {
    const utm = new URLSearchParams(location.search).get('utm_source');
    if (utm) return utm.slice(0, 60);
    if (document.referrer) {
      const host = new URL(document.referrer).hostname;
      if (host && host !== location.hostname) return host;
    }
  } catch { /* unusual address: no source */ }
  return '';
}

function visitorId() {
  if (visitor) return visitor;
  try { visitor = localStorage.getItem(KEY); } catch { /* private mode */ }
  if (!visitor || !/^[A-Za-z0-9_-]{16,40}$/.test(visitor)) {
    const bytes = crypto.getRandomValues(new Uint8Array(18));
    visitor = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_'); // 24 chars, no "="
    try { localStorage.setItem(KEY, visitor); } catch { /* fine: counts as a new visitor next time */ }
  }
  return visitor;
}

function send(body) {
  try {
    fetch('/api/account/ping', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      keepalive: true,
    }).catch(() => { /* offline or rate limited: the next ping will try again */ });
  } catch { /* very old browser: no live count, nothing else affected */ }
}

function ping() {
  if (!ready || document.visibilityState !== 'visible') return;
  const page = location.pathname;
  const since = Date.now() - lastSent;
  // Same page and recently confirmed: nothing new to say yet.
  if (present && page === lastPage && since < EVERY_MS - 1000) return;
  // Too soon after the last ping: send once, a little later (with whatever page is current then).
  if (since < MIN_GAP_MS) {
    if (!trailing) trailing = setTimeout(() => { trailing = null; ping(); }, MIN_GAP_MS - since);
    return;
  }
  lastSent = Date.now();
  lastPage = page;
  present = true;
  if (source === null) {
    source = arrivedFrom();
    send({ visitor: visitorId(), page, ...(source ? { source } : {}) });
    return;
  }
  send({ visitor: visitorId(), page });
}

function leave() {
  clearInterval(timer);
  clearTimeout(trailing);
  trailing = null;
  if (!present) return; // already gone (or never counted): nothing to say
  present = false;
  send({ visitor: visitorId(), leaving: true });
}

function schedule() {
  clearInterval(timer);
  timer = setInterval(ping, EVERY_MS);
}

/** Call after every page change in the shop. */
export function trackPage() {
  if (ready) ping();
}

export function startPresence() {
  const begin = () => { ready = true; ping(); schedule(); };
  // Wait until the page has finished loading (and the browser is idle) so this never competes
  // with photos and the first paint.
  const idle = () => ('requestIdleCallback' in window ? requestIdleCallback(begin, { timeout: 4000 }) : setTimeout(begin, 1500));
  if (document.readyState === 'complete') idle(); else window.addEventListener('load', idle, { once: true });

  document.addEventListener('visibilitychange', () => {
    if (!ready) return;
    if (document.visibilityState === 'visible') { ping(); schedule(); } else leave();
  });
  window.addEventListener('pagehide', () => { if (ready) leave(); });
}
