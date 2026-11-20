# Bunayi Baby

Handmade crochet store: storefront, bag, wishlist, search, checkout and a small secure order server.

## Run it

```bash
npm start
```

Then open http://localhost:3000. Requires Node.js 22.13 or newer.

**Where the project lives:** on this computer it is in `D:\Bunayi Baby`. Keep it out of OneDrive, Google
Drive and similar syncing folders (on this computer that includes Documents and Desktop). The folder
holds the customer database and the secret settings, and a syncing program would copy them to the
cloud and can damage the database while the site is running. Nothing backs this folder up
automatically, so now and then stop the site and copy the whole folder to a USB drive or another
safe place.

On a new computer or on your hosting service, run this once first (it installs the photo
converter and the minifier):

```bash
npm install
```

```bash
npm test
```

runs the automated security, order and photo-conversion tests.

## 1. Add your product photos

Save your **original** photos into the `photos/` folder, named after the product (table below).
That is all - while the site is running it notices new or replaced photos within a couple of
seconds and automatically:

- converts them to **WebP**,
- makes three sizes (1200, 800 and 480 px wide) so phones download a small file,
- fixes sideways phone photos and removes hidden data such as GPS location.

Your originals stay in `photos/` untouched: they are never shown to visitors and are not uploaded
to GitHub (only the converted WebP copies are). If the site was not
running, the photos are converted the next time it starts.

| Product | First photo | More photos (optional) |
| --- | --- | --- |
| Berry Besties | `berry-besties.jpg` | `berry-besties-2.jpg`, `berry-besties-3.jpg` |
| Sunny Side | `sunny-side.jpg` | `sunny-side-2.jpg` |
| Daisy Dreams | `daisy-dreams.jpg` | |
| Shell Yeah! | `shell-yeah.jpg` | |
| Flutter Friends | `flutter-friends.jpg` | |
| Citrus Cuties | `citrus-cuties.jpg` | |
| Little Blooms | `little-blooms.jpg` | |
| Rosy Whispers | `rosy-whispers.jpg` | |
| Matchstick Minis | `matchstick-minis.jpg` | |
| Choco Pops | `choco-pops.jpg` | |
| Pearfect Little Things | `pearfect-little-things.jpg` | |
| Ladybug Love | `ladybug-love.jpg` | |

- JPG, PNG, WebP, AVIF, TIFF and GIF originals all work. Capital letters and spaces in the file
  name are fine (`Berry Besties.JPG` works).
- **iPhone HEIC photos are not supported** - export or share them as JPG first.
- The second photo (`-2`) is shown when a customer hovers over the product card.
- Extra lifestyle / packaging / behind-the-scenes photos for the Instagram section go in
  `photos/gallery/` (any file names).
- Example photos of **custom orders you have made** go in `photos/custom/` (any file names). They
  appear on the Custom Orders page (`/custom-orders`), up to 24, in file-name order. Until you add
  some, that page says "coming soon". To remove one, delete it from `photos/custom/` **and** the
  file with the same name in `public/images/custom/`.
- The easiest way to add, remove or reorder photos is the admin page (`/admin`): open a product in
  **Products & prices** and use the **Photos** box under the form (the Photos tab does the same).
  When you add a new product, the Photos box appears as soon as you click "Add product". Photos
  are saved the moment you upload them; deleting one there also deletes the converted WebP files. By hand: delete the photo from `photos/` **and** the
  files with the same name in `public/images/products/` (and its `md` and `sm` folders).

## The shop's pages

The home page opens with a short welcome, then 8 products straight away (new arrivals first), then
collections, "Why Bunayi Baby?", a small "Have something special in mind?" card, reviews,
Instagram, and Our Story at the end. That card (and "Custom Orders" in the main menu just before Our Story, the footer, every product
page and the Contact page) leads to **Custom Orders** (`/custom-orders`), a page only about custom
work: your example photos from `photos/custom/`, reviews from custom-order customers, how a custom
order works, a button that opens a direct message to your Instagram, and a "Copy the message"
button for "Hey, I want to make a custom product".

To add custom-order reviews, the easiest way is the admin page: `/admin` → Products & prices →
**Custom order reviews** → "+ Add a review" → Save reviews. The section stays hidden on the shop
until there is at least one review. By hand, it is a `customReviews` list in `data/catalog.json`
(at the same level as `"store"`; `piece` is optional):

```json
"customReviews": [
  { "name": "Meera K.", "text": "My name keychain came out so cute!", "piece": "Name keychain" }
],
```

Keychains, Floral
Collection and Cute Characters each have their own page (`/keychains`, `/floral-collection`,
`/cute-characters`), linked from the menu; which products appear there is set by each product's
"tags" in `data/catalog.json` (or the Products tab of /admin).

## 2. Set your real prices and details

Everything editable lives in `data/catalog.json`:

- `price` for each product (whole rupees). **All prices are currently the placeholder 199.**
- `shipping.flatFee` and `shipping.freeAbove` (0 = no free-shipping threshold).
- `social.instagram`, `social.pinterest` (full https links), `social.whatsapp` (digits with country code, e.g. `919876543210`), `contactEmail`.
- `badge`: `""`, `"New Arrival"` or `"Bestseller"`. `inStock`: `true` / `false`.
- `variants` (colour options) - see Flutter Friends and Citrus Cuties for examples.

When prices are real, change `"pricesFinal": false` to `true`. Until then the site runs in
**preview mode** and the server refuses every order, so nobody can ever buy at a placeholder price.
If you make a typo in the file, the server keeps using the last good version and prints the problem.

## 3. Take orders

Copy `.env.example` to `.env`, then choose one:

- **Razorpay (online payment):** fill in `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and
  `RAZORPAY_WEBHOOK_SECRET`. Start with `rzp_test_...` keys.
- **Order requests (no online payment):** set `ALLOW_ORDER_REQUESTS=true`. Customers send a
  request, the site clearly says no payment was taken, and you contact them to arrange payment.

**Payment on/off switch.** `PAYMENTS_ENABLED=off` in `.env` stops new Razorpay payments without
deleting your keys (for a holiday, or a problem with the payment service). Payments already in
progress can still finish. While it is off the shop takes order requests if
`ALLOW_ORDER_REQUESTS=true`, otherwise ordering is closed. Set it back to `on` and restart to reopen.

**Stock counts (never sell the last one twice).** In `/admin` → Products & prices → a product →
**Number in stock**. Leave it empty for things you make to order. With a number, the shop counts
down as orders come in, shows "Only 2 left" when few remain and "Sold out" at 0. If two customers
order the last one at the same moment, exactly one gets it and the other is told it just sold out.
An online order that is not paid keeps its items for 15 minutes (`STOCK_HOLD_MINUTES`), then they
go back on sale. Cancelling an order in `/admin` also puts its items back. Counts are per product
(all colours of a product share one number).

**Order emails and invoices.** Fill in the `SMTP_...` lines in `.env` (the file explains the Gmail
"app password" steps) and restart. Customers then get a confirmation email when their order is paid
(or requested), and their invoice as a PDF when you mark the order **Delivered** in `/admin`. If the
mail service is down, emails wait and are retried by themselves; the order page in `/admin` shows
what was sent. `EMAILS_ENABLED=off` pauses all emails. The invoice is a simple receipt, not a GST
tax invoice, and it uses Latin letters only (amounts are written "Rs. 1,250").

See orders:

```bash
npm run orders
```

`npm run orders show BB-XXXXXXXX` shows one order in full, `npm run orders set BB-XXXXXXXX shipped`
updates its status (customers see it on the Track an Order page), `npm run orders subscribers`
lists newsletter sign-ups.

## 4. Customer sign-in and the admin page

Both use "Sign in with Google" and stay switched off until these settings are in `.env`.

1. **Google client ID.** In Google Cloud Console: APIs & Services > Credentials > Create credentials >
   OAuth client ID > "Web application". Under **Authorized JavaScript origins** add
   `http://localhost:3000` (for testing here) and your live `https://` address. Put the ID in
   `GOOGLE_CLIENT_ID=` (it ends in `.apps.googleusercontent.com`). This turns on customer sign-in:
   order history, saved address and a bag/wishlist that follows customers to every device.
2. **Your admin Gmail.** Set `ADMIN_EMAIL=` to the one Gmail address allowed into `/admin`.
3. **Authenticator app.** Run the command below, scan the QR code with Google Authenticator (or
   Microsoft Authenticator, Authy, 1Password), then check it with
   `npm run admin-setup -- --check 123456` using the 6 digits your phone shows.

   ```bash
   npm run admin-setup
   ```

4. Restart the site, open `/admin`, click "Sign in with Google", then type the 6-digit code.

In the admin page you can:

- **Dashboard** (opens first): who is on the shop right now (visitors, how many are signed in, which
  pages they are looking at, and the names of signed-in customers - refreshed every 15 seconds), plus
  sales and orders, customers (new accounts, repeat buyers, top customers), best sellers, most
  wishlisted items, items sitting in bags, and the top states and cities. Pick 7, 30 or 90 days,
  12 months or all time. Revenue counts paid, confirmed, shipped and delivered orders only.
- **Orders**, **Products & prices** (a backup is kept in `data/catalog-backups/` on every save),
  **Photos** and **Newsletter** (download the list).
- **Activity**: switch between *Admin activity* (your sign-ins and every change made in /admin),
  *Customer sign-ins* (customers signing in and out) or *Everything*.

You are signed out after 30 minutes without activity (leaving the Dashboard open does not count as
activity). The live visitor count is kept in memory only, so it starts from zero after a restart.
**After changing `.env` (or running `npm run admin-setup`), restart the site** - it reads its
settings only when it starts.

After 5 wrong codes you have to start again with "Sign in with Google". After 10 wrong codes within
an hour, code entry is paused for an hour for everyone (restarting the site lifts the pause).

If your phone is lost: `npm run admin-setup -- --reset` creates a new secret (scan it again) and
signs out every admin session. `--reset-google` forgets the Google account remembered at your first
sign-in, and `--signout-all` signs out every admin session.

## Optional: Redis for the rate limits

The site counts how often each visitor's internet address uses things like order tracking and
sign-in, and slows down anyone who goes over the limit. By default these counters live in the
site's own memory, which is fine for one server, but they reset whenever the site restarts.

If you set `REDIS_URL=` in `.env` (see `.env.example`), the counters are kept in **Redis** instead:
a small, very fast database program. They then survive restarts and are shared if you ever run
more than one copy of the site. Redis 7 or newer is needed; most hosting services offer it as an
add-on. If Redis stops answering, nothing breaks: the site carries on counting in memory and
switches back by itself once Redis is reachable again. Restart the site after changing `REDIS_URL`.

## Back up your shop's data

All orders, customer accounts and newsletter sign-ups live in one file, `data/bunayi.db`.
**While the site runs, it makes a backup by itself every 24 hours** (`BACKUP_EVERY_HOURS` in `.env`;
the Dashboard's Site health card shows when the last one was made). To make one right now:

```bash
npm run backup
```

It is safe to run while the site is running. It makes a checked copy of the database and of your
product list (`catalog.json`) in the `backups` folder inside the data folder, with the date and time
in the file names, and keeps the newest 14 (older ones are deleted). It also tells you how many
orders, customer accounts and sign-ups the backup contains.

- **Copy it somewhere else too.** A backup on the same disk does not help if that disk fails. To
  write straight to a USB drive: `npm run backup -- --to "E:\Bunayi backups"` (use your drive's letter).
- `--keep 30` keeps 30 backups instead of 14; `--keep 0` never deletes any.
- **How often:** the automatic daily backup covers this. Add `npm run backup` by hand before any update.
- **Keep backups private:** they contain customer names, phones and addresses. They are never
  uploaded to GitHub.
- **To restore:** stop the site (Ctrl + C), keep the current `data/bunayi.db` somewhere safe, copy the
  backup file to `data/bunayi.db`, (if needed, copy the matching `catalog-....json` to
  `data/catalog.json`), then start the site again. The full step-by-step guide, including a practice run,
  is in [docs/OPERATIONS.md](docs/OPERATIONS.md).

## Keeping an eye on the shop

- **Dashboard → Site health** (admin page): is the database answering, when was the last backup, are
  emails going out, and any errors in the last 24 hours.
- **Problem emails:** once the order-email settings are filled in, errors are emailed to your admin Gmail,
  at most one email an hour (`ALERT_EMAILS=off` turns this off).
- **Log files:** `data/logs/` has one file per day (newest 30 kept). The `ERROR` lines say what went wrong.
- **Dashboard → Visitors:** visitors per day, the most viewed pages, and which sites sent people
  (for example instagram.com). Only daily totals are kept: no cookies and no tracking scripts.
- **If the site ever stops**, hosting services start it again by themselves. On your own computer, run
  `npm run serve` instead of `npm start` and it restarts itself within seconds.
- **When it is live**, add a free uptime monitor (UptimeRobot) on `https://your-domain/healthz`, so you
  hear about it within minutes if the shop is down. Steps: [docs/OPERATIONS.md](docs/OPERATIONS.md).

## Before going live

- [ ] Real photos added, real prices set, `pricesFinal` is `true`.
- [ ] Shipping, Returns, Privacy and Terms pages reviewed (they are marked as drafts) - text is in `public/js/views.js`.
- [ ] Sample reviews on the home page replaced with real ones (`SAMPLE_REVIEWS` in `public/js/views.js`).
- [ ] Run `npm install` on the host (needed for photo conversion and minifying).
- [ ] Host on a service that runs Node.js with **HTTPS** and a **persistent disk** for the `data/` folder.
- [ ] `.env` on the host: `NODE_ENV=production`, `HOST=0.0.0.0`, `PUBLIC_ORIGIN=https://your-domain`, and `TRUST_PROXY=true` if the host puts a proxy in front (most do). For safety the site refuses to start with `HOST=0.0.0.0` unless `NODE_ENV=production` and an `https://` `PUBLIC_ORIGIN` are both set - the message it prints says what to fix.
- [ ] Razorpay dashboard: turn on **automatic capture** of payments (Account & Settings > Payment capture).
  Together with the webhook below, this is what confirms a payment when the customer loses signal right
  after paying: Razorpay tells the shop directly, without the customer's phone.
- [ ] Put a CDN such as Cloudflare (free plan) in front of the site before promoting it on Instagram. It
  serves photos and page files from servers near each visitor, so a sudden crowd mostly never reaches
  your own server (then set `TRUST_PROXY=true`).
- [ ] Razorpay: make one full **test-mode payment** on the hosted site and confirm the order shows "Payment received". Add the webhook `https://your-domain/api/webhooks/razorpay` (events `payment.captured`, `order.paid`). Only then switch to live keys.
- [ ] Google sign-in: add the live `https://` address to the client ID's "Authorized JavaScript origins", then sign in once as a customer and once on `/admin` on the live site.
- [ ] Backups: automatic every 24 hours while the site runs (point `BACKUP_DIR` at a second disk if the host has one), plus a regular copy kept off that disk (see "Back up your shop's data"). The database holds customer names, phones and addresses - keep it private.
- [ ] Uptime monitor on `https://your-domain/healthz`, and the order-email settings filled in so problem alerts reach you.
- [ ] Follow the deploy steps in [docs/OPERATIONS.md](docs/OPERATIONS.md) (checks, release tag, `npm ci --omit=dev`), and practise one restore.

## Real-world situations (what happens if...)

- **A customer double-taps Pay:** one order and one payment. Every answer the phone gets points to the same order.
- **Capital letters or spaces in an email:** saved in small letters, so order tracking works however it is typed.
- **Apostrophes and accents in names** (O'Brien, D'Souza, Hindi script): accepted everywhere. The PDF invoice
  shows Latin letters only, so a name in Hindi script appears as "?" there.
- **Photos straight from an iPhone:** iPhone Safari turns them into JPG by itself. On a computer, Safari converts
  HEIC files in the browser; other browsers ask for a JPG. Very large photos are shrunk before uploading.
- **"Reset my password":** there are no passwords. Customers sign in with Google (Google handles lost
  passwords) and can always order as a guest. If you lose your phone with the authenticator app, run
  `npm run admin-setup -- --reset` on the computer that runs the shop.
- **Different time zones:** order times are stored in world time (UTC). Customers see dates in their own time
  zone; the admin page, invoices and sales charts use India time.
- **Signal lost right after paying:** the payment is confirmed by Razorpay's webhook even if the phone never
  reports back, the confirmation email follows, and the shop remembers the order on that phone. Back at
  checkout the customer sees "Good news: order BB-... went through" instead of paying twice.
- **"Delete my account":** customers can do it themselves on the Your Account page. Orders stay as your
  sales records, unlinked from the account.
- **Sign in with Apple / "Hide My Email":** not offered (Google only, or guest checkout). A customer may type an
  Apple relay address (`...@privaterelay.appleid.com`) at checkout; Apple only forwards mail from senders the
  customer allowed, so order emails to such addresses may not arrive. Their order page and Track an Order
  still work.
- **A post goes viral:** see "Speed" below and the Cloudflare step in "Before going live".

## Speed

What is built in:

- JavaScript and CSS are bundled and minified automatically every time the site starts; the CSS
  is placed inside the page so nothing blocks the first paint.
- Everything text-based is sent compressed (Brotli / gzip).
- Photos are WebP in three sizes; the browser picks the smallest that looks sharp. Photos below
  the first screen load only as the visitor scrolls to them; the hover photo loads only on hover.
- Fonts are hosted on the site itself and trimmed to the characters the site uses.
- Photos, fonts and bundles are cached by the browser for a year (their addresses change
  automatically whenever the file changes, so updates still show immediately).
- There are no plugins or trackers. The only outside scripts are Razorpay's, loaded only at the
  moment a customer pays, and Google's sign-in, loaded only when a sign-in button is shown.

Measured with Google Lighthouse (simulated mid-range phone on slow 4G, stand-in photos, site
running on this computer): performance 95-98, main content visible in 1.8-2.3 seconds on the
home, shop, product and checkout pages. Real-world speed also depends on your hosting, so
re-measure the live site at https://pagespeed.web.dev after launch.

**Crowds (load test on this laptop, one copy of the site, 180 connections at a time):** about 1,100 page
views a second (typically 0.15 s each), 900 photos a second and 2,000 live-visitor pings a second, with no
errors. In a rush of 2,000 people buying a product with 50 in stock, exactly 50 orders were saved and everyone
else was told it sold out, at about 600 checkouts a second. So 10,000 people arriving within a minute or two is
fine. 10,000 in the same second would wait in a queue for a few seconds. A CDN in front (see "Before going
live") takes most of that load off the server. Many people on one shared mobile-network address are not
treated as one person: the limits allow 30 orders per 10 minutes and 600 page requests a minute per address.
The admin page's live-visitor counter tracks at most 5,000 open tabs.

## How it is protected

- Prices and totals are always calculated on the server from `data/catalog.json`; anything the browser sends about price is ignored, and a mismatch is rejected.
- Every input is validated on the server (same rules as the browser, in `public/js/shared/rules.js`), with size limits and rate limits on every endpoint.
- All page content is HTML-escaped when rendered, and a strict Content-Security-Policy blocks inline and third-party scripts (only Razorpay's checkout and Google's sign-in button are allowed; the site's own stylesheet is allowed by its exact fingerprint).
- The site will not start in a way that is reachable from the internet unless it is in production mode with an https address, so sign-in cookies are always HTTPS-only when live.
- Customer and admin sessions are random tokens in HttpOnly cookies; the database stores only their hashes. The admin page needs your Gmail **and** an authenticator code, and logs every sign-in and change.
- Payments count only after Razorpay's signature is verified on the server (browser callback and webhook); the amount is checked against the order.
- Order pages use an unguessable 256-bit link, stored only as a hash. Order tracking needs the order number and the matching email, and is rate limited.
- Database queries are parameterised. Secrets live in `.env`, which is never served and is git-ignored.
- The file server only serves known file types from `public/` and rejects path tricks.

## Project layout

```
photos/                  your original photos (drop them here, or upload in /admin)
data/catalog.json        products, prices, shop settings (edit here or in /admin)
data/bunayi.db           orders, customers, sessions (private - back it up)
public/                  everything the browser loads
  css/styles.css         design system
  js/app.js              router and interactions
  js/views.js            pages          js/checkout.js   checkout flow
  js/account.js          customer sign-in, order history, saved address, bag sync
  js/ui.js               header, footer, bag drawer, search
  js/shared/rules.js     validation + pricing rules shared with the server
  admin/                 the admin page (/admin)
server/server.js         web server, API, security headers
server/lib/              settings, database, catalogue, Google sign-in + sessions (auth.js),
                         Razorpay, rate limiter (ratelimit.js) + optional Redis connection (redis.js),
                         photo optimiser, minifier, live visitors (presence.js), stock (stock.js),
                         order emails + PDF invoice (mail.js, invoice.js), log files, alerts and
                         automatic backups (ops.js), visitor statistics (analytics.js), search-engine tags (seo.js)
server/routes/           account.js (customer accounts, live-visitor pings),
                         admin*.js (admin page; admin-insights.js = dashboard numbers)
server/tools/            orders.js (order tool), admin-setup.js (authenticator setup), backup.js (backups),
                         serve.js (restart after a crash), check.js (checks before a deploy), loadtest.js
test/                    automated tests (*.test.js) and shared helpers
e2e/                     browser tests (real Chrome, Firefox and Safari's engine) + accessibility checks
docs/                    API.md (every API address), DATABASE.md (every table), OPERATIONS.md
                         (deploy, roll back, recover, monitor), and the technical report
.github/                 the project's GitHub page (README.md), the automatic test run (workflows/),
                         weekly update requests (dependabot.yml) and the pull-request checklist
```
