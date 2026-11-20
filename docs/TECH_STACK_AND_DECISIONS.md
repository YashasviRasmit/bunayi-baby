# Bunayi Baby: Tech Stack, Architecture and Decisions

*Written 12 November 2026 from the code as it stands. All 43 automated tests pass (`npm test`).
Version numbers come from `package.json` and `package-lock.json`.*

*Updated 13-14 November 2026: after a security review, the protections table in section 5 now includes
the start-up safety check, the hourly pause on wrong admin codes, the quieter admin status reply and
the rate limiter's size cap. Rate limits can also be kept in Redis (optional; see the GitHub README).
91 automated tests: 88 run on Windows; 2 more need a Redis and 1 checks Linux file permissions, and all of them run in the automatic GitHub test run. Browser tests (Playwright, Chromium / Firefox / WebKit) and an accessibility scan run in their own GitHub job.*

---

## 1. Summary for the owner

**What the site is made of, in plain words**

- **One small program runs the whole shop.** It is written in JavaScript and runs on **Node.js**
  (a free program that runs JavaScript on a server). The same program shows the shop, takes
  orders, signs customers in and runs your private admin page. Nothing else needs to be installed
  except Node.js and three helper packages.
- **Your products, prices and shop settings live in one file**, `data/catalog.json`. You can edit it
  by hand or from the admin page. The shop picks up changes within about 2 seconds.
- **Orders, customer accounts and sign-ins are stored in one database file**, `data/bunayi.db`.
  It uses SQLite, a database that is just a file and is built into Node.js. This file holds
  customer names, phone numbers and addresses, so it must be kept private and backed up.
- **Photos:** drop your original photos into the `photos/` folder (or upload them in the admin
  page). The site makes small, fast WebP copies in three sizes and removes hidden data such as
  GPS location.
- **Payments:** either **Razorpay** (online payment) or **order requests** (no online payment; you
  contact the customer). Neither is switched on yet. **Nobody can order at all** until you mark the
  prices as final.
- **Sign-in:** customers and you use **"Sign in with Google"**. Your admin page also needs a
  6-digit code from an authenticator app on your phone.
- **Today it runs only on your own computer.** It has not been put on the internet yet, and real
  Google sign-in and real Razorpay payments have **not been tested yet**.

**The 5 most important things still to do**

1. **Add real photos and real prices**, then set `"pricesFinal": true` in `data/catalog.json`.
   Every product is a placeholder Rs 199, shipping is currently set to Rs 0, and every product
   shows a "photo coming soon" tile.
2. **Put the site on a host with HTTPS** (a padlock address) and a disk that keeps `data/` between
   restarts, then set the production settings in `.env` (section 8, item M3).
3. **Set up sign-in and payments:** Google client ID, your admin Gmail, the authenticator app
   (`npm run admin-setup`) and Razorpay test keys. Then make one full test payment and one test
   sign-in **on the live site** before switching to live Razorpay keys.
4. **Finish the words:** the Shipping, Returns, Privacy and Terms pages are marked as drafts, and
   the home page reviews are labelled "Sample review". Replace them with real text and real reviews.
5. **Turn on automatic daily backups of `data/bunayi.db`** before the first real order. If that
   file is lost, every order and customer account is lost with it.

---

## 2. Tech stack

| Layer | Technology | Version | What it does | Why it was chosen |
| --- | --- | --- | --- | --- |
| Runtime | Node.js | `>=22.13` required (`engines`); developed on 24.22.0 | Runs the server program | Free, widely hosted; 22.13+ includes a built-in SQLite database so no database server is needed |
| Web server | Node's built-in `node:http` module (`server/server.js`) | built in | Serves pages, files and the API (the URLs the browser calls for data) | No framework means very little code from outside to update or attack |
| Database | SQLite through Node's built-in `node:sqlite` (`server/lib/db.js`) | built in | Stores orders, newsletter sign-ups, customers, sessions, admin audit log | A single file, nothing to install or run; plenty for a small shop. Node still labels this module "experimental" |
| Catalogue | `data/catalog.json` + strict checker (`server/lib/catalog.js`) | - | Products, prices, collections, shipping, contact links | Easy to read and edit; a typo is rejected and the last good version keeps running |
| Storefront | Plain JavaScript "single-page app" (`public/js/`) | - | The shop you see in the browser: home, shop, product pages, bag, wishlist, search, checkout, account | No framework to download, so pages start fast; all HTML is built through one escaping helper |
| Shared rules | `public/js/shared/rules.js` | - | Address/email/phone checks, cart pricing, shipping calculation | The same file runs in the browser (instant feedback) and on the server (the real check) |
| Admin page | Plain JavaScript (`public/admin/`) + server module (`server/routes/admin*.js`) | - | Orders, products & prices, shop settings, photos, newsletter list, activity log | Separate bundle, so shoppers never download admin code |
| Styling | One hand-written stylesheet (`public/css/styles.css`) | - | The pastel design system | No CSS framework to load; it is small enough to be placed inside the page |
| Fonts | Playfair Display, DM Sans, Fredoka, Caveat from the `@fontsource-variable/*` packages (5.3.0) | kept as files in `public/fonts/`; the packages were removed in the November 2026 security pass | Brand typography, served from the site itself (`public/fonts/`) | Faster and more private than Google Fonts; trimmed to Latin characters |
| Font trimming | `subset-font` 2.9.0 (removed after use) | - | Was used once to shrink the font files | About 40% smaller fonts (measured when they were trimmed). No script for it is kept in the project; see section 7 |
| Images | `sharp` | 0.35.5 | Converts photos to WebP at 1200 / 800 / 480 px, fixes rotation, strips metadata | Fast, reliable, the standard tool for this in Node |
| Build / minify | `esbuild` | 0.28.2 | At every start, bundles and shrinks the JS and CSS into `public/dist/` with fingerprinted names | Very fast, one package, no separate build step to remember |
| Compression | Node's built-in `zlib` (Brotli, gzip) | built in | Compresses text before sending it | Free speed; results are cached in memory |
| Payments | Razorpay Orders API + Checkout script, called directly (`server/lib/razorpay.js`) | no SDK | Creates payment orders, checks payment signatures and webhooks | Popular Indian gateway (UPI, cards, netbanking); about 50 lines of code instead of an SDK package |
| Sign-in | Google Identity Services ("Sign in with Google") + own token check (`server/lib/auth.js`) | Google-hosted script | Customer and admin sign-in | Customers already have Google accounts; no passwords to store; only a public client ID is needed |
| Second factor (admin) | Authenticator codes (TOTP, standard RFC 6238) written in-house (`server/routes/admin-totp.js`) | built on `node:crypto` | 6-digit code from your phone for the admin page | Works with Google Authenticator, Microsoft Authenticator, Authy, 1Password |
| QR code (setup) | `qrcode` | 1.5.4 | Shows the authenticator QR code in the terminal (`npm run admin-setup`) | Small, single-purpose |
| Testing | Node's built-in test runner (`node --test`) | built in | 91 automated tests: security, orders, payments, stock, emails, sign-in, admin, photos, Redis rate limits, backups, operations, SEO; coverage enforced in CI | No test framework to install |
| Browser tests | `@playwright/test` + `@axe-core/playwright` | 1.65.0 / 4.14.0 (dev only) | Real Chromium, Firefox and WebKit click through the shop; WCAG 2.1 AA accessibility scan | Catches what unit tests cannot: layout, real browsers, accessibility |
| Settings | `.env` file read by Node's built-in `process.loadEnvFile` (`server/lib/config.js`) | built in | Keys, admin email, mode switches | No extra package; wrong values stop the server at start instead of failing later |
| Owner tools | `npm run orders`, `npm run admin-setup`, `npm run backup` (`server/tools/`) | - | List/show orders, change status, list subscribers; set up the authenticator; safe, checked database backups | Works even without the admin page |

Only **five** packages are installed for the live site (`esbuild`, `qrcode`, `sharp`, `nodemailer` and `@redis/client`; the last two load only when email or Redis is switched on). The two
others (`@playwright/test`, `@axe-core/playwright`) are only used for the browser tests.

---

## 3. Architecture

### 3.1 How a visit works

```
  Customer's phone / browser
        |
        |  1. GET /shop  (any shop page)
        v
  +---------------------------- server/server.js -----------------------------+
  |  security headers on every response (CSP, nosniff, frame-deny, ...)       |
  |                                                                           |
  |  page request  -> index.html + minified script name                       |
  |                   + stylesheet placed inside the page                     |
  |                   + the whole public catalogue embedded as JSON  <------- data/catalog.json
  |                   + hero photo preload (home page only)                   |  (+ list of photos in
  |                   compressed (Brotli/gzip), sent                          |   public/images/)
  |                                                                           |
  |  /dist/*, /images/*, /fonts/*  -> static files, cached for a year         |
  |                                                                           |
  |  /api/...      -> rate limit -> origin check -> validate JSON             |
  |     orders, order lookup, payments, webhook, newsletter  -----------------+--> data/bunayi.db
  |     /api/account/*  -> server/routes/account.js  (customer sign-in)       |    (SQLite)
  |     /api/admin/*    -> server/routes/admin.js    (the one admin guard)    |
  |                                                                           |
  |  /admin        -> admin page (its own bundle, never cached, no-index)     |
  +---------------------------------------------------------------------------+
        |                              |                         |
        v                              v                         v
  Razorpay API                 Google public keys          sharp (photos/ -> WebP)
  (create order; webhook       (check sign-in tokens)      runs at start and when
   comes back to us)                                       photos/ changes
```

2. The browser draws the page itself from the embedded catalogue (no second request needed).
   Moving between pages happens in the browser; the server is only asked for data.
3. When a customer orders, the browser sends **only product ids, variants and quantities** plus
   the delivery details. The server prices everything itself from `catalog.json` and rejects the
   order if the total the customer saw is out of date.
4. With Razorpay, the server creates a Razorpay order for exactly that amount; Razorpay's
   checkout opens in the browser; the result comes back and is checked by signature (and again by
   webhook, a message Razorpay's servers send straight to ours).

### 3.2 Folder map

```
photos/                  your original photos (never shown to visitors); photos/gallery/ for the Instagram strip, photos/custom/ for custom-order examples
data/catalog.json        products, prices, shop settings
data/bunayi.db           orders, customers, sessions, audit log  (private; git-ignored)
data/catalog-backups/    the last 20 versions of catalog.json saved by the admin page
public/                  everything the browser may load
  index.html             the page shell for every shop page
  js/app.js              start-up, router (which page to show), scroll reveal
  js/views.js            the pages (home, shop, product, story, policies, ...)
  js/checkout.js         checkout and payment
  js/account.js          customer sign-in, order history, saved address, sync
  js/ui.js               header, footer, bag drawer, search, product photo tags
  js/lib.js              safe HTML helper, API client, bag and wishlist storage
  js/art.js              hand-drawn SVG decorations and photo placeholders
  js/shared/rules.js     validation and pricing shared with the server
  css/styles.css         the design system
  admin/                 the admin page (index.html, admin.js, admin.css)
  fonts/                 self-hosted, trimmed fonts
  images/                generated WebP photos (products/, products/md/, products/sm/, gallery/, custom/)
  dist/                  minified bundles, rebuilt at every start (git-ignored)
server/server.js         web server, security headers, orders, payments, static files
server/lib/              config, database, catalogue, sign-in/sessions, Razorpay,
                         rate limiter, photo optimiser (images.js), minifier (assets.js)
server/routes/           account.js (customers), admin.js (+ admin-catalog, admin-photos, admin-totp)
server/tools/            orders.js and admin-setup.js (owner command-line tools)
test/                    automated tests
.env / .env.example      settings and secrets (.env is never served and git-ignored)
```

### 3.3 How the parts fit together

- **Storefront**: one HTML shell plus one script. Bag and wishlist are kept in the browser's
  local storage; if the customer is signed in they are also saved on the server and follow them to
  other devices. They are cleared from the device on sign-out.
- **Customer accounts** (`server/routes/account.js`): sign-in, order history (including earlier
  guest orders placed with the same Google-verified email), a saved address that pre-fills
  checkout, and bag/wishlist sync. Sessions last 30 days, or 14 days without a visit.
- **Admin page** (`/admin`, `server/routes/admin.js`): every admin data request passes through one
  function, `requireAdmin`, that re-checks the session each time. Catalogue edits go through the
  same strict checker as the shop, and photo uploads go through the same optimiser as the
  `photos/` folder.
- **Owner tools**: `npm run orders` reads and updates the same database directly, so it works
  even if the admin page is not set up.

---

## 4. Key decisions and trade-offs

### 4.1 No framework, almost no packages
- **Decided:** plain Node.js `http` server and plain browser JavaScript; database built into Node.
- **Why:** fewer moving parts means less to break, update or attack, and smaller pages.
- **Given up:** conveniences of frameworks (ready-made routing, templating, admin generators);
  more hand-written code (about 7,600 lines including tests) that only someone reading it can maintain.
- **Revisit when:** a developer is hired who prefers a framework, or the shop needs features that
  a framework or a hosted shop platform gives for free (multi-language, many staff accounts).

### 4.2 SQLite file instead of a database server
- **Decided:** `node:sqlite`, one file in `data/`.
- **Why:** no server to install, pay for or secure; very fast at this size.
- **Given up:** the host must have a **persistent disk** (many cheap "serverless" hosts do not);
  only one server copy can run at a time; backups are your job. Node still labels `node:sqlite`
  experimental, so a future Node update could change it.
- **Revisit when:** you need more than one server, or a host without a persistent disk.

### 4.3 The server is the only authority on prices
- **Decided:** the browser never sends prices; the server prices from `catalog.json`
  (`priceCart` in `rules.js`) and refuses the order (`PRICE_CHANGED`) if the customer's total is stale.
- **Why:** the browser can be tampered with; the server cannot.
- **Given up:** nothing meaningful.

### 4.4 Ordering is blocked until prices are final
- **Decided:** `checkoutInfo()` in `server.js` returns "disabled" while `pricesFinal` is `false`,
  and the order endpoint refuses every order.
- **Why:** nobody can ever buy at a placeholder Rs 199.
- **Given up:** you cannot take a real order "just to try" until you flip the switch.

### 4.5 Two order modes, never a fake payment
- **Decided:** Razorpay (verified payment) or "order requests" (no payment taken; the page says so
  clearly). If Razorpay keys are set, requests are ignored. The site never simulates a successful
  payment.
- **Why:** a fake "paid" screen could make a customer think they had paid.
- **Given up:** until Razorpay is configured, payment is manual.
- **Revisit:** as soon as Razorpay test keys are available.

### 4.6 Retry-safe orders and private order links
- **Decided:** each checkout sends a random "idempotency key" so a retried request (bad network)
  returns the same order instead of a duplicate. Each order page uses a random 256-bit link; only
  its SHA-256 fingerprint (hash) is stored. Order numbers (`BB-` + 8 characters) avoid look-alike
  characters. Tracking an order needs the order number **and** the matching email.
- **Given up:** a lost order link cannot be recovered from the database (the customer uses
  tracking or their account instead).

### 4.7 Safe-by-default HTML and a strict Content-Security-Policy
- **Decided:** all page content is built with the `html` template helper in `public/js/lib.js`,
  which escapes every value; `mount()` refuses anything else. The Content-Security-Policy (CSP, a
  browser rule list saying which scripts and styles may run) has no `unsafe-inline`; the inlined
  stylesheet is allowed only by its exact SHA-256 fingerprint.
- **Why:** stops cross-site scripting (XSS: an attacker sneaking their own script into the page).
- **Given up:** Google's sign-in script tries to add inline styles, which the CSP blocks (the
  button still works in tests); any future third-party widget must be added to the CSP on purpose.

### 4.8 Build at start-up instead of a separate build step
- **Decided:** `esbuild` runs every time the server starts (`server/lib/assets.js`). If it fails,
  the site serves the unminified files instead of going down.
- **Given up:** a slightly slower start; a failed minify only shows in the server log.

### 4.9 Drop-in photo folder
- **Decided:** photos named after the product go into `photos/`; the server converts them.
- **Why:** you never have to resize anything; the original is kept and never shown.
- **Given up:** HEIC (iPhone) photos are not supported; export as JPG first.

### 4.10 Google sign-in only (no passwords)
- **Decided:** "Sign in with Google" for customers and admin; the server checks Google's signature
  itself against Google's published keys; only the public client ID is needed.
- **Why:** no passwords to store, leak or reset.
- **Given up:** customers without a Google account cannot have an account (they can still order
  as guests).

### 4.11 Admin: one Gmail + authenticator code
- **Decided:** exactly one admin, `ADMIN_EMAIL` (must be a Gmail address), plus a 6-digit code.
- **Given up:** no staff accounts. **Revisit** if someone else needs to help with orders.

### 4.12 Server-side sessions
- **Decided:** the browser holds only a random token in an HttpOnly cookie (scripts cannot read
  it); the database stores only its hash. Production cookies get `Secure` and the `__Host-` prefix.
- **Why:** a stolen database copy cannot be used to sign in; a sign-out really ends the session.

---

## 5. Security model

| Protection | Where | Defends against |
| --- | --- | --- |
| Server-side pricing, totals and shipping | `server.js` `createOrder`, `rules.js` | Customers editing prices in their browser |
| Orders blocked while `pricesFinal` is false | `server.js` `checkoutInfo` | Sales at placeholder prices |
| Same validation in browser and server; text cleaned of invisible/control characters | `rules.js` | Bad or malicious input, hidden text-direction tricks |
| Size limits on every request (16 KB JSON by default, 15 MB photos) and request timeouts | `server.js` `readBody`, `admin-photos.js` | Memory floods, slow-request attacks |
| Rate limits per IP on every endpoint (e.g. 30 orders / 10 min (many customers can share one mobile-network address), 8 order lookups / 15 min, 10 admin sign-ins / 15 min); the limiter never stores more than 100,000 entries | `ratelimit.js`, each handler | Guessing order numbers or codes, spam, running the server out of memory |
| Origin and `Sec-Fetch-Site` checks on every change request; admin cookie `SameSite=Strict` | `checkOrigin` in `server.js` | Cross-site request forgery (another site making your browser act) |
| Idempotency keys + payload fingerprint | `createOrder` | Duplicate orders on retries |
| 256-bit order links stored as hashes; order lookup needs ref + email, same error either way | `server.js` | Guessing other people's orders |
| Razorpay order created server-side for the exact amount; payment signature checked in constant time against the order id **we** stored; webhook signature + amount + currency check; only an order still "waiting for payment" can become "paid" | `razorpay.js`, `server.js` | Fake or replayed payments, paying for a cheaper order |
| Half-configured Razorpay keys stop the server | `config.js` | Taking orders with a broken gateway |
| The server will not start when reachable from other computers (`HOST` not 127.0.0.1) unless `NODE_ENV=production` and an `https://` `PUBLIC_ORIGIN` are set | `launchProblems` in `config.js`, start-up in `server.js` | Going live with sign-in cookies that are not HTTPS-only |
| `/api/admin/status` names missing admin settings only on a private preview on the same computer | `admin.js` | Telling strangers how the admin page is (mis)configured |
| Escaping HTML helper; embedded catalogue JSON escapes `<` | `lib.js`, `server.js` | Cross-site scripting |
| Strict CSP, `X-Frame-Options: DENY`, `nosniff`, Referrer-Policy, Permissions-Policy, COOP/CORP, HSTS in production | `securityHeaders` in `server.js` | Script injection, click-jacking, data leaks |
| Static files: only known types from `public/`, no `..`, dotfiles or odd characters | `serveStatic` | Reading `.env` or the database through the web |
| Parameterised SQL everywhere | `db.js`, routes | SQL injection |
| Google token check: RS256 signature, issuer, audience, expiry, issued within 10 minutes, verified email; key refresh at most once a minute | `auth.js` | Forged or replayed sign-ins, hammering Google |
| Sessions: hashed tokens, HttpOnly cookies, absolute and idle expiry | `auth.js` | Stolen cookies or database copies |
| Admin: one Gmail, Google account id pinned at first sign-in, TOTP code, each code usable once, 5 wrong codes end the attempt, 10 wrong codes within an hour pause code entry for an hour, same error for every failure, 30-min idle / 8-h maximum, one guard re-checked on every request, audit log (last 5,000 events) | `admin.js`, `admin-totp.js` | Account takeover, code reuse, guessing |
| Catalogue edits: same strict checker, conflict detection, atomic write, 20 backups | `admin-catalog.js` | Broken or overwritten catalogue |
| Photo upload: type recognised from file bytes (JPEG/PNG/WebP/AVIF only, no SVG), pixel and size limits, server builds the file name | `admin-photos.js` | Malicious files, path tricks |
| Newsletter CSV: cells starting with `= + - @` get an apostrophe | `csvCell` in `admin.js` | Spreadsheet formula injection |
| Photo metadata (EXIF/GPS) removed | `images.js` | Leaking where photos were taken |
| No-index on private pages; `robots.txt` hides `/api/`, `/order/`, `/checkout`, `/account`, `/wishlist`, `/admin` | `server.js`, `public/robots.txt` | Private pages in search results |

**Known limits (be aware)**

- **Nothing has been tested against the real services yet:** real Google sign-in, real Razorpay
  payments and real hosting/HTTPS are all untested. The tests use simulated Google and Razorpay.
- **Rate limits live in memory:** they reset when the server restarts and do not work across more
  than one server. They need `TRUST_PROXY=true` behind a hosting proxy, otherwise every visitor
  looks like the same IP address.
- **No independent security review** (penetration test) has been done.
- **No automatic backups**, no monitoring, no alerting.
- **Customers cannot delete their account themselves**; the privacy page is still a draft.
- The database is not encrypted on disk; protect the server and any backup copies.
- See also the items in the "Inconsistencies and risks" list at the end of this document.

---

## 6. Performance

**What was done**

- JavaScript and CSS bundled and minified by esbuild at start, with fingerprinted file names cached
  by browsers for a year (the name changes whenever the file changes).
- The stylesheet is placed inside the page (allowed by its CSP fingerprint), removing a blocking request.
- The public catalogue is embedded in the page, so the first screen needs no extra data request.
- Brotli/gzip compression for every text response, cached in memory.
- Self-hosted fonts trimmed to Latin characters (about 40% smaller, measured when they were trimmed);
  the three main fonts are preloaded.
- Photos converted to WebP in 1200 / 800 / 480 px, with `srcset`/`sizes` so phones download the
  small one; photos below the first screen load lazily; the second "hover" photo loads only on hover.
- The home page's main photo is preloaded with high priority.
- Lower page sections use `content-visibility: auto`, so the browser skips drawing them until needed.
- Scroll-reveal animation uses IntersectionObserver with a fallback so content can never stay hidden.
- Google's sign-in script loads only when a sign-in button is shown; Razorpay's script loads only
  when a customer pays. No trackers or analytics scripts.

**Measured results**

Measured with **Lighthouse 12** (Google's page-speed tool), simulated mid-range phone on slow 4G,
**on the owner's PC with stand-in photos**, not on real hosting and not with real photos:

| | Before the speed pass | After |
| --- | --- | --- |
| Performance score | about 86 | 95-98 (README says 96-98) |
| Largest Contentful Paint (time until the main content shows) | 3.2 s | about 1.8-2.3 s on home, shop, product and checkout |
| Cumulative Layout Shift (how much the page jumps) | - | under 0.1 |
| Accessibility score | - | 98-100 |

These numbers were measured during the build and could not be re-run for this report. Real speed
depends on your host, its distance from customers and the real photo sizes. **Re-measure the live
site** at pagespeed.web.dev after launch.

---

## 7. Challenges faced during the build

| Challenge | How it was handled |
| --- | --- |
| Product photos were first supplied only as screenshots of a design board (with buttons over them); no image files reached the project, and only 8 of 12 products were visible | Every product shows a "photo coming soon" tile; photo handling was built as a drop-in folder plus admin upload, so real photos can be added any time |
| A text-cleaning rule was written with raw invisible Unicode characters, which broke when saved | Rewritten with Unicode categories (`\p{Cf}`, `\p{Cc}`) in `cleanText` (`rules.js`) |
| The scroll-reveal animation never fired in the embedded preview browser, leaving sections invisible | First replaced with a scroll check, then IntersectionObserver was restored for speed, with an automatic fallback so content always appears (`app.js`) |
| First minifier run failed on an unsupported browser-target list | The server safely fell back to unminified files; fixed by targeting `es2020` (`assets.js`) |
| A test pattern wrongly flagged a "leak" once catalogue data was embedded in the page | Pattern tightened |
| Mobile main content took 3.2 s | Font trimming, a middle 800 px image size, inlined CSS, hero preload, less main-thread work (fewer forced layouts, `content-visibility`) |
| Google's sign-in script tries to add inline styles that the strict CSP blocks | Left blocked; the button still works with the test setup. Must be checked with real Google sign-in |
| Test runs left about 450 temporary folders | Cleaned up. Note: after the run for this report, 5 `bunayi-*` temp folders were still present (Windows can keep files locked; the tests ignore that) |
| Fonts trimmed with `subset-font` | Done once by hand; there is no script in the project to repeat it (see risks) |

---

## 8. What to do next

Effort is rough: **S** = under a day, **M** = 1-3 days, **L** = a week or more (for a developer).

### Must do before launch

| # | Item | Why it matters for this shop | Effort | Cost |
| --- | --- | --- | --- | --- |
| M1 | Real photos, real prices, real shipping fee; set `pricesFinal: true` | Ordering is blocked until then; shipping is currently Rs 0 | S (your time) | - |
| M2 | Final Shipping, Returns, Privacy and Terms text (in `public/js/views.js`); replace sample reviews | Legal requirement in India (consumer protection, e-commerce rules, data protection law); trust | S-M | Possibly a lawyer's review |
| M3 | Hosting with HTTPS and a persistent disk; `.env`: `NODE_ENV=production`, `HOST=0.0.0.0`, `PUBLIC_ORIGIN=https://...`, `TRUST_PROXY=true` behind a proxy; your own domain | The site is not online yet; cookies and Google sign-in need HTTPS | M | Small VPS or Node host with disk: roughly Rs 400-1,500 a month; domain about Rs 800-1,500 a year |
| M4 | Simple deployment routine (git push or a script that copies files, runs `npm install`, restarts) | Avoids hand-copying mistakes; keeps `data/` and `.env` untouched | S-M | Free |
| M5 | Google client ID, `ADMIN_EMAIL`, `npm run admin-setup`; test customer and admin sign-in on the live site | Untested so far | S | Free |
| M6 | Razorpay: test keys, webhook URL, one full test payment on the live site, then live keys | Payment flow untested against real Razorpay | S-M | Razorpay fee per payment (about 2%) |
| M7 | Automatic daily database backup (see Automations A2) | All orders and customers are in one file | S | Free to about Rs 100 a month |
| M8 | Uptime check (Automations A3) | Know when the shop is down | S | Free tiers exist |
| M9 | ~~Make `npm run orders set` follow the same allowed status changes as the admin page~~ | **Done** - it now uses the admin page's `TRANSITIONS` and can never set "paid" | S | - |

### Should do soon after

| # | Item | Why | Effort | Cost |
| --- | --- | --- | --- | --- |
| S1 | Order notifications (Automations A4) | You must know about new orders at once; customers expect confirmations | M | Email: free tiers exist; WhatsApp Business API: per-message fees |
| S2 | Payment reconciliation (Automations A5) | Catches a paid order whose webhook was missed | S-M | - |
| S3 | Stock handling: quantity per product, auto "sold out" when it reaches 0 | Handmade items are limited; today there is only an in-stock true/false switch | M | - |
| S4 | SEO: structured product data (schema.org `Product` with price in INR), `sitemap.xml`, per-product titles/descriptions, social preview image | There is no sitemap or structured data yet; helps Google show prices and photos | M | - |
| S5 | "Delete my account / my data" for customers, and a documented way to answer data requests | Expected under India's data protection law; promised in a good privacy policy | M | - |
| S6 | GST invoices (if registered): invoice number, GSTIN, HSN code, PDF or email invoice | Needed once turnover or marketplace rules require GST | M | - |
| S7 | Real customer reviews (collected after delivery, owner-approved) | Sample reviews are placeholders | M | - |
| S8 | Accessibility check with a screen reader and keyboard on a real phone | Lighthouse scores 98-100 but automated checks find only part of the problems | S | - |
| S9 | Re-run Lighthouse on the live site with real photos | Earlier numbers were on a local PC with stand-ins | S | Free |

### Nice later

| # | Item | Why | Effort | Cost |
| --- | --- | --- | --- | --- |
| N1 | Shipping partner integration (e.g. Shiprocket or a similar aggregator): labels, tracking number on the order page | Saves typing addresses; customers see tracking | M-L | Per-shipment fees |
| N2 | Privacy-friendly analytics (e.g. Plausible, Umami or a cookie-free self-hosted counter) | Know which products are viewed; no cookie banner needed with such tools | S | Free (self-hosted) to about Rs 800 a month |
| N3 | Abandoned-bag reminders, **only for signed-in customers who opted in** | Recovers some lost sales; must respect consent | M | Email cost |
| N4 | Image pipeline: AVIF versions, blurred low-quality placeholders, automatic product-photo cropping guide | Slightly faster, prettier loading | S-M | - |
| N5 | Store rate-limit counters in the database | Limits survive restarts | S | - |
| N6 | A second admin user (e.g. a helper) with limited rights | Only if someone helps with orders | M | - |
| N7 | Discount codes / gift notes | Common for gifting products | M | - |

### Automations

| # | Automation | What it does | Effort | Cost |
| --- | --- | --- | --- | --- |
| A1 | **CI (continuous integration)** | A service such as GitHub Actions runs `npm test` on every change and blocks a broken version from going live. Needs the project in a git repository first (it is not one yet) | S | Free for private repos within limits |
| A2 | **Database backups** | Every night, copy `data/bunayi.db` safely (SQLite's backup or `VACUUM INTO`, not a plain file copy while running) plus `data/catalog.json` to off-site storage; keep 30 days; encrypt; test a restore once a month | S | Free to about Rs 100 a month |
| A3 | **Uptime and error monitoring** | An uptime service checks `/healthz` every few minutes and alerts you by email/SMS; server errors are sent to an error tracker or at least to a log you can read | S | Free tiers exist |
| A4 | **Order and status notifications** | Email (and later WhatsApp) to you on every new order; to the customer on confirmation, shipping and delivery | M | Email provider free tier; WhatsApp per-message fees |
| A5 | **Razorpay reconciliation** | Once an hour/day, ask Razorpay for captured payments and compare with orders still "waiting for payment"; alert on any mismatch | S-M | - |
| A6 | **Scheduled speed checks** | A weekly Lighthouse run (for example in CI) on the live home and product pages; warn if the score drops | S | Free |
| A7 | **Dependency and security updates** | Dependabot or Renovate opens an update request when `esbuild`, `sharp` or `qrcode` has a fix; `npm audit` in CI; keep Node.js on a supported version | S | Free |
| A8 | **Cleanup jobs** | Cancel unpaid "waiting for payment" orders after, say, 24 hours; remove old catalogue backups and logs (sessions are already cleaned every 10 minutes) | S | - |
| A9 | **Abandoned-bag reminders** (with consent) | See N3 | M | Email cost |
| A10 | **Low-stock alerts** | Email you when a product's stock is low (needs S3) | S | - |

---

## 9. Glossary

- **API**: the set of web addresses (`/api/...`) the browser calls to get or send data.
- **Atomic write**: saving to a temporary file and then swapping it in, so nobody ever reads a half-saved file.
- **Audit log**: a record of admin sign-ins and changes.
- **Brotli / gzip**: ways of compressing text so it downloads faster.
- **Bundle / minify**: joining many code files into one and removing spaces and long names to make it smaller.
- **CI (continuous integration)**: a service that runs the tests automatically on every change.
- **Content-hashed / fingerprinted file name**: a file name that includes a code calculated from the file's contents; it changes whenever the file changes.
- **Cookie (HttpOnly, Secure, SameSite, `__Host-`)**: a small value the browser keeps for a site. HttpOnly = page scripts cannot read it; Secure = sent only over HTTPS; SameSite = not sent when another site triggers the request; `__Host-` = locked to this exact address.
- **CSP (Content-Security-Policy)**: a rule list the server sends telling the browser which scripts, styles and connections are allowed.
- **CSRF (cross-site request forgery)**: another website tricking your browser into making a request to this one.
- **ES2020**: a version of the JavaScript language; the bundle targets browsers that support it.
- **EXIF / GPS metadata**: hidden information inside photos, such as camera details and location.
- **Hash (SHA-256)**: a one-way fingerprint of some data. You can check a value against it, but not get the value back.
- **HSTS**: a header telling browsers to always use HTTPS for the site.
- **HTTPS**: encrypted web connection (the padlock).
- **Idempotency key**: a random label on a request so that sending it twice has the same effect as once.
- **IntersectionObserver**: a browser feature that tells the page when something scrolls into view.
- **JWT / ID token**: the signed message Google gives the browser after "Sign in with Google"; the server checks its signature.
- **Lazy loading**: loading an image only when it is about to scroll into view.
- **LCP (Largest Contentful Paint)**: how long until the main content of a page is visible.
- **CLS (Cumulative Layout Shift)**: how much the page jumps around while loading.
- **Lighthouse**: Google's tool that scores page speed, accessibility and best practices.
- **Node.js**: the program that runs the shop's JavaScript on the server.
- **Parameterised SQL**: database queries where customer data is passed separately from the command, so it can never change the command.
- **Rate limit**: a cap on how many requests one address may make in a time window.
- **Reverse proxy**: a front server run by the host that receives traffic and passes it to the shop program.
- **Session**: the server's record that a browser is signed in.
- **Single-page app**: a site where the browser loads one page and then draws the others itself.
- **SQLite**: a database stored in a single file.
- **srcset / sizes**: HTML that offers several image sizes so the browser picks the right one.
- **TOTP**: time-based one-time password; the 6-digit code that changes every 30 seconds in an authenticator app.
- **Webhook**: a message Razorpay's servers send directly to the shop's server when a payment happens.
- **WebP**: a modern image format, usually much smaller than JPG at the same quality.
- **XSS (cross-site scripting)**: an attack that injects someone else's script into a page.

---

## Appendix: inconsistencies and risks found while writing this

These were found in the code while writing. Items marked **Fixed** were corrected after review;
the rest are open.

1. **Fixed - `npm run orders set` skipped the allowed status changes.** `server/tools/orders.js`
   accepted any status, so it could mark an unpaid order as `paid`. It now applies the admin page's
   `TRANSITIONS` (`server/routes/admin.js`) and refuses anything else (checked on a throwaway database).
2. **Customer order history matches guest orders by email.** `account.js` shows orders where
   `customer_id` matches **or** the order email equals the customer's Google-verified email. If a
   guest mistypes an email that belongs to someone else's Google account, that person will see the
   order in their account: the items, totals, status and the city/state/PIN code it ships to (never
   the street address, phone number or payment ids - `publicOrder()` leaves those out). Acceptable for
   most shops, but worth a decision (e.g. link guest orders only after the customer confirms them).
3. **Fixed - README wording was out of date** about third-party scripts: it now says Google's
   sign-in script is allowed too and loads only when a sign-in button is shown. (Speed: individual
   home-page runs scored 95-96; the other pages 98.)
4. **Fonts are cached for a year with a hand-written version (`?v=1` in `public/index.html`).** If a
   font file is ever replaced, `?v=1` must be changed by hand or returning visitors keep the old font.
5. **Font trimming is not repeatable:** `subset-font` was used once and then removed (fewer packages
   to trust); no script in the project repeats it. If a font needs new characters (for example the rupee sign or Hindi
   text), the trimming has to be redone from scratch.
6. **Rate limits are in memory** and need `TRUST_PROXY=true` behind a proxy (otherwise all visitors
   share one limit and could block each other). They also reset on restart.
7. **Fixed - `DATA_DIR`** (keep `data/` elsewhere, e.g. on a mounted disk) is now documented in
   `.env.example`.
8. **`node:sqlite` is still marked experimental** by Node.js; pin the Node.js major version on the host.
9. **Shipping is set to Rs 0** (`flatFee: 0`, `freeAbove: 0`) in `data/catalog.json`, which is
   probably a placeholder like the prices.
10. **Temporary test folders:** after `npm test`, 5 `bunayi-*` folders were still in the system temp
    folder (deletion can fail on Windows while a file is locked). Harmless but they accumulate.
11. **Unpaid Razorpay orders stay "waiting for payment" forever** if the customer abandons payment;
    there is no automatic cancel (roadmap A8).
12. **The project is not a git repository**, so there is no change history and CI cannot be set up
    until it is.
