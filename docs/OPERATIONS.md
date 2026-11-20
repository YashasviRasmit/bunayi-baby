# Bunayi Baby - running the shop: deploy, roll back, recover, monitor

The steps to follow when putting the shop online, updating it, undoing a bad update, or recovering from a
disaster. Written for the shop owner: each step says what to type and what you should see.

**Where things are**

| What | Where | Safe copy |
| --- | --- | --- |
| The code | GitHub (`main` branch) | GitHub itself |
| Products, prices, settings | `data/catalog.json` | Automatic backups, plus `data/catalog-backups/` after each admin save |
| Orders, customers, sessions | `data/bunayi.db` | Automatic backups in `data/backups/` (every 24 h, newest 14) |
| Original photos | `photos/` | **Only on your computer**: copy this folder somewhere safe yourself |
| Secrets | `.env` | **Only on your computer and the host**: keep a copy in a password manager |
| Log files | `data/logs/` (30 days) | Not needed for recovery |

## 1. Before every deploy: the checks

Never deploy code whose checks are red.
1. On GitHub, open the pull request and confirm every check is green: tests, Redis + coverage, and
   browser tests. (GitHub cannot enforce this on a free private repository, so it is a rule to keep.)
2. On the computer you deploy from, run:

   ```bash
   npm run check
   ```

   It checks the browser files, looks for vulnerable packages and runs all tests. It ends with
   `All checks passed - safe to deploy.`, or names what failed.
3. Make a fresh backup of the live data:

   ```bash
   npm run backup
   ```

## 2. Deploying (first time and every update)

The shop is a plain Node.js program. Any host that runs Node.js 22.13 or newer with a **persistent disk**
works, for example a small VPS, Render or Railway with a disk attached. Steps:

1. **First time only:**
   - Create the `.env` on the host. Start from `.env.example` and fill in the "Before going live" list in
     `README.md`: `NODE_ENV=production`, `HOST=0.0.0.0`, `PUBLIC_ORIGIN=https://your-domain`,
     `TRUST_PROXY=true`, Razorpay keys, Google client ID, the admin settings and email.
   - Set `DATA_DIR` to the persistent disk (for example `/var/data/bunayi`). Copy `data/catalog.json` there,
     plus `data/bunayi.db` if you already have orders.
2. **Mark the version** you are about to deploy, so it can be found again for a rollback:

   ```bash
   git tag release-2026-11-21
   ```

   ```bash
   git push origin release-2026-11-21
   ```

3. **Get the code onto the host** (git pull, or the host's "deploy from GitHub" button), then install exactly
   the locked packages:

   ```bash
   npm ci --omit=dev
   ```

4. **Start or restart the site** with `npm start`. Hosting services restart it by themselves if it ever
   stops. On your own computer, use `npm run serve` instead, which restarts the site automatically after a crash.
5. **Check it:**
   - `https://your-domain/healthz` shows `ok`.
   - The shop opens and a product page shows its photos.
   - The admin page's **Dashboard → Site health** says "Everything is working".

Database changes are applied automatically when the new version starts. They only ever **add** tables or
columns, so the data stays readable by the previous version.

## 3. Rolling back a bad update

When an update misbehaves, go back to the last version that worked. **Your data stays as it is**: orders
placed in between are kept.

1. Find the last good release tag:

   ```bash
   git tag --list "release-*"
   ```

2. Deploy that version (on the host):

   ```bash
   git checkout release-2026-11-14
   ```

   ```bash
   npm ci --omit=dev
   ```

   Then restart the site and do the checks in step 2.5.
3. Fix the problem on a new branch. When it is fixed, tested and its checks are green, deploy normally.
   Run `git checkout main` on the host first.

Undoing a change on GitHub without deploying: open the merged pull request and press **Revert**. That
creates a new pull request that undoes it; its checks run as usual.

**Only restore the database too** if the bad update damaged data (rare, because changes only add things).
Then follow section 4: restoring loses the orders placed after that backup.

## 4. Disaster recovery

| What happened | What to do |
| --- | --- |
| The site stopped | Hosts restart it by themselves; on your computer, `npm run serve` does. If it keeps stopping, read the newest file in `data/logs/` (the last `ERROR` lines say why) or the alert email. |
| The database is damaged (`/healthz` says `unhealthy`, Site health says "NOT ANSWERING") | Restore the newest backup (below). |
| The catalogue file was broken by a hand edit | The site keeps using the last good version and logs the mistake. Fix it, or copy the newest file from `data/catalog-backups/`. |
| The computer or server is lost | Set up a new one (section 2), then restore the newest backup **from your off-computer copy**. |
| `.env` lost | Re-create it from your password-manager copy. If the admin authenticator secret is lost, run `npm run admin-setup -- --reset` and scan the new QR code. |
| A secret leaked (Razorpay key, email password) | Replace it at its source (Razorpay dashboard, Google account), update `.env`, restart. |

**Restoring a backup** (takes a few minutes):
1. Stop the site (Ctrl + C, or stop it on the host).
2. Rename the current `data/bunayi.db` to `bunayi-damaged.db` (keep it until you are sure).
3. Copy the newest good file from `data/backups/` (named like `bunayi-2026-11-20_08-00-00.db`) to
   `data/bunayi.db`. Also copy the matching `catalog-....json` to `data/catalog.json` if the catalogue
   was damaged too.
4. Start the site and check `/healthz`, the shop and the Dashboard.
5. Orders placed after that backup are not in it. Razorpay's dashboard lists every payment, so you can
   contact those customers.

**Practise it once** before you need it:
1. Make a folder `restore-test` next to `data`.
2. Copy a backup into it as `bunayi.db`, and the matching catalogue copy as `catalog.json`.
3. Start a copy of the shop on that folder, on another port so it doesn't clash with your normal one, and
   check that the orders are there.

In PowerShell (Windows):

```powershell
$env:DATA_DIR="restore-test"; $env:PORT="3301"; npm start
```

On Linux or macOS:

```bash
DATA_DIR=./restore-test PORT=3301 npm start
```

Stop it with Ctrl + C and delete the folder afterwards. It holds customer data.

**Keep a copy away from this computer.** Backups on the same disk do not help if that disk fails. Once a week,
copy `data/backups/`, `photos/` and your `.env` to a USB drive or a cloud folder you trust, or run:

```bash
npm run backup -- --to "E:\Bunayi backups"
```

## 5. Monitoring and alerts

What is built in:

- **Problem emails:** every error is logged and emailed to `ADMIN_EMAIL`, at most once an hour. This needs
  the order-email settings; `ALERT_EMAILS=off` turns it off.
- **Site health** on the Dashboard: database, last backup, emails waiting or failed, errors in the last
  24 hours with the latest messages.
- **Log files:** one per day in `data/logs/`, kept 30 days (`LOG_KEEP_DAYS`).
- **`/healthz`:** `200 ok` while the site and database work, `503` otherwise.

**Uptime monitoring** (tells you when the site is down, even at night). Set up once the site is live:
1. Create a free account at UptimeRobot (or a similar service).
2. Add an "HTTP(s)" monitor for `https://your-domain/healthz` that checks every 5 minutes, with alerts
   to your email or phone.
3. It emails you when the shop stops answering, and again when it is back.

## 6. Keeping packages up to date

- Dependabot opens a pull request every Monday for newer packages and GitHub Actions. It waits a week
  before proposing a brand-new release; security fixes come as soon as they are published.
- Merge a Dependabot pull request only when all its checks are green, then deploy as usual (section 2).
- Upgrade Node.js on the host when its version reaches end of life: Node 22 in April 2027, Node 24 in
  April 2028. The tests run on Node 22.13, 22.x and 24.x.

## 7. Handy commands

| Command | What it does |
| --- | --- |
| `npm start` | Runs the shop |
| `npm run serve` | Runs the shop and restarts it after a crash (your own computer) |
| `npm run check` | All checks before a deploy |
| `npm test` | Automated tests |
| `npm run test:e2e` | Browser tests (run `npx playwright install` once first) |
| `npm run test:coverage` | Tests, plus how much of the code they cover (fails below 90% of lines) |
| `npm run loadtest` | Crowd test on a throwaway copy |
| `npm run backup` | Backup now (`-- --to <folder>`, `-- --keep <n>`) |
| `npm run orders` | List orders (`show BB-...`, `set BB-... shipped`, `subscribers`) |
| `npm run admin-setup` | Admin authenticator setup / reset |
