// What a customer and the owner actually do, in real browsers.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const state = () => JSON.parse(fs.readFileSync(path.join(here, '.state.json'), 'utf8'));
const isPhone = (page) => (page.viewportSize()?.width || 1200) < 900;

test('a customer finds a product, adds it to the bag and places an order', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/Bunayi Baby/);
  await page.goto('/product/berry-besties');
  await expect(page.getByRole('heading', { level: 1, name: 'Berry Besties' })).toBeVisible();
  await page.getByRole('button', { name: /Add to Cart/ }).click();
  await expect(page.getByRole('dialog', { name: 'Shopping bag' })).toBeVisible();
  await page.goto('/checkout');
  const form = page.locator('[data-checkout]');

  await form.getByLabel('Full name').fill("Asha O'Brien");
  await form.getByLabel('Email').fill('Asha@Example.com');
  await form.getByLabel('Mobile number').fill('98765 43210');
  await form.getByLabel(/House \/ flat|Address/).first().fill('12 Lake View Road');
  await form.getByLabel('City').fill('Pune');
  await form.getByLabel('State').selectOption('Maharashtra');
  await form.getByLabel('PIN code').fill('411001');
  await page.getByRole('button', { name: 'Send Order Request' }).click();

  await expect(page).toHaveURL(/\/order\/[A-Za-z0-9_-]{43}$/);
  await expect(page.getByText(/BB-[A-Z0-9]{8}/).first()).toBeVisible();
  await expect(page.locator('[data-count="cart"]')).toBeHidden(); // the bag was emptied
});

test('stock: a sold-out product cannot be bought, and "only 2 left" is shown', async ({ page }) => {
  await page.goto('/product/sunny-side');
  await expect(page.getByText(/sold out/i).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /Add to Cart/ })).toHaveCount(0);
  await page.goto('/product/little-blooms');
  await expect(page.getByText('Only 2 left')).toBeVisible();
});

test('form checks: wrong details are pointed out before anything is sent', async ({ page }) => {
  await page.goto('/product/berry-besties');
  await page.getByRole('button', { name: /Add to Cart/ }).click();
  await page.goto('/checkout');
  const form = page.locator('[data-checkout]');
  await form.getByLabel('Email').fill('not-an-email');
  await form.getByLabel('PIN code').fill('12');
  await page.getByRole('button', { name: 'Send Order Request' }).click();
  await expect(page.getByText('Please enter a valid email address.')).toBeVisible();
  await expect(page.getByText('Please enter a valid 6-digit PIN code.')).toBeVisible();
  await expect(page).toHaveURL(/\/checkout$/);
});

test('the Custom Orders page opens an Instagram message', async ({ page }) => {
  await page.goto('/custom-orders');
  await expect(page.getByRole('heading', { level: 1, name: 'Custom Orders' })).toBeVisible();
  await expect(page.getByRole('link', { name: /Message us on Instagram/ })).toHaveAttribute('href', /^https:\/\/ig\.me\/m\//);
});

test('navigation works on every screen size (menu button on phones)', async ({ page }) => {
  await page.goto('/');
  if (isPhone(page)) {
    await page.getByRole('button', { name: 'Open menu' }).click();
    await page.getByRole('dialog', { name: 'Menu' }).getByRole('link', { name: 'Custom Orders' }).click();
  } else {
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Custom Orders' }).click();
  }
  await expect(page).toHaveURL(/\/custom-orders$/);
  // Nothing on the page is wider than the screen.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

for (const url of ['/', '/shop', '/product/berry-besties', '/custom-orders', '/checkout', '/account', '/faqs']) {
  test(`accessibility: no serious problems on ${url}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' }); // no fade-in: colours are judged in their final state
    await page.goto(url);
    await page.waitForLoadState('networkidle');
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    expect(serious.map((v) => `${v.id}: ${v.help} (${v.nodes.length}x) e.g. ${v.nodes[0]?.target}`)).toEqual([]);
  });
}

test('the owner changes a stock count on the admin page', async ({ page, context }) => {
  test.skip(isPhone(page), 'the admin page is checked on desktop browsers');
  const { base, adminCookie } = state();
  await context.addCookies([{ name: 'bb_admin', value: adminCookie, url: base }]);
  await page.goto('/admin');
  await page.getByRole('button', { name: 'Products & prices' }).click();
  await page.getByText('Berry Besties', { exact: true }).click();
  await page.getByLabel('Number in stock').fill('5');
  await page.getByRole('button', { name: 'Save product' }).click();
  await expect(page.getByText(/· 5 in stock/)).toBeVisible();
  // The shop shows the new count straight away.
  const catalog = await (await page.request.get('/api/catalog')).json();
  expect(catalog.products.find((p) => p.id === 'berry-besties').stockLeft).toBe(5);
});
