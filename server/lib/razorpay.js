import crypto from 'node:crypto';

const hmacHex = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');

/** Constant-time comparison of two hex strings. */
function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !/^[a-f0-9]{64}$/.test(b)) return false;
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * Minimal Razorpay client (Orders API + signature checks). No SDK needed.
 * The key secret never leaves the server.
 */
export function createRazorpay(cfg, fetchImpl = fetch) {
  const auth = 'Basic ' + Buffer.from(`${cfg.keyId}:${cfg.keySecret}`).toString('base64');
  return {
    keyId: cfg.keyId,
    hasWebhookSecret: Boolean(cfg.webhookSecret),

    async createOrder({ amountPaise, receipt }) {
      const res = await fetchImpl('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`Razorpay order request failed (HTTP ${res.status})`);
      const data = await res.json();
      if (typeof data?.id !== 'string' || !/^order_[A-Za-z0-9]{6,40}$/.test(data.id) || data.amount !== amountPaise || data.currency !== 'INR') {
        throw new Error('Razorpay returned an unexpected order');
      }
      return data.id;
    },

    /** Checkout success signature: HMAC(order_id|payment_id, key secret). */
    verifyPayment(orderId, paymentId, signature) {
      return safeEqualHex(hmacHex(cfg.keySecret, `${orderId}|${paymentId}`), signature);
    },

    /** Webhook signature: HMAC(raw request body, webhook secret). */
    verifyWebhook(rawBody, signature) {
      if (!cfg.webhookSecret) return false;
      return safeEqualHex(hmacHex(cfg.webhookSecret, rawBody), signature);
    },
  };
}
