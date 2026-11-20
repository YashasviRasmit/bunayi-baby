import { DatabaseSync } from 'node:sqlite';

export const ORDER_STATUSES = ['pending_payment', 'requested', 'paid', 'confirmed', 'shipped', 'delivered', 'cancelled'];

/** Tiny data layer. Every query is parameterised - no string-built SQL anywhere. */
export function openDb(file) {
  const db = new DatabaseSync(file);
  // secure_delete: deleted rows (e.g. a deleted customer account) are overwritten with zeros at once,
  //   instead of lingering inside the database file until the space is reused.
  // busy_timeout: if another program (npm run orders / backup) is writing, wait up to 5 s instead of failing.
  // foreign_keys: links between tables are enforced.
  db.exec('PRAGMA secure_delete = ON; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY,
      ref TEXT NOT NULL UNIQUE,
      token_hash TEXT NOT NULL UNIQUE,
      idem_key TEXT NOT NULL UNIQUE,
      payload_hash TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('razorpay','request')),
      status TEXT NOT NULL,
      items_json TEXT NOT NULL,
      subtotal INTEGER NOT NULL,
      shipping INTEGER NOT NULL,
      total INTEGER NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT NOT NULL,
      line1 TEXT NOT NULL,
      line2 TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL,
      state TEXT NOT NULL,
      pincode TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      razorpay_order_id TEXT UNIQUE,
      razorpay_payment_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS subscribers (
      email TEXT PRIMARY KEY,
      created_at TEXT NOT NULL
    );
  `);

  // Added for customer accounts: which signed-in customer placed the order (NULL = guest).
  if (!db.prepare('PRAGMA table_info(orders)').all().some((c) => c.name === 'customer_id')) {
    db.exec('ALTER TABLE orders ADD COLUMN customer_id INTEGER');
  }
  db.exec('CREATE INDEX IF NOT EXISTS orders_customer ON orders (customer_id)');
  // Extra private links to an order. When the same order is sent twice (a double tap, a retry on a bad
  // connection) each answer carries its own link, and all of them keep working. Only hashes are stored.
  db.exec(`CREATE TABLE IF NOT EXISTS order_links (
    token_hash TEXT PRIMARY KEY,
    order_id INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS order_links_order ON order_links (order_id)');

  const q = {
    insert: db.prepare(`INSERT INTO orders
      (ref, token_hash, idem_key, payload_hash, mode, status, items_json, subtotal, shipping, total,
       name, email, phone, line1, line2, city, state, pincode, notes, created_at, updated_at, customer_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
    byIdem: db.prepare('SELECT * FROM orders WHERE idem_key = ?'),
    byToken: db.prepare('SELECT * FROM orders WHERE token_hash = ?'),
    byRef: db.prepare('SELECT * FROM orders WHERE ref = ?'),
    byRzp: db.prepare('SELECT * FROM orders WHERE razorpay_order_id = ?'),
    byLink: db.prepare('SELECT o.* FROM order_links l JOIN orders o ON o.id = l.order_id WHERE l.token_hash = ?'),
    addLink: db.prepare('INSERT OR IGNORE INTO order_links (token_hash, order_id, created_at) VALUES (?, ?, ?)'),
    // Keeps the newest 10 extra links per order.
    pruneLinks: db.prepare(`DELETE FROM order_links WHERE order_id = ? AND token_hash NOT IN
      (SELECT token_hash FROM order_links WHERE order_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 10)`),
    // Only set once: a second payment can never be started for the same order.
    setRzp: db.prepare('UPDATE orders SET razorpay_order_id = ?, updated_at = ? WHERE id = ? AND razorpay_order_id IS NULL'),
    rzpOf: db.prepare('SELECT razorpay_order_id FROM orders WHERE id = ?'),
    // Only an order still waiting for payment can become paid - makes it idempotent.
    markPaid: db.prepare(`UPDATE orders SET status = 'paid', razorpay_payment_id = ?, updated_at = ?
      WHERE id = ? AND status = 'pending_payment'`),
    setStatus: db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE ref = ?'),
    list: db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT ?'),
    addSub: db.prepare('INSERT OR IGNORE INTO subscribers (email, created_at) VALUES (?, ?)'),
    subs: db.prepare('SELECT * FROM subscribers ORDER BY created_at DESC'),
  };
  const now = () => new Date().toISOString();

  return {
    insertOrder(o) {
      const t = now();
      q.insert.run(o.ref, o.tokenHash, o.idemKey, o.payloadHash, o.mode, o.status, JSON.stringify(o.lines),
        o.subtotal, o.shipping, o.total, o.details.name, o.details.email, o.details.phone, o.details.line1,
        o.details.line2 || '', o.details.city, o.details.state, o.details.pincode, o.details.notes || '', t, t,
        Number.isInteger(o.customerId) ? o.customerId : null);
      return q.byIdem.get(o.idemKey);
    },
    byIdem: (k) => q.byIdem.get(k),
    byTokenHash: (h) => q.byToken.get(h) || q.byLink.get(h),
    byRef: (r) => q.byRef.get(r),
    byRazorpayOrder: (id) => q.byRzp.get(id),
    /** Adds another private link to an order (the earlier links keep working). */
    addToken: (id, hash) => { q.addLink.run(hash, id, now()); q.pruneLinks.run(id, id); },
    /** Stores the payment-gateway order once. Returns the one that is stored (ours or an earlier one). */
    setRazorpayOrder: (id, rzpId) => { q.setRzp.run(rzpId, now(), id); return q.rzpOf.get(id)?.razorpay_order_id || null; },
    markPaid: (id, paymentId) => q.markPaid.run(paymentId, now(), id).changes > 0,
    setStatus: (ref, status) => q.setStatus.run(status, now(), ref).changes > 0,
    listOrders: (limit = 50) => q.list.all(limit),
    addSubscriber: (email) => { q.addSub.run(email, now()); },
    listSubscribers: () => q.subs.all(),
    /** Raw SQLite handle for the accounts / admin modules. Always use prepared statements. */
    raw: db,
    close: () => db.close(),
  };
}
