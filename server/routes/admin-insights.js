// Numbers for the admin Dashboard and the customer half of the Activity tab.
// Read-only: every query is a parameterised SELECT. Used only by server/routes/admin.js, which
// runs it after the admin guard (requireAdmin).
//
// Which orders count as SALES: paid, confirmed, shipped, delivered.
//   "requested"       = an order request (no online payment yet) - shown separately, not as revenue
//   "pending_payment" = the customer started paying but did not finish - shown separately
//   "cancelled"       = never counted
// Dates are grouped by Indian Standard Time (the shop's time zone), not UTC.

export const SALE_STATUSES = ['paid', 'confirmed', 'shipped', 'delivered'];
export const PERIODS = [7, 30, 90, 365, 0]; // days; 0 = all time
const IST = '+330 minutes';
const DAY_MS = 24 * 60 * 60_000;
const SALE_SQL = `status IN (${SALE_STATUSES.map((s) => `'${s}'`).join(',')})`; // constants only, no user input

const istDate = (ms) => new Date(ms + 330 * 60_000).toISOString().slice(0, 10);

export function createInsights({ raw, catalog, presence }) {
  const q = {
    statuses: raw.prepare('SELECT status, COUNT(*) AS n, COALESCE(SUM(total), 0) AS total FROM orders WHERE created_at >= ? GROUP BY status'),
    salesByDay: raw.prepare(`SELECT date(created_at, '${IST}') AS d, COUNT(*) AS n, SUM(total) AS total FROM orders
      WHERE created_at >= ? AND ${SALE_SQL} GROUP BY d`),
    salesByMonth: raw.prepare(`SELECT strftime('%Y-%m', created_at, '${IST}') AS d, COUNT(*) AS n, SUM(total) AS total FROM orders
      WHERE created_at >= ? AND ${SALE_SQL} GROUP BY d`),
    firstOrder: raw.prepare('SELECT MIN(created_at) AS t FROM orders'),
    buyers: raw.prepare(`SELECT COUNT(*) AS buyers, COALESCE(SUM(n >= 2), 0) AS repeaters FROM
      (SELECT email, COUNT(*) AS n FROM orders WHERE created_at >= ? AND ${SALE_SQL} GROUP BY email)`),
    topCustomers: raw.prepare(`SELECT email, MAX(name) AS name, COUNT(*) AS orders, SUM(total) AS spent, MAX(created_at) AS last
      FROM orders WHERE created_at >= ? AND ${SALE_SQL} GROUP BY email ORDER BY spent DESC, orders DESC LIMIT 10`),
    saleItems: raw.prepare(`SELECT items_json FROM orders WHERE created_at >= ? AND ${SALE_SQL}`),
    states: raw.prepare(`SELECT state, COUNT(*) AS n, SUM(total) AS total FROM orders WHERE created_at >= ? AND ${SALE_SQL}
      GROUP BY state ORDER BY n DESC, total DESC LIMIT 10`),
    cities: raw.prepare(`SELECT MAX(city) AS city, MAX(state) AS state, COUNT(*) AS n, SUM(total) AS total FROM orders
      WHERE created_at >= ? AND ${SALE_SQL} GROUP BY lower(trim(city)), state ORDER BY n DESC, total DESC LIMIT 10`),
    customerCount: raw.prepare('SELECT COUNT(*) AS n FROM customers'),
    newCustomers: raw.prepare('SELECT COUNT(*) AS n FROM customers WHERE created_at >= ?'),
    activeCustomers: raw.prepare('SELECT COUNT(*) AS n FROM customers WHERE last_login_at >= ?'),
    signupsByDay: raw.prepare(`SELECT date(created_at, '${IST}') AS d, COUNT(*) AS n FROM customers WHERE created_at >= ? GROUP BY d`),
    signupsByMonth: raw.prepare(`SELECT strftime('%Y-%m', created_at, '${IST}') AS d, COUNT(*) AS n FROM customers WHERE created_at >= ? GROUP BY d`),
    firstCustomer: raw.prepare('SELECT MIN(created_at) AS t FROM customers'),
    subscribers: raw.prepare('SELECT COUNT(*) AS n FROM subscribers'),
    lists: raw.prepare('SELECT cart_json, wishlist_json FROM customer_lists'),
    customersByIds: raw.prepare('SELECT id, name, email FROM customers WHERE id IN (SELECT value FROM json_each(?))'),
    customerActivity: raw.prepare(`SELECT a.at, a.event, a.ip, a.reason, c.name, c.email FROM customer_activity a
      LEFT JOIN customers c ON c.id = a.customer_id ORDER BY a.id DESC LIMIT ?`),
  };

  const productName = (id) => catalog.get().productsById.get(id)?.name || null;
  const parse = (text, fallback) => { try { const v = JSON.parse(text); return Array.isArray(v) ? v : fallback; } catch { return fallback; } };

  /**
   * One bar per day (periods up to 90 days) or per month (longer), with empty days/months filled
   * in so the chart's spacing is honest.
   */
  function series(rows, { days, sinceMs, firstMs }, valueKeys) {
    const byKey = new Map(rows.map((r) => [r.d, r]));
    const monthly = days === 0 || days > 90;
    const keys = [];
    const end = Date.now();
    if (!monthly) {
      for (let t = sinceMs; istDate(t) <= istDate(end); t += DAY_MS) keys.push(istDate(t));
    } else {
      const start = days === 0 ? (firstMs ?? end) : sinceMs;
      let [y, m] = istDate(start).slice(0, 7).split('-').map(Number);
      const last = istDate(end).slice(0, 7);
      for (let i = 0; i < 240; i += 1) { // at most 20 years of months
        const k = `${y}-${String(m).padStart(2, '0')}`;
        keys.push(k);
        if (k >= last) break;
        m += 1; if (m > 12) { m = 1; y += 1; }
      }
    }
    return {
      unit: monthly ? 'month' : 'day',
      points: keys.map((k) => Object.fromEntries([['key', k], ...valueKeys.map((v) => [v, byKey.get(k)?.[v] ?? 0])])),
    };
  }

  function insights(days) {
    const sinceMs = days ? Date.now() - days * DAY_MS : 0;
    const since = days ? new Date(sinceMs).toISOString() : '';

    // ----- sales & orders -----
    const byStatus = Object.fromEntries(q.statuses.all(since).map((r) => [r.status, { count: r.n, total: r.total }]));
    const sales = SALE_STATUSES.reduce((a, s) => ({ count: a.count + (byStatus[s]?.count || 0), total: a.total + (byStatus[s]?.total || 0) }), { count: 0, total: 0 });
    const firstOrder = q.firstOrder.get().t;
    const salesRows = (days === 0 || days > 90 ? q.salesByMonth : q.salesByDay).all(since);
    const salesSeries = series(salesRows, { days, sinceMs, firstMs: firstOrder ? Date.parse(firstOrder) : null }, ['n', 'total']);

    // ----- customers -----
    const b = q.buyers.get(since);
    const firstCustomer = q.firstCustomer.get().t;
    const signupRows = (days === 0 || days > 90 ? q.signupsByMonth : q.signupsByDay).all(since);

    // ----- products -----
    const sold = new Map();
    for (const { items_json: text } of q.saleItems.all(since)) {
      for (const l of parse(text, [])) {
        const key = typeof l?.id === 'string' ? l.id : String(l?.name || '?');
        const row = sold.get(key) || { id: typeof l?.id === 'string' ? l.id : null, name: productName(l?.id) || String(l?.name || 'Unknown'), qty: 0, revenue: 0, orders: 0 };
        row.qty += Number(l?.qty) || 0;
        row.revenue += Number(l?.lineTotal) || 0;
        row.orders += 1;
        sold.set(key, row);
      }
    }
    // Wishlists and bags are only known for signed-in customers (guests keep them on their device).
    const wished = new Map();
    const inBags = new Map();
    for (const r of q.lists.all()) {
      for (const id of new Set(parse(r.wishlist_json, []).filter((x) => typeof x === 'string'))) wished.set(id, (wished.get(id) || 0) + 1);
      const seen = new Set();
      for (const it of parse(r.cart_json, [])) {
        if (typeof it?.id !== 'string') continue;
        const row = inBags.get(it.id) || { customers: 0, qty: 0 };
        if (!seen.has(it.id)) { row.customers += 1; seen.add(it.id); }
        row.qty += Number(it.qty) || 0;
        inBags.set(it.id, row);
      }
    }
    const named = (id) => productName(id) || id;

    return {
      days,
      generatedAt: new Date().toISOString(),
      sales: {
        orders: sales.count,
        revenue: sales.total,
        averageOrder: sales.count ? Math.round(sales.total / sales.count) : 0,
        requested: byStatus.requested?.count || 0,
        unpaid: byStatus.pending_payment?.count || 0,
        byStatus: Object.entries(byStatus).map(([status, v]) => ({ status, count: v.count, total: v.total })),
        series: salesSeries,
      },
      customers: {
        total: q.customerCount.get().n,
        newInPeriod: q.newCustomers.get(since).n,
        activeLast30Days: q.activeCustomers.get(new Date(Date.now() - 30 * DAY_MS).toISOString()).n,
        buyers: b.buyers,
        repeatBuyers: b.repeaters,
        subscribers: q.subscribers.get().n,
        top: q.topCustomers.all(since).map((r) => ({ name: r.name, email: r.email, orders: r.orders, spent: r.spent, lastOrder: r.last })),
        signups: series(signupRows, { days, sinceMs, firstMs: firstCustomer ? Date.parse(firstCustomer) : null }, ['n']),
      },
      products: {
        bestSellers: [...sold.values()].sort((x, y) => y.qty - x.qty || y.revenue - x.revenue).slice(0, 10),
        mostWishlisted: [...wished].sort((x, y) => y[1] - x[1]).slice(0, 10).map(([id, n]) => ({ id, name: named(id), customers: n })),
        inBags: [...inBags].sort((x, y) => y[1].customers - x[1].customers || y[1].qty - x[1].qty).slice(0, 10)
          .map(([id, v]) => ({ id, name: named(id), customers: v.customers, qty: v.qty })),
      },
      places: {
        states: q.states.all(since).map((r) => ({ state: r.state, orders: r.n, total: r.total })),
        cities: q.cities.all(since).map((r) => ({ city: r.city, state: r.state, orders: r.n, total: r.total })),
      },
    };
  }

  /** Who is on the shop right now (from server/lib/presence.js). */
  /** "Product: Berry Besties", "Home", ... for a cleaned page path. */
  function pageLabel(page) {
    const m = /^\/product\/([a-z0-9-]+)$/.exec(page);
    if (m) return productName(m[1]) ? `Product: ${productName(m[1])}` : 'Product page';
    return { '/': 'Home', '/shop': 'Shop', '/keychains': 'Keychains', '/floral-collection': 'Floral Collection', '/cute-characters': 'Cute Characters', '/wishlist': 'Wishlist', '/checkout': 'Checkout', '/account': 'Account', '/order': 'Order confirmation', '/our-story': 'Our Story', '/custom-orders': 'Custom Orders', '/contact': 'Contact', '/shipping': 'Shipping info', '/returns': 'Returns', '/faqs': 'FAQs', '/privacy': 'Privacy', '/terms': 'Terms' }[page] || 'Other page';
  }

  function live() {
    const online = presence.online();
    const ids = [...new Set(online.map((v) => v.customerId).filter((id) => Number.isSafeInteger(id)))];
    const people = new Map(ids.length ? q.customersByIds.all(JSON.stringify(ids)).map((c) => [c.id, c]) : []);
    const label = pageLabel;
    const pages = new Map();
    for (const v of online) pages.set(v.page, (pages.get(v.page) || 0) + 1);
    const customers = online.filter((v) => people.has(v.customerId)).map((v) => {
      const c = people.get(v.customerId);
      return { name: c.name, email: c.email, page: label(v.page), since: new Date(v.since).toISOString(), lastSeen: new Date(v.lastSeen).toISOString() };
    });
    // One person with two tabs open is one person.
    const unique = [...new Map(customers.map((c) => [c.email, c])).values()];
    return {
      at: new Date().toISOString(),
      total: online.length,
      signedIn: customers.length,
      guests: online.length - customers.length,
      pages: [...pages].sort((a, b) => b[1] - a[1]).map(([page, count]) => ({ page, label: label(page), count })),
      customers: unique,
    };
  }

  function customerActivity(limit = 200) {
    return q.customerActivity.all(limit).map((r) => ({
      at: r.at, source: 'customer', event: `customer_${r.event}`,
      actor: r.name || r.email ? [r.name, r.email].filter(Boolean).join(' · ') : '',
      ip: r.ip, detail: r.reason ? { reason: r.reason } : {},
    }));
  }

  return { insights, live, customerActivity, pageLabel };
}
