// Owner tool. Usage:
//   npm run orders                     list recent orders
//   npm run orders show BB-XXXXXXXX    full details of one order
//   npm run orders set BB-XXXXXXXX shipped
//   npm run orders subscribers         newsletter sign-ups
import { config } from '../lib/config.js';
import { openDb, ORDER_STATUSES } from '../lib/db.js';
import { TRANSITIONS } from '../routes/admin.js';

const db = openDb(config.dbFile);
const [cmd = 'list', a, b] = process.argv.slice(2);
// Strip anything that could mess with the terminal before printing customer-typed text.
const safe = (v) => String(v ?? '').replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ');
const inr = (n) => `Rs ${n.toLocaleString('en-IN')}`;

if (cmd === 'list') {
  const rows = db.listOrders(50);
  if (!rows.length) console.log('No orders yet.');
  for (const o of rows) console.log(`${o.ref}  ${o.created_at.slice(0, 16).replace('T', ' ')}  ${o.status.padEnd(15)}  ${inr(o.total).padStart(10)}  ${safe(o.name)}`);
} else if (cmd === 'show' && a) {
  const o = db.byRef(a.toUpperCase());
  if (!o) { console.log('Order not found.'); } else {
    console.log(`Order ${o.ref} - ${o.status} (${o.mode})`);
    console.log(`Placed:  ${o.created_at}`);
    console.log(`Name:    ${safe(o.name)}\nEmail:   ${safe(o.email)}\nPhone:   ${safe(o.phone)}`);
    console.log(`Address: ${safe([o.line1, o.line2, o.city, o.state, o.pincode].filter(Boolean).join(', '))}`);
    if (o.notes) console.log(`Note:    ${safe(o.notes)}`);
    for (const l of JSON.parse(o.items_json)) console.log(`  ${l.qty} x ${safe(l.name)}${l.variantLabel ? ` (${safe(l.variantLabel)})` : ''}  ${inr(l.lineTotal)}`);
    console.log(`Subtotal ${inr(o.subtotal)} + shipping ${inr(o.shipping)} = ${inr(o.total)}`);
    if (o.razorpay_payment_id) console.log(`Razorpay payment: ${o.razorpay_payment_id}`);
  }
} else if (cmd === 'set' && a && b) {
  // Same rules as the admin page: only sensible next steps, and never "paid" by hand
  // (an order becomes paid only when Razorpay's signature has been verified).
  const o = db.byRef(a.toUpperCase());
  const allowed = o ? TRANSITIONS[o.status] || [] : [];
  if (!ORDER_STATUSES.includes(b)) console.log(`Status must be one of: ${ORDER_STATUSES.join(', ')}`);
  else if (!o) console.log('Order not found.');
  else if (!allowed.includes(b)) {
    console.log(`An order that is "${o.status}" cannot be changed to "${b}".`);
    console.log(allowed.length ? `Allowed next: ${allowed.join(', ')}` : 'This order is final and cannot be changed.');
    process.exitCode = 1;
  } else console.log(db.setStatus(o.ref, b) ? `Updated ${o.ref} to ${b}.` : 'Order not found.');
} else if (cmd === 'subscribers') {
  for (const s of db.listSubscribers()) console.log(`${s.created_at.slice(0, 10)}  ${safe(s.email)}`);
} else {
  console.log('Usage: npm run orders [list | show <ref> | set <ref> <status> | subscribers]');
}
db.close();
