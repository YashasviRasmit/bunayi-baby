// Stock counts, and the answer to "two people buy the last item".
//
// A product with a row in `stock` is counted: `qty` is how many can still be ordered. A product
// without a row is not counted (made to order) and only its "in stock" switch applies.
//
// Placing an order takes its items out of stock inside ONE database transaction:
//     UPDATE stock SET qty = qty - :n WHERE product_id = :id AND qty >= :n
// Only one of two competing orders can make that statement change a row, so the last item can never
// be sold twice. If any line fails, the whole transaction is rolled back and nothing is taken.
//
// `orders.stock_held` records what an order is doing to the counts:
//     0 = holds nothing (not counted, cancelled, or its unpaid hold ran out)
//     1 = its items are out of stock for everyone else
//     2 = it was paid after its hold ran out and the items were gone by then (the owner must act)
// An unpaid online order keeps its hold for `holdMinutes`; after that the items go back on sale.

export const OVERSOLD = 2;

export class OutOfStockError extends Error {
  constructor(productId, left, wanted) {
    super(`Not enough stock for ${productId}`);
    this.productId = productId; this.left = left; this.wanted = wanted;
  }
}

/** [{ id, qty }, ...] (one entry per colour) -> Map(productId -> total qty). */
function perProduct(lines) {
  const need = new Map();
  for (const l of lines) need.set(l.id, (need.get(l.id) || 0) + l.qty);
  return need;
}

export function createStock(raw, { holdMinutes = 15, log = console, now = () => Date.now() } = {}) {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS stock (
      product_id TEXT PRIMARY KEY,
      qty INTEGER NOT NULL CHECK (qty >= 0),
      updated_at TEXT NOT NULL
    );
  `);
  if (!raw.prepare('PRAGMA table_info(orders)').all().some((c) => c.name === 'stock_held')) {
    raw.exec('ALTER TABLE orders ADD COLUMN stock_held INTEGER NOT NULL DEFAULT 0');
  }

  const q = {
    all: raw.prepare('SELECT product_id, qty FROM stock'),
    one: raw.prepare('SELECT qty FROM stock WHERE product_id = ?'),
    take: raw.prepare('UPDATE stock SET qty = qty - ?, updated_at = ? WHERE product_id = ? AND qty >= ?'),
    giveBack: raw.prepare('UPDATE stock SET qty = qty + ?, updated_at = ? WHERE product_id = ?'),
    set: raw.prepare(`INSERT INTO stock (product_id, qty, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (product_id) DO UPDATE SET qty = excluded.qty, updated_at = excluded.updated_at`),
    remove: raw.prepare('DELETE FROM stock WHERE product_id = ?'),
    order: raw.prepare('SELECT id, ref, items_json, stock_held FROM orders WHERE id = ?'),
    setHeld: raw.prepare('UPDATE orders SET stock_held = ? WHERE id = ? AND stock_held = ?'),
    expired: raw.prepare("SELECT id FROM orders WHERE status = 'pending_payment' AND stock_held = 1 AND created_at < ?"),
  };
  const stamp = () => new Date(now()).toISOString();

  /** Runs `fn` as one all-or-nothing transaction. IMMEDIATE = take the write lock before reading. */
  function transaction(fn) {
    raw.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      raw.exec('COMMIT');
      return result;
    } catch (err) {
      try { raw.exec('ROLLBACK'); } catch { /* nothing to undo */ }
      throw err;
    }
  }

  /** Takes every counted product in `lines` out of stock, or throws OutOfStockError. Call inside a transaction. */
  function takeAll(lines) {
    let counted = 0;
    for (const [id, qty] of perProduct(lines)) {
      const row = q.one.get(id);
      if (!row) continue; // not counted
      if (q.take.run(qty, stamp(), id, qty).changes !== 1) throw new OutOfStockError(id, row.qty, qty);
      counted += 1;
    }
    return counted;
  }

  /**
   * Places an order: takes its items out of stock and saves the order together, or does neither.
   * `insert()` must save the order and return its row (or throw). Throws OutOfStockError when an
   * item ran out.
   */
  function reserve(lines, insert) {
    releaseExpired();
    return transaction(() => {
      const counted = takeAll(lines);
      const order = insert();
      if (counted) q.setHeld.run(1, order.id, 0);
      return order;
    });
  }

  /** Puts an order's items back on sale (a cancelled order, or an unpaid hold that ran out). */
  function release(orderId) {
    return transaction(() => {
      const o = q.order.get(orderId);
      if (!o || o.stock_held !== 1) return false;
      q.setHeld.run(0, o.id, 1);
      // A product whose count was removed meanwhile simply has no row to update.
      for (const [id, qty] of perProduct(JSON.parse(o.items_json))) q.giveBack.run(qty, stamp(), id);
      return true;
    });
  }

  /** Unpaid online orders older than `holdMinutes` give their items back. Safe to call often. */
  function releaseExpired() {
    const cutoff = new Date(now() - holdMinutes * 60_000).toISOString();
    let n = 0;
    for (const { id } of q.expired.all(cutoff)) if (release(id)) n += 1;
    if (n) log.info(`[stock] ${n} unpaid order(s) gave their items back after ${holdMinutes} minutes`);
    return n;
  }

  /**
   * Called when an order has just been paid. If its hold had already run out, take the items again;
   * if someone else bought them meanwhile the order is marked OVERSOLD so the owner can sort it out
   * (the customer has paid, so the order itself must stay).
   * Returns 'held' | 'retaken' | 'oversold'.
   */
  function confirmPaid(orderId) {
    return transaction(() => {
      const o = q.order.get(orderId);
      if (!o || o.stock_held !== 0) return 'held';
      const lines = JSON.parse(o.items_json);
      const tracked = [...perProduct(lines)].filter(([id]) => q.one.get(id));
      if (!tracked.length) return 'held';
      const short = tracked.find(([id, qty]) => q.one.get(id).qty < qty);
      if (short) {
        q.setHeld.run(OVERSOLD, o.id, 0);
        log.warn(`[stock] ${o.ref} was paid after its hold ran out and "${short[0]}" is no longer in stock - contact the customer`);
        return 'oversold';
      }
      takeAll(lines);
      q.setHeld.run(1, o.id, 0);
      return 'retaken';
    });
  }

  let sweptAt = 0;
  /** Map(productId -> qty still available) for counted products only. */
  function all() {
    if (now() - sweptAt > 30_000) { sweptAt = now(); try { releaseExpired(); } catch (err) { log.error(`[stock] ${err.message}`); } }
    return new Map(q.all.all().map((r) => [r.product_id, r.qty]));
  }

  return {
    all,
    get: (id) => q.one.get(id)?.qty ?? null,
    /** Owner sets how many are available now. `null` = stop counting this product. */
    set(id, qty) {
      if (qty === null) { q.remove.run(id); return null; }
      if (!Number.isInteger(qty) || qty < 0 || qty > 100000) throw new RangeError('Stock must be a whole number from 0 to 1,00,000.');
      q.set.run(id, qty, stamp());
      return qty;
    },
    reserve, release, releaseExpired, confirmPaid, holdMinutes,
  };
}
