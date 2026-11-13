// Shared by the browser AND the server, so both apply exactly the same rules.
// The server is always the authority: it re-runs everything here on every order.

export const STATES = [
  'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh', 'Goa', 'Gujarat',
  'Haryana', 'Himachal Pradesh', 'Jharkhand', 'Karnataka', 'Kerala', 'Madhya Pradesh',
  'Maharashtra', 'Manipur', 'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Punjab', 'Rajasthan',
  'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
  'Andaman and Nicobar Islands', 'Chandigarh', 'Dadra and Nagar Haveli and Daman and Diu',
  'Delhi', 'Jammu and Kashmir', 'Ladakh', 'Lakshadweep', 'Puducherry',
];

export const MAX_CART_LINES = 30;

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M} .'’-]*$/u;
const UNSAFE_RE = /[<>{}\\`]/;

/** Trim, normalise and strip control / invisible direction characters. Non-strings become ''. */
export function cleanText(v) {
  if (typeof v !== 'string') return '';
  return v
    .normalize('NFC')
    .replace(/\p{Cf}/gu, '') // invisible formatting / text-direction characters
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ') // control characters and line separators
    .replace(/\s+/g, ' ')
    .trim();
}

export function normaliseEmail(v) {
  const s = cleanText(v).toLowerCase();
  return s.length <= 254 && EMAIL_RE.test(s) ? s : null;
}

/** Returns the 10-digit Indian mobile number, or null. */
export function normalisePhone(v) {
  const s = cleanText(v).replace(/[\s\-()]/g, '');
  const m = /^(?:\+?91|0)?([6-9]\d{9})$/.exec(s);
  return m ? m[1] : null;
}

function text(input, key, label, { min, max, required = true, pattern }, values, errors) {
  const s = cleanText(input?.[key]);
  if (!s) {
    if (required) errors[key] = `Please enter your ${label}.`;
    else values[key] = '';
    return;
  }
  if (s.length < min || s.length > max) { errors[key] = `Your ${label} should be ${min}-${max} characters.`; return; }
  if (UNSAFE_RE.test(s) || (pattern && !pattern.test(s))) { errors[key] = `Please check your ${label} - it has characters we can't accept.`; return; }
  values[key] = s;
}

/** Validates customer + shipping details. Returns { ok, values, errors }. */
export function validateDetails(input) {
  const values = {};
  const errors = {};
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};

  text(src, 'name', 'full name', { min: 2, max: 80, pattern: NAME_RE }, values, errors);

  const email = normaliseEmail(src.email);
  if (email) values.email = email; else errors.email = 'Please enter a valid email address.';

  const phone = normalisePhone(src.phone);
  if (phone) values.phone = phone; else errors.phone = 'Please enter a valid 10-digit Indian mobile number.';

  text(src, 'line1', 'address', { min: 5, max: 120 }, values, errors);
  text(src, 'line2', 'landmark', { min: 2, max: 120, required: false }, values, errors);
  text(src, 'city', 'city', { min: 2, max: 60 }, values, errors);

  const state = cleanText(src.state);
  if (STATES.includes(state)) values.state = state; else errors.state = 'Please choose your state.';

  const pincode = cleanText(src.pincode);
  if (/^[1-9]\d{5}$/.test(pincode)) values.pincode = pincode; else errors.pincode = 'Please enter a valid 6-digit PIN code.';

  text(src, 'notes', 'note', { min: 1, max: 300, required: false }, values, errors);

  return { ok: Object.keys(errors).length === 0, values, errors };
}

/** Shipping fee in rupees for a subtotal. */
export function shippingFor(subtotal, shipping) {
  if (!(subtotal > 0)) return 0;
  if (shipping.freeAbove > 0 && subtotal >= shipping.freeAbove) return 0;
  return shipping.flatFee;
}

/**
 * Turns raw cart items [{ id, variantId, qty }] into priced lines using the catalogue.
 * Anything unknown, sold out, malformed or over the limit makes the whole cart invalid.
 * Prices always come from `productsById` - never from the cart itself.
 */
export function priceCart(items, productsById, maxQty) {
  if (!Array.isArray(items) || items.length === 0) return { ok: false, error: 'Your bag is empty.' };
  if (items.length > MAX_CART_LINES) return { ok: false, error: 'Too many different items in the bag.' };

  const merged = new Map();
  for (const it of items) {
    if (!it || typeof it !== 'object' || typeof it.id !== 'string') return { ok: false, error: 'The bag contains an invalid item.' };
    const product = productsById.get(it.id);
    if (!product) return { ok: false, error: 'An item in your bag is no longer available.' };
    if (!product.inStock) return { ok: false, error: `${product.name} is currently sold out.` };
    if (!Number.isInteger(it.qty) || it.qty < 1) return { ok: false, error: 'The bag contains an invalid quantity.' };

    let variant = null;
    if (product.variants.length > 0) {
      variant = product.variants.find((v) => v.id === it.variantId) || null;
      if (!variant) return { ok: false, error: `Please choose an option for ${product.name}.` };
    } else if (it.variantId !== undefined && it.variantId !== null && it.variantId !== '') {
      return { ok: false, error: 'The bag contains an invalid option.' };
    }

    const key = `${product.id}::${variant ? variant.id : ''}`;
    const prev = merged.get(key);
    const qty = (prev ? prev.qty : 0) + it.qty;
    if (qty > maxQty) return { ok: false, error: `You can order up to ${maxQty} of ${product.name}.` };
    merged.set(key, {
      key,
      id: product.id,
      name: product.name,
      subtitle: product.subtitle,
      variantId: variant ? variant.id : '',
      variantLabel: variant ? variant.label : '',
      unitPrice: product.price,
      qty,
      lineTotal: product.price * qty,
    });
  }

  const lines = [...merged.values()];
  const subtotal = lines.reduce((sum, l) => sum + l.lineTotal, 0);
  return { ok: true, lines, subtotal };
}
