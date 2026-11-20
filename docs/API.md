# Bunayi Baby - API reference

The browser talks to the server through a small JSON API. Everything is served from the same address
as the shop (no CORS: other websites cannot call it from a visitor's browser).

**Conventions**

- Requests and responses are JSON (`Content-Type: application/json`), except where noted.
- **Writes** (`POST` / `PUT` / `DELETE`) must come from the shop's own pages: requests whose `Origin`
  (or `Sec-Fetch-Site`) says another website are refused with `403 BAD_ORIGIN`.
- Bodies are size-limited (`413 TOO_LARGE`) and must be JSON (`415`), unless noted otherwise.
- **Errors** always look like this. `message` is safe to show to the customer, and `fields` is present
  only for form errors:

  ```json
  { "error": { "code": "VALIDATION", "message": "Please check the highlighted fields.", "fields": { "email": "Please enter a valid email address." } } }
  ```

  Unexpected problems return `500 SERVER_ERROR` with a generic message; the details go to the server log only.
- **Rate limits** are per internet address. Every `/api/*` request counts toward the general
  `api` limit (600 a minute), except live-visitor pings. Over a limit: `429 RATE_LIMITED` with
  `Retry-After` (seconds).
- Money is in **whole rupees** (integers). Times are ISO 8601 in UTC.

## Shop

| Method and path | What it does | Limit | Notes |
| --- | --- | --- | --- |
| `GET /api/catalog` | Products, collections, store settings, checkout mode, photos | `api` | `ETag` / `304`. Counted products include `stockLeft`. The first page load gets this inlined in the HTML instead. |
| `POST /api/orders` | Places an order | 30 / 10 min | See below |
| `POST /api/orders/lookup` | Finds an order by number + email ("Track an order") | 8 / 15 min | `{ ref, email }`. A wrong number and a wrong email give the same `404`. |
| `GET /api/orders/<token>` | The order page (private link) | 60 / min | `<token>`: 43 characters. Hides phone, street address and full email. |
| `POST /api/payments/razorpay/verify` | Confirms an online payment from the browser | 20 / 10 min | `{ token, razorpay_order_id, razorpay_payment_id, razorpay_signature }`; checked with the Razorpay key secret against the order's own stored Razorpay order id |
| `POST /api/webhooks/razorpay` | Razorpay tells the shop a payment was captured | 300 / min | Raw body; `X-Razorpay-Signature` HMAC with the webhook secret; amount and currency must match the order. Not origin-checked (it comes from Razorpay). |
| `POST /api/newsletter` | Newsletter sign-up | 5 / hour | `{ email }` |

### `POST /api/orders`

```json
{
  "items": [{ "id": "berry-besties", "variantId": "", "qty": 2 }],
  "details": { "name": "Asha Rao", "email": "asha@example.com", "phone": "9876543210", "line1": "12 Lake View Road", "line2": "", "city": "Pune", "state": "Maharashtra", "pincode": "411001", "notes": "" },
  "expectedTotal": 458,
  "idempotencyKey": "6f1c2a5e-...-16 to 64 letters, digits or dashes"
}
```

- The server prices everything itself from the catalogue. `expectedTotal` only detects that the
  customer saw an out-of-date price (`409 PRICE_CHANGED`).
- **Idempotent:** the same `idempotencyKey` with the same bag returns the same order (each answer gets
  its own working order link). The same key with a different bag returns `409 IDEMPOTENCY_MISMATCH`.
- **Stock:** counted products are taken in one all-or-nothing database step. Not enough left:
  `409 OUT_OF_STOCK` with `fields` `{ productId, left }`.
- Other errors:
  - `422 CART_INVALID`: unknown product, sold out, bad quantity, or too many of one item.
  - `422 VALIDATION`: `fields` per form field.
  - `503 CHECKOUT_DISABLED`: prices not final, no payment method, or `PAYMENTS_ENABLED=off`.
  - `502 GATEWAY_ERROR`: Razorpay unreachable; nothing was charged.
- `201` answer: `{ ref, token, status, mode }`, plus `razorpay: { keyId, orderId, amount, currency }`
  when payment is due. `amount` is in paise.

## Customer accounts (`/api/account/*`)

Signed-in requests use the `bb_sid` cookie (`__Host-bb_sid` in production): HttpOnly, SameSite=Lax.
Without a valid session: `401 SIGNED_OUT`. When Google sign-in is not configured: `503 LOGIN_DISABLED`.

| Method and path | What it does | Limit |
| --- | --- | --- |
| `GET /api/account/me` | `{ loginAvailable, googleClientId, customer: { name, email } or null }` | `api` |
| `POST /api/account/login` | `{ credential }` (Google ID token). Verified on the server; sets a new session | 10 / 10 min |
| `POST /api/account/logout` | Ends this session (always succeeds) | `api` |
| `GET /api/account/orders` | Up to 50 of the customer's orders (placed while signed in, or with their Google email) | `api` |
| `GET /api/account/orders/<ref>` | One of their orders (`404` for anyone else's) | `api` |
| `GET` / `PUT` / `DELETE /api/account/address` | Saved delivery details (same rules as checkout) | writes 120 / min |
| `GET` / `PUT /api/account/lists` | Synced bag and wishlist `{ cart, wishlist }` (re-checked against the catalogue) | writes 120 / min |
| `DELETE /api/account/me` | Deletes the account. Body `{ confirm: "DELETE" }`. Orders are kept, unlinked. All sessions end. | 120 / min |
| `POST /api/account/ping` | Live visitors and statistics: `{ visitor, page, source?, leaving? }`. Works without sign-in. Answers `204`. | 1200 / min (not counted in `api`) |

## Admin (`/api/admin/*`)

Every admin request also needs a same-site browser request (`Sec-Fetch-Site`), and gets `X-Robots-Tag: noindex`.
Sign-in is two steps: Google sign-in as `ADMIN_EMAIL`, then an authenticator code. It sets the
`bb_admin` cookie (SameSite=Strict), which lasts 30 minutes from the last action.

**Open (no session needed):**

| Method and path | What it does | Limit |
| --- | --- | --- |
| `GET /api/admin/status` | Is admin sign-in set up? (Names missing settings only to this computer, never in production) | `api` |
| `POST /api/admin/login` | `{ credential }`. Every valid Google account gets the same "enter your code" step, so the admin Gmail cannot be discovered | 10 / 15 min |
| `POST /api/admin/verify-code` | `{ code }`. 5 tries per sign-in; 10 wrong codes in an hour pause sign-in for an hour | 15 / 15 min |
| `POST /api/admin/logout` | Ends the admin session | `api` |

**Everything else needs a full admin session** (checked before the route is even looked up; unknown
routes also answer `401`):

| Method and path | What it does |
| --- | --- |
| `GET /api/admin/me` | Who is signed in |
| `GET /api/admin/orders?status=&q=&page=` | Order list (search by number, name, email, phone) |
| `GET /api/admin/orders/<ref>` | One order in full, including `emails` sent and an `oversold` flag |
| `POST /api/admin/orders/<ref>/status` | `{ status, from }`. Only allowed changes (never "un-paying"). `delivered` sends the invoice email; `cancelled` puts stock back |
| `GET /api/admin/catalog` | The catalogue file for editing, with its `version` and `stock` counts |
| `PUT /api/admin/store` | Store settings `{ version, store }` |
| `PUT /api/admin/custom-reviews` | `{ version, reviews: [{ name, text, piece? }] }` |
| `POST /api/admin/products` | Adds a product `{ version, product }` |
| `PUT` / `DELETE /api/admin/products/<id>` | Edits or removes a product (`{ version, product }` / `{ version }`) |
| `PUT /api/admin/products/<id>/stock` | `{ qty }`: a whole number, or `null` = not counted |
| `GET` / `POST /api/admin/products/<id>/photos` | Lists photos / uploads one (raw image body: JPEG, PNG, WebP or AVIF, up to 15 MB, checked by content) |
| `POST /api/admin/products/<id>/photos/order` | `{ order: [slug, ...] }` |
| `DELETE /api/admin/products/<id>/photos/<slug>` | Deletes one photo |
| `GET /api/admin/subscribers` and `/api/admin/subscribers.csv` | Newsletter list (the CSV neutralises spreadsheet formulas) |
| `GET /api/admin/activity?who=admin\|customers\|all` | Audit log and customer sign-ins |
| `GET /api/admin/insights?days=7\|30\|90\|365\|0` | Dashboard: sales, customers, products, places, and `traffic` (visitor totals) |
| `GET /api/admin/health` | Site health: database, backups, emails, recent errors (never secrets) |
| `GET /api/admin/live` | Who is on the shop right now (does not count as admin activity) |

Catalogue writes use **optimistic versioning**: a stale `version` gets `409 CONFLICT`. Every save is
validated, written atomically, and the previous file is backed up.

## Other addresses

| Path | What it is |
| --- | --- |
| `GET /healthz` | For uptime monitors: `200 ok` when the database answers, `503 unhealthy` otherwise |
| `GET /sitemap.xml` | All public pages and products (needs `PUBLIC_ORIGIN`, otherwise `404`) |
| `GET /robots.txt` | Keeps search engines out of private pages, and points to the sitemap |
| `/admin` | The admin page (no caching, `noindex`) |
| Shop pages (`/`, `/shop`, `/product/<id>`, ...) | One HTML page with that page's title, description and canonical link; unknown pages answer `404` |
