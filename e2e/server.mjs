// The shop the browser tests run against: a THROWAWAY copy (temporary data folder, copy of public/,
// fake Google sign-in, no real settings, no emails). Serves the minified bundles, like the live site.
// Started by playwright.config.js; writes the admin test session to e2e/.state.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, TEST_CLIENT_ID, ADMIN_EMAIL, ADMIN_TOTP_SECRET, quiet, fakeGoogle, totp } from '../test/helpers.js';
import { createApp } from '../server/server.js';
import { buildAssets } from '../server/lib/assets.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.E2E_PORT || 3301);
const base = `http://127.0.0.1:${PORT}`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bunayi-e2e-'));
const publicDir = path.join(dir, 'public');
fs.cpSync(path.join(ROOT, 'public'), publicDir, { recursive: true, filter: (src) => !src.includes(`${path.sep}dist`) });
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'catalog.json'), 'utf8'));
catalog.store.pricesFinal = true; // ordering open (as order requests: no payment service in tests)
catalog.store.shipping = { flatFee: 60, freeAbove: 500 };
for (const p of catalog.products) p.inStock = true;
fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(catalog, null, 2));

const google = fakeGoogle();
const app = createApp({
  log: quiet, fetch: google.fetchImpl, mailer: null, photosDir: path.join(dir, 'photos'),
  config: {
    dataDir: dir, catalogFile: path.join(dir, 'catalog.json'), dbFile: path.join(dir, 'e2e.db'), publicDir,
    razorpay: null, allowOrderRequests: true, paymentsEnabled: true, publicOrigin: '', isProd: false, trustProxy: false,
    googleClientId: TEST_CLIENT_ID, admin: { email: ADMIN_EMAIL, totpSecret: ADMIN_TOTP_SECRET },
    redisUrl: '', mail: null, emailsEnabled: true, stockHoldMinutes: 15, backupEveryHours: 0, logKeepDays: 0,
  },
});
app.setAssets(await buildAssets({ publicDir, log: quiet }));
// Stock for the tests: one product sold out, one with only 2 left.
app.stock.set('sunny-side', 0);
app.stock.set('little-blooms', 2);
await new Promise((r) => app.server.listen({ port: PORT, host: '127.0.0.1' }, r));

// A full admin session for the admin tests (fake Google account + the test authenticator secret).
const post = (url, body, cookie = '') => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie }, body: JSON.stringify(body) });
const cookieOf = (res, fallback) => res.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('bb_admin=') && c.length > 9) || fallback;
const pending = cookieOf(await post('/api/admin/login', { credential: google.signAdmin() }), '');
const full = cookieOf(await post('/api/admin/verify-code', { code: totp(ADMIN_TOTP_SECRET) }, pending), pending);
fs.writeFileSync(path.join(here, '.state.json'), JSON.stringify({ base, adminCookie: full.split('=')[1] }));
console.log(`E2E shop ready at ${base}`);

const stop = () => { app.server.closeAllConnections(); app.server.close(() => { fs.rmSync(dir, { recursive: true, force: true }); process.exit(0); }); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
