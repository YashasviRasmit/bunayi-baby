import { DatabaseSync } from 'node:sqlite';

export const ORDER_STATUSES = ['pending_payment', 'requested', 'paid', 'confirmed', 'shipped', 'delivered', 'cancelled'];

/** Tiny data layer. Every query is parameterised - no string-built SQL anywhere. */
export function openDb(file) {
  const db = new DatabaseSync(file);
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

  const q = {
    insert: db.prepare(`INSERT INTO orders
      (ref, token_hash, idem_key, payload_hash, mode, status, items_json, subtotal, shipping, total,
       name, email, phone, line1, line2, city, state, pincode, notes, created_at, updated_at, customer_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
    byIdem: db.prepare('SELECT * FROM orders WHERE idem_key = ?'),
    byToken: db.prepare('SELECT * FROM orders WHERE token_hash = ?'),
    byRef: db.prepare('SELECT * FROM orders WHERE ref = ?'),
    byRzp: db.prepare('SELECT * FROM orders WHERE razorpay_order_id = ?'),
    setToken: db.prepare('UPDATE orders SET token_hash = ?, updated_at = ? WHERE id = ?'),
    setRzp: db.prepare('UPDATE orders SET razorpay_order_id = ?, updated_at = ? WHERE id = ?'),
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
    byTokenHash: (h) => q.byToken.get(h),
    byRef: (r) => q.byRef.get(r),
    byRazorpayOrder: (id) => q.byRzp.get(id),
    setToken: (id, hash) => { q.setToken.run(hash, now(), id); },
    setRazorpayOrder: (id, rzpId) => { q.setRzp.run(rzpId, now(), id); },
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
