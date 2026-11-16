// Order emails: a confirmation when an order is paid (or requested), and the invoice (PDF attached)
// when the owner marks it delivered.
//
// Emails never slow down or break an order. Each one is first written to the `email_outbox` table
// (one row per order and kind, so nothing is ever sent twice), then sent in the background. If the
// mail service is down the row stays and is retried later with longer and longer waits.
import { buildInvoicePdf, rupees } from './invoice.js';

export const EMAIL_KINDS = ['confirmation', 'invoice'];
const MAX_ATTEMPTS = 6;
const RETRY_MINUTES = [1, 5, 30, 120, 720]; // wait before the 2nd, 3rd, ... try

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const maskEmail = (e) => String(e || '').replace(/^(.)[^@]*(@.*)$/, '$1***$2');

/** Sends through any SMTP service (Gmail, Brevo, ...). nodemailer is loaded only when email is switched on. */
export function createSmtpSender(cfg) {
  let transport = null;
  return async function send(message) {
    if (!transport) {
      const { default: nodemailer } = await import('nodemailer');
      transport = nodemailer.createTransport({
        host: cfg.host, port: cfg.port,
        secure: cfg.port === 465, // 465 = encrypted from the first byte; other ports must upgrade (STARTTLS)
        requireTLS: cfg.port !== 465, // never send the password or customer details unencrypted
        auth: { user: cfg.user, pass: cfg.pass },
        connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000,
      });
    }
    await transport.sendMail(message);
  };
}

/** The words of each email. Everything from the order is escaped before it goes into HTML. */
export function buildEmail(kind, order, { store, from, publicOrigin = '' }) {
  let items = [];
  try { items = JSON.parse(order.items_json); } catch { /* keep empty */ }
  const first = String(order.name).split(' ')[0];
  const shop = store.name || 'Bunayi Baby';
  const requested = order.mode !== 'razorpay';
  const track = publicOrigin ? `${publicOrigin}/account` : '';

  const intro = kind === 'invoice'
    ? `Your order ${order.ref} has been delivered. Your invoice is attached to this email as a PDF.`
    : requested
      ? `We have received your order request ${order.ref}. We will get in touch soon to confirm it and arrange payment.`
      : `Thank you! We have received your payment for order ${order.ref} and will start making it with love.`;
  const outro = kind === 'invoice'
    ? 'We hope it brings a little joy to your day. Thank you for supporting handmade!'
    : (store.deliveryNote || 'Every piece is handmade, so please allow a little time before it ships.');

  const lineText = (l) => `${l.qty} x ${l.name}${l.variantLabel ? ` (${l.variantLabel})` : ''} - ${rupees(l.lineTotal)}`;
  const text = [
    `Hi ${first},`, '', intro, '',
    ...items.map(lineText), '',
    `Subtotal: ${rupees(order.subtotal)}`,
    `Shipping: ${order.shipping ? rupees(order.shipping) : 'Free'}`,
    `Total: ${rupees(order.total)}`, '',
    `Delivering to: ${[order.line1, order.line2, order.city, `${order.state} ${order.pincode}`].filter(Boolean).join(', ')}`, '',
    outro,
    ...(track ? ['', `Check on your order any time: ${track} (order number ${order.ref})`] : []),
    ...(store.contactEmail ? ['', `Questions? Just reply to this email or write to ${store.contactEmail}.`] : []),
    '', `With love,`, shop,
  ].join('\n');

  const cell = 'padding:6px 0;border-bottom:1px solid #eee4d6';
  const html = `<!doctype html><html><body style="margin:0;background:#fff9f1;font-family:Arial,Helvetica,sans-serif;color:#4e3a30">
<div style="max-width:560px;margin:0 auto;padding:28px 20px">
<h1 style="font-size:22px;margin:0 0 4px">${esc(shop)}</h1>
<p style="margin:0 0 20px;color:#8a7468;font-size:13px">Order ${esc(order.ref)}</p>
<p>Hi ${esc(first)},</p>
<p>${esc(intro)}</p>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-size:14px;margin:16px 0">
${items.map((l) => `<tr><td style="${cell}">${esc(l.qty)} &times; ${esc(l.name)}${l.variantLabel ? ` <span style="color:#8a7468">(${esc(l.variantLabel)})</span>` : ''}</td><td align="right" style="${cell}">${esc(rupees(l.lineTotal))}</td></tr>`).join('\n')}
<tr><td style="padding:6px 0">Subtotal</td><td align="right" style="padding:6px 0">${esc(rupees(order.subtotal))}</td></tr>
<tr><td style="padding:6px 0">Shipping</td><td align="right" style="padding:6px 0">${order.shipping ? esc(rupees(order.shipping)) : 'Free'}</td></tr>
<tr><td style="padding:8px 0;font-weight:bold;border-top:2px solid #4e3a30">Total</td><td align="right" style="padding:8px 0;font-weight:bold;border-top:2px solid #4e3a30">${esc(rupees(order.total))}</td></tr>
</table>
<p style="font-size:14px"><strong>Delivering to:</strong><br>${[order.name, order.line1, order.line2, `${order.city}, ${order.state} ${order.pincode}`].filter(Boolean).map(esc).join('<br>')}</p>
<p>${esc(outro)}</p>
${track ? `<p style="font-size:14px">Check on your order any time at <a href="${esc(track)}" style="color:#b0475a">${esc(track)}</a> with order number ${esc(order.ref)}.</p>` : ''}
${store.contactEmail ? `<p style="font-size:14px">Questions? Just reply to this email.</p>` : ''}
<p>With love,<br>${esc(shop)}</p>
</div></body></html>`;

  const message = {
    from, to: order.email,
    ...(store.contactEmail ? { replyTo: store.contactEmail } : {}),
    subject: kind === 'invoice' ? `Your invoice for order ${order.ref}` : requested ? `We got your order request ${order.ref}` : `Order ${order.ref} confirmed`,
    text, html,
  };
  if (kind === 'invoice') {
    message.attachments = [{ filename: `invoice-${order.ref}.pdf`, content: buildInvoicePdf({ order, store }), contentType: 'application/pdf' }];
  }
  return message;
}

/**
 * `send(message)` delivers one email (null = email is switched off: nothing is queued or sent).
 * Returns { enabled, queue(orderId, kind), drain(), forOrder(orderId), start(), stop() }.
 */
export function createMailer(raw, { send = null, from = '', publicOrigin = '', getStore, log = console, now = () => Date.now() }) {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS email_outbox (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at TEXT NOT NULL,
      sent_at TEXT,
      last_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      UNIQUE (order_id, kind)
    );
  `);
  const q = {
    add: raw.prepare('INSERT OR IGNORE INTO email_outbox (order_id, kind, next_at, created_at) VALUES (?, ?, ?, ?)'),
    due: raw.prepare('SELECT * FROM email_outbox WHERE sent_at IS NULL AND attempts < ? AND next_at <= ? ORDER BY id LIMIT 20'),
    sent: raw.prepare("UPDATE email_outbox SET sent_at = ?, attempts = attempts + 1, last_error = '' WHERE id = ?"),
    failed: raw.prepare('UPDATE email_outbox SET attempts = attempts + 1, next_at = ?, last_error = ? WHERE id = ?'),
    order: raw.prepare('SELECT * FROM orders WHERE id = ?'),
    forOrder: raw.prepare('SELECT kind, attempts, sent_at, last_error FROM email_outbox WHERE order_id = ? ORDER BY id'),
    recentTo: raw.prepare(`SELECT COUNT(*) AS n FROM email_outbox e JOIN orders o ON o.id = e.order_id
      WHERE o.email = ? AND e.kind = ? AND e.created_at > ?`),
  };
  const iso = (ms) => new Date(ms).toISOString();
  const enabled = typeof send === 'function';
  let running = null;
  let timer = null;

  async function sendDue() {
    let sentCount = 0;
    for (const row of q.due.all(MAX_ATTEMPTS, iso(now()))) {
      const order = q.order.get(row.order_id);
      if (!order) { q.failed.run(iso(now()), 'order no longer exists', row.id); continue; }
      try {
        await send(buildEmail(row.kind, order, { store: getStore(), from, publicOrigin }));
        q.sent.run(iso(now()), row.id);
        sentCount += 1;
        log.info(`[email] ${row.kind} for ${order.ref} sent to ${maskEmail(order.email)}`);
      } catch (err) {
        const wait = RETRY_MINUTES[Math.min(row.attempts, RETRY_MINUTES.length - 1)];
        const last = row.attempts + 1 >= MAX_ATTEMPTS;
        q.failed.run(iso(now() + wait * 60_000), String(err.message || err).slice(0, 300), row.id);
        log.warn(`[email] ${row.kind} for ${order.ref} was not sent (${String(err.message || err).slice(0, 120)}) - ${last ? 'giving up' : `trying again in ${wait} min`}`);
      }
    }
    return sentCount;
  }

  /** Sends everything that is due. Calls made while one is running wait for it and then run again. */
  function drain() {
    if (!enabled) return Promise.resolve(0);
    running = (running || Promise.resolve()).then(sendDue, sendDue).catch((err) => { log.error(`[email] ${err.message}`); return 0; });
    return running;
  }

  return {
    enabled,
    /** Remembers that this order needs this email, then sends in the background. Never throws. */
    queue(orderId, kind) {
      if (!enabled || !EMAIL_KINDS.includes(kind)) return false;
      try {
        const added = q.add.run(orderId, kind, iso(now()), iso(now())).changes === 1;
        if (added) setImmediate(() => { drain(); });
        return added;
      } catch (err) { log.error(`[email] could not queue ${kind}: ${err.message}`); return false; }
    },
    drain,
    /** How many emails of this kind were queued for this address in the last `minutes`. */
    recentTo: (email, kind, minutes) => (enabled ? q.recentTo.get(email, kind, iso(now() - minutes * 60_000)).n : 0),
    forOrder: (orderId) => q.forOrder.all(orderId).map((r) => ({ kind: r.kind, sentAt: r.sent_at || '', attempts: r.attempts, error: r.sent_at ? '' : r.last_error, gaveUp: !r.sent_at && r.attempts >= MAX_ATTEMPTS })),
    /** Retries waiting emails once a minute (the real server only; tests call drain() themselves). */
    start() { if (enabled && !timer) { timer = setInterval(() => { drain(); }, 60_000); timer.unref(); drain(); } },
    stop() { clearInterval(timer); timer = null; },
  };
}
