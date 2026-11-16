# Bunayi Baby

<!-- After pushing to GitHub, replace OWNER/REPO below with your account and repository name, then delete this line.
[![Tests](https://github.com/OWNER/REPO/actions/workflows/test.yml/badge.svg)](https://github.com/OWNER/REPO/actions/workflows/test.yml)
-->

A full-stack e-commerce site for a small handmade-crochet business, built **without a framework**:
a vanilla-JavaScript single-page storefront, a hand-written Node.js HTTP server and SQLite.
It has four runtime dependencies (`esbuild`, `sharp`, `qrcode` and the official Redis client
`@redis/client`), 71 automated tests, and security and speed designed in from the start.

**Highlights**

- Storefront with category pages, search, bag, wishlist, checkout and order tracking
- Razorpay payments, verified on the server by HMAC signature (browser callback **and** webhook)
- "Sign in with Google" for customers: order history, saved address, bag and wishlist synced across devices
- Owner-only admin page behind Google sign-in **plus** an authenticator-app code (TOTP), with an audit log
- Admin dashboard: sales, customers, best sellers, live visitors; product, price and photo management
- Photo pipeline: originals dropped in a folder become responsive WebP images automatically
- Per-IP rate limits kept in Redis when configured (shared between server processes, kept across
  restarts), with automatic fallback to in-memory counting if Redis is unreachable

---

## Contents

- [Architecture](#architecture)
- [Run it locally](#run-it-locally)
- [Testing](#testing)
- [Security design](#security-design)
- [Performance](#performance)
- [Trade-offs](#trade-offs)
- [Limits and what would change at scale](#limits-and-what-would-change-at-scale)
- [Project layout](#project-layout)

---

## Architecture

```mermaid
flowchart LR
  subgraph B["Browser"]
    SPA["Storefront SPA<br/>public/js<br/>router, pages, bag, checkout"]
    ADM["Admin app<br/>public/admin"]
  end

  RULES["public/js/shared/rules.js<br/>validation + pricing<br/>(used by both sides)"]

  subgraph S["Node.js server - one process"]
    FD["server/server.js<br/>security headers + CSP, rate limits,<br/>origin checks, static files, core API"]
    ACC["routes/account.js<br/>customer sign-in, orders,<br/>address, synced bag"]
    AD["routes/admin*.js<br/>Google + TOTP sign-in, orders,<br/>catalogue, photos, dashboard"]
    LIB["server/lib<br/>auth, db, catalog, razorpay,<br/>images, assets, presence,<br/>ratelimit + redis"]
  end

  subgraph D["Local disk"]
    CAT[("data/catalog.json<br/>products + settings")]
    DB[("data/bunayi.db<br/>SQLite")]
    PH["photos/ to public/images<br/>WebP, 3 sizes"]
  end

  RD[("Redis - optional<br/>rate-limit counters")]
  G["Google<br/>Identity Services + public keys"]
  R["Razorpay<br/>Orders API, Checkout, webhooks"]

  SPA -- "HTTPS, JSON" --> FD
  ADM -- "HTTPS, JSON" --> FD
  FD --> ACC
  FD --> AD
  FD --> LIB
  ACC --> LIB
  AD --> LIB
  SPA -. imports .-> RULES
  FD -. imports .-> RULES
  LIB --> CAT
  LIB --> DB
  LIB --> PH
  LIB -.->|"rate-limit counters"| RD
  LIB -- "verify ID token" --> G
  LIB -- "create order" --> R
  SPA -- "payment window" --> R
  R -- "signed webhook" --> FD
```

**How a request flows.** Every request enters [`server/server.js`](../server/server.js), which sets
the security headers, applies a per-IP rate limit (counted in Redis when `REDIS_URL` is set, otherwise
in the process's memory, which is also the fallback whenever Redis is unreachable), rejects cross-site
writes, and then either serves a static file, returns the app shell, or routes the API call. Customer and admin features live in
separate modules ([`routes/account.js`](../server/routes/account.js),
[`routes/admin.js`](../server/routes/admin.js)) that receive a frozen context object (database,
session store, helpers) rather than importing global state.

**The app shell.** The browser loads one HTML page. The server injects the current catalogue into it as
inert JSON, plus a preload hint for the main photo, so the first screen draws without a second request.
After that, [`app.js`](../public/js/app.js) routes on the URL and redraws pages without reloading.

**One set of rules on both sides.** [`rules.js`](../public/js/shared/rules.js) (field validation,
pricing, shipping) is imported by the browser *and* the server. The browser uses it to show errors
early; the server uses it as the authority.

### Checkout and payment

```mermaid
sequenceDiagram
  autonumber
  participant C as Browser (checkout.js)
  participant S as server.js
  participant DB as SQLite
  participant R as Razorpay

  C->>S: POST /api/orders (items, details, expectedTotal, idempotencyKey)
  S->>S: Re-price from catalog.json with rules.js
  alt total differs from what the customer saw
    S-->>C: 409 PRICE_CHANGED
  end
  S->>DB: Insert order, or reuse it for the same idempotency key
  S->>R: Create Razorpay order for the server's total
  S-->>C: Order ref, secret order-link token, Razorpay order id
  C->>R: Customer pays in the Razorpay window
  R-->>C: Payment id + signature
  C->>S: POST /api/payments/razorpay/verify
  S->>S: HMAC check against the order id stored on the server
  S->>DB: pending_payment to paid (only once)
  R-)S: Webhook payment.captured (HMAC + amount + currency check)
```

Prices sent by the browser are ignored: the server recomputes the total and only uses the browser's
`expectedTotal` to notice that a customer saw an outdated price. Marking an order paid is a single
conditional `UPDATE ... WHERE status = 'pending_payment'`, so the browser callback and the webhook
can both arrive without double-counting.

---

## Run it locally

**Requires** Node.js 22.13 or newer (for the built-in `node:sqlite` module).

```bash
npm install
cp .env.example .env
npm start
```

Open http://localhost:3000. On first start the server bundles and minifies the front end and converts
any photos in `photos/` to WebP, then starts listening.

Out of the box the shop is browsable but **ordering is off**: the catalogue ships with
`"pricesFinal": false`, so the server refuses every order until real prices are set. Optional features
switch on as their settings are added to `.env`:

| Feature | Settings in `.env` |
| --- | --- |
| Online payment | `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` (use `rzp_test_...` keys) |
| Orders without online payment | `ALLOW_ORDER_REQUESTS=true` |
| Customer sign-in | `GOOGLE_CLIENT_ID` (a Google OAuth "Web application" client) |
| Admin page `/admin` | `GOOGLE_CLIENT_ID`, `ADMIN_EMAIL`, and `ADMIN_TOTP_SECRET` (created by `npm run admin-setup`) |
| Shared rate limits | `REDIS_URL` (Redis 7+, e.g. `redis://localhost:6379`; `rediss://` for an encrypted remote one) |
| Going live | `NODE_ENV=production`, `HOST=0.0.0.0`, `PUBLIC_ORIGIN=https://...`, `TRUST_PROXY=true` behind a proxy |

Other commands:

| Command | What it does |
| --- | --- |
| `npm test` | Runs the 71 automated tests (2 of them need a Redis, see below; 1 checks Linux file permissions) |
| `npm run dev` | Restarts the server when server files change |
| `npm run orders` | Lists orders; `orders show BB-XXXXXXXX`, `orders set BB-XXXXXXXX shipped` |
| `npm run admin-setup` | Creates the authenticator secret and shows a QR code in the terminal |
| `npm run backup` | Safe snapshot of the database (`VACUUM INTO` from a read-only connection, then `PRAGMA integrity_check`) plus the catalogue, with rotation; `--to <folder>`, `--keep <n>` |

The shop owner's step-by-step guide (photos, prices, payments, admin setup, go-live checklist) is in the
main [README.md](../README.md).

---

## Testing

```bash
npm test
```

71 tests in 8 files, using Node's built-in test runner (`node:test`) and no test framework. Each test
starts a **real HTTP server on a random port** with its own temporary data folder, database and
photos folder, so tests never touch real data and can run in any order.

Two tests need a real Redis and run only when `TEST_REDIS_URL` is set (they are reported as skipped
otherwise). With it set, every test server also keeps its rate limits in that Redis, each under its
own random key prefix, so the whole suite doubles as an integration test of the Redis path:

```bash
TEST_REDIS_URL=redis://localhost:6379 npm test
```

| File | Covers |
| --- | --- |
| [`server.test.js`](../test/server.test.js) | Security headers, path traversal, price tampering, idempotent orders, order-lookup rate limits, Razorpay signatures and webhooks, photo conversion |
| [`auth.test.js`](../test/auth.test.js) | Google ID-token checks (signature, issuer, audience, expiry, replay), sessions, cookies |
| [`account.test.js`](../test/account.test.js) | Customer sign-in, session rotation, order history scoping, saved address, bag sync |
| [`admin.test.js`](../test/admin.test.js) | Two-step admin sign-in, TOTP replay and lockout, every data route refusing anonymous access, catalogue editing, photo uploads, CSV formula injection |
| [`dashboard.test.js`](../test/dashboard.test.js) | Dashboard numbers, live visitors, activity log |
| [`hardening.test.js`](../test/hardening.test.js) | Start-up safety check, rate-limiter memory cap, only real IP addresses accepted from `X-Forwarded-For` |
| [`backup.test.js`](../test/backup.test.js) | Backups made while the database is open, the live file left unchanged, health-checked copies, rotation that never touches other files, backup files readable only by the shop account (Linux), clear errors, the command run end to end |
| [`redis.test.js`](../test/redis.test.js) | Redis rate limiter: the exact transaction sent, fallback to memory when Redis is missing, failing, slow or answering nonsense, a server with unreachable Redis still limiting, every `limit()` call awaited; with a real Redis: key expiry, two servers sharing one limit, limits surviving a restart |

Google sign-in is tested with a **fake Google**: the test helper generates its own RSA key pair, hands
the server its public half as "Google's" key set and signs ID tokens with the private half, so forged, expired, wrong-audience and replayed tokens can all
be produced. Authenticator codes are generated from the RFC 6238 algorithm, which is checked against the
RFC's own test vector.

GitHub Actions ([`.github/workflows/test.yml`](workflows/test.yml)) runs the suite on every push and
pull request on Linux (Node 22.13, the minimum, plus 22.x and 24.x) and Windows, after a syntax check
of every browser file and a dependency audit. A second job starts a real Redis 7 service and runs the
whole suite again with `TEST_REDIS_URL` set.

---

## Security design

| Threat | Defence |
| --- | --- |
| Paying less by editing the page | Totals recomputed on the server from the catalogue; mismatch returns `409` |
| Faked "payment succeeded" | Razorpay HMAC verified against the **server's** stored order id; webhook HMAC + amount + currency check |
| Duplicate orders from retries | Idempotency key per checkout attempt, with a payload hash so a changed bag cannot reuse it |
| Cross-site scripting | All markup built through an escaping `html` tagged template; admin UI uses `textContent` only; strict Content-Security-Policy with no inline scripts (the one inline stylesheet is allowed by its SHA-256 hash) |
| Cross-site request forgery | `Origin` / `Sec-Fetch-Site` checks on every write from a browser (the Razorpay webhook is authenticated by its HMAC instead); `SameSite` cookies (`Strict` for admin) |
| Stolen database copy | Sessions and order links stored only as SHA-256 hashes of 256-bit random tokens |
| Forged Google sign-in | ID token checked on the server: RS256 signature against Google's published keys, issuer, audience, expiry, issued within 10 minutes, verified email |
| Admin account takeover | Google account pinned at first sign-in **and** a TOTP code; each code usable once; 5 tries per attempt; a 1-hour pause after 10 wrong codes; 30-minute idle and 8-hour absolute session limits; audit log |
| Guessing order numbers or codes | Per-IP rate limits on every endpoint (shared through Redis when configured, so a second server does not double the allowance); generic error messages that never say which part was wrong |
| Malicious uploads | Image type detected from the file's bytes, then fully decoded by `sharp`; size and pixel limits; the server builds every file name |
| Path traversal | Static files served only from `public/`, only known extensions, no dot-files or `..` |
| SQL injection | Prepared statements only |
| Going live with weak settings | The server refuses to start when reachable from other machines without `NODE_ENV=production` and an `https://` origin |

`npm audit` reported 0 known vulnerabilities in the dependencies at the time of writing.

---

## Performance

- **Images:** originals become WebP at 1200, 800 and 480 px with `srcset`, so phones download the
  small size. A 1.3 MB PNG product photo became 33 KB at full size and 9 KB for phones.
- **Code:** esbuild bundles the 9 storefront modules into one minified file (128 KB of source to 86 KB).
  The stylesheet is inlined into the page, removing a render-blocking request.
- **Transfer:** Brotli (or gzip) compression for every text response, cached after the first request.
- **Caching:** bundle file names contain a hash of their contents, so they can be cached for a year
  and still update instantly when the code changes. Photos use a `?v=` version tag the same way.
- **Loading order:** photos below the first screen load lazily; Google's sign-in script loads only
  where a sign-in button is shown, and Razorpay's only at the moment of payment.
- **Fonts:** self-hosted and trimmed to the characters the site uses.

Measured with Lighthouse on this machine (simulated mid-range phone on slow 4G, stand-in photos):
performance 95 to 98, largest contentful paint 1.8 to 2.3 s on the home, shop, product and checkout pages.

---

## Trade-offs

| Decision | Why | What it costs |
| --- | --- | --- |
| **No front-end framework** (vanilla JS + an escaping template tag) | Small download (86 KB of code), no build-tool lock-in, every line is inspectable | Routing, rendering and state handling written by hand; less familiar to developers who know React |
| **No server framework** (plain `node:http`) | Full control of headers, body limits, timeouts and error handling; three runtime dependencies | More code for things like routing and body parsing; no plugin ecosystem |
| **SQLite** via the built-in `node:sqlite` | Zero setup, one file to back up, fast for a small shop | One writer at a time and one machine; `node:sqlite` is still marked experimental by Node.js |
| **Catalogue as a JSON file** rather than database tables | The owner can edit it by hand; easy to back up and diff | Writes need care: done with validation, optimistic version checks, atomic rename and automatic backups |
| **Single-page app with a server-filled shell** | Instant page changes; the first screen draws from inlined data | Every URL returns the same HTML, so link previews and search engines see generic page titles |
| **Rate limits in Redis, optional, with memory fallback** | Counters survive restarts and are shared between processes; one atomic `MULTI` per request; a Redis outage only downgrades limits to per-process instead of taking the site down or letting requests hang (250 ms timeout, no offline queue) | One more service to run in production; during an outage each process counts on its own, so the effective limit briefly multiplies by the number of processes |
| **Live visitors in memory** | No extra service; the data is only useful for about a minute anyway | Resets on restart; with several processes each one sees only its own visitors |
| **Bundling at server start-up** instead of a separate build step | One command (`npm start`) runs everything, so day-to-day running stays simple for a non-technical shop owner | Start-up takes a moment longer; front-end edits need a restart |
| **Google sign-in only** (no passwords) | No passwords to store, hash or reset | Customers without a Google account must check out as guests (guest checkout is always available) |
| **TOTP for the admin second factor** | Works with any authenticator app, no extra service | Phishable in theory, unlike passkeys / WebAuthn |
| **No TypeScript** | No compile step; runs as written | Type errors are caught by tests and reviews rather than the compiler |

---

## Limits and what would change at scale

The design targets a small shop on a single server. Moving to many servers or heavy traffic would mean:

1. **Database:** move from SQLite to PostgreSQL so several server processes can write at once.
2. **Shared state:** rate limits already go through Redis when `REDIS_URL` is set; live-visitor counts
   (and possibly sessions) would move there too.
3. **Background jobs:** send emails and notifications from a queue with retries, instead of in the request.
4. **Images:** serve photos from object storage through a CDN.
5. **SEO and link previews:** render page titles, descriptions and Open Graph tags on the server for each
   URL, and generate a `sitemap.xml`.
6. **Operations:** automated database backups, error monitoring and uptime alerts.

---

## Project layout

```
public/              everything the browser downloads
  index.html         app shell (the server fills in data and bundle names)
  js/                storefront: app.js (router), views.js (pages), ui.js (shared parts),
                     lib.js (escaping, API client, bag state), checkout.js, account.js, presence.js
  js/shared/rules.js validation + pricing, imported by the browser AND the server
  css/styles.css     design system
  admin/             the separate admin app
  dist/              generated minified bundles (not committed)
server/
  server.js          HTTP server, security headers, static files, core API
  lib/               config, db, catalog, auth, razorpay, ratelimit + redis, images, assets, presence
  routes/            account.js, admin.js, admin-catalog.js, admin-photos.js, admin-totp.js, admin-insights.js
  tools/             command-line tools (orders, admin setup)
data/catalog.json    products, prices and shop settings
photos/              original product photos (kept locally, not in the repository; converted into public/images/)
test/                71 tests + shared helpers (temporary servers, fake Google, TOTP, Redis prefixes)
docs/                technical report: decisions, challenges, roadmap
```

More detail: the [technical report](../docs/TECH_STACK_AND_DECISIONS.md) covers every decision and the
roadmap, and the owner's guide is in [README.md](../README.md).
