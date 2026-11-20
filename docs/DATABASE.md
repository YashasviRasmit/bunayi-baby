# Bunayi Baby - database

All shop data lives in **one SQLite file**, `data/bunayi.db` (or `<DATA_DIR>/bunayi.db`). The site
opens it through Node's built-in `node:sqlite`. Nothing else connects to it over a network.

What is **not** in the database:

| What | Where |
| --- | --- |
| Products, prices and store settings | `data/catalog.json`, so the owner can edit them by hand. Every admin save is validated, written atomically, and the previous version is kept in `data/catalog-backups/` (newest 20). |
| Photos | Files in `photos/` (originals) and `public/images/` (WebP copies) |
| Secrets | `.env` |
| Rate limits, live visitors, the admin code pause | Memory, or Redis when `REDIS_URL` is set |

## How the database is used

- **Parameterised queries only.** Every statement is prepared once, and values are passed separately
  (`?`), never pasted into SQL.
- **Tables are created on start-up** (`CREATE TABLE IF NOT EXISTS`) by the module that owns them, so a new
  install needs no setup step. New columns are added with `ALTER TABLE ... ADD COLUMN` when missing.
  **Changes only ever add things**, so an older version of the code can still run on a newer database
  (see "Rolling back" in [OPERATIONS.md](OPERATIONS.md)).
- **Connection settings** (`server/lib/db.js`):
  - `secure_delete = ON`: deleted rows are overwritten with zeros in the file, not just hidden.
  - `busy_timeout = 5000`: wait up to 5 s if `npm run orders` or a backup is writing.
  - `foreign_keys = ON`.
- **All-or-nothing steps** (transactions) where two things must happen together:
  - placing an order and taking its stock;
  - releasing stock;
  - deleting an account;
  - saving visitor counts.
- **Secrets are never stored in plain text.** Sessions and private order links store only a SHA-256
  hash of their random token. There are no passwords.
- Times are ISO 8601 text in UTC, except `sessions`, which uses milliseconds since 1970. Money is whole rupees.

## Tables

### `orders` (owner: `server/lib/db.js`)
One row per order.

| Column | Meaning |
| --- | --- |
| `id` | Internal number |
| `ref` | Order number shown to people, e.g. `BB-7KQ2M9XA` (unique) |
| `token_hash` | SHA-256 of the private order-page link (unique) |
| `idem_key`, `payload_hash` | Duplicate protection: the same submission (key + same bag) never creates a second order |
| `mode` | `razorpay` (online payment) or `request` (order request, paid offline) |
| `status` | `pending_payment`, `requested`, `paid`, `confirmed`, `shipped`, `delivered`, `cancelled` |
| `items_json` | The priced lines at the time of ordering (name, colour, quantity, unit price, line total) |
| `subtotal`, `shipping`, `total` | Rupees, computed by the server |
| `name`, `email`, `phone`, `line1`, `line2`, `city`, `state`, `pincode`, `notes` | Delivery details |
| `razorpay_order_id` (unique), `razorpay_payment_id` | Payment references. The Razorpay order is set once only. |
| `customer_id` | The signed-in customer who ordered (NULL for guests and deleted accounts) |
| `stock_held` | `0` holds no stock, `1` holds its items, `2` paid after its hold ran out and an item was gone (the owner must act) |
| `created_at`, `updated_at` | |

Indexes: `customer_id`, `email`.

### `order_links` (owner: `server/lib/db.js`)
Extra private links to the same order: a retry or double tap gets its own link, and every link keeps
working. Columns: `token_hash` (key), `order_id`, `created_at`. The newest 10 per order are kept.

### `subscribers` (owner: `server/lib/db.js`)
Newsletter sign-ups: `email` (key), `created_at`.

### `stock` (owner: `server/lib/stock.js`)
How many of a product can still be ordered: `product_id` (key), `qty` (never below 0), `updated_at`.
A product **without** a row is not counted (made to order). Counts are per product, not per colour.

### `email_outbox` (owner: `server/lib/mail.js`)
Order emails waiting to be sent, or already sent. `UNIQUE (order_id, kind)` means each order gets each
email at most once.

| Column | Meaning |
| --- | --- |
| `order_id`, `kind` | `confirmation` or `invoice` |
| `attempts`, `next_at`, `last_error` | Retries with growing waits (1 min to 12 h). It gives up after 6 attempts. |
| `sent_at` | When it was delivered (NULL = not yet) |

### `sessions` (owner: `server/lib/auth.js`)
Sign-in sessions for customers and the admin.

| Column | Meaning |
| --- | --- |
| `token_hash` | SHA-256 of the cookie's random token (key). The token itself is never stored. |
| `kind` | `customer` or `admin` |
| `subject` | Customer id, or the admin's email |
| `data_json` | Admin sign-in step and tries; nothing for customers |
| `created_at`, `expires_at`, `idle_expires_at` | Customers: 30 days in total, 14 days idle. Admin: 30 minutes idle. |

Index: `(kind, subject)`, used to end every session of one person (sign out everywhere, account deletion).

### `customers` (owner: `server/routes/account.js`)
Customers who signed in with Google.

| Column | Meaning |
| --- | --- |
| `google_sub` | Google's permanent account id (unique) |
| `email`, `name` | From Google |
| `addr_*` | Saved delivery details (optional) |
| `created_at`, `last_login_at` | |

Index: `email` (orders placed as a guest with the same email are shown to the customer).

### `customer_lists` (owner: `server/routes/account.js`)
Bag and wishlist synced across devices: `customer_id` (key), `cart_json`, `wishlist_json`, `updated_at`.
Re-checked against the catalogue whenever they are read.

### `customer_activity` (owner: `server/routes/account.js`)
Customer sign-in log for the admin Activity tab: `at`, `event` (`sign_in`, `sign_in_failed`,
`sign_out`), `customer_id`, `ip`, `reason`. Only the newest 10,000 rows are kept.

### `admin_state` (owner: `server/routes/admin.js`)
Key/value rows: the admin's pinned Google account id, and the last authenticator time-step used (so a
code can never be used twice).

### `admin_audit` (owner: `server/routes/admin.js`)
Everything done on the admin page: sign-ins and failures, status changes, edits, stock changes, photo
uploads, CSV downloads. Columns: `at`, `event`, `actor` (masked email), `ip`, `detail` (JSON). Only
the newest 5,000 rows are kept.

### `traffic_days`, `traffic_pages`, `traffic_sources` (owner: `server/lib/analytics.js`)
Visitor statistics as **daily totals only**: visitors per day, views per page per day, and visits per
referring site per day. No visitor id, address or customer is stored. Kept for 400 days.

## Deleting a customer's account

`DELETE /api/account/me` runs one transaction that:
1. unlinks their orders (`customer_id` set to NULL; orders are the shop's sales records);
2. deletes their `customer_lists` and `customer_activity` rows, then the `customers` row;
3. ends every `sessions` row they have.

With `secure_delete` on, the deleted data is overwritten in the file at once. A test proves this by
reading the raw file. Older **backups** still contain the account until they are rotated out (14 by default).

## Backups and restoring

See [OPERATIONS.md](OPERATIONS.md). In short:
- `npm run backup` (also automatic, every 24 hours) writes a consistent copy with `VACUUM INTO`, from a
  read-only connection, and checks it with `PRAGMA integrity_check`.
- To restore, stop the site and copy a backup over `data/bunayi.db`.

## Looking inside

`npm run orders` lists orders, `npm run orders show BB-XXXXXXXX` shows one, and `npm run orders subscribers`
lists newsletter sign-ups. To explore a **copy** of the database (never the live file), open a backup with
any SQLite viewer, such as "DB Browser for SQLite".
