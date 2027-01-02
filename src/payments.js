import crypto from 'node:crypto';

/**
 * Zero-dependency Stripe Checkout & Webhook Signature Verification (Node native fetch + crypto).
 * When STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET are both configured, live payments activate;
 * otherwise the game stays in Beta Credits mode seamlessly.
 */

export function isStripeConfigured() {
  return Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET);
}

export async function createStripeCheckoutSession({
  title,
  description = '',
  amountCents,
  successUrl,
  cancelUrl,
  metadata = {}
}) {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    return { ok: false, reason: 'Stripe secret key is not configured.' };
  }

  const cents = Math.round(Number(amountCents) || 0);
  if (cents < 50) {
    return { ok: false, reason: 'Stripe minimum charge is $0.50 (50 cents).' };
  }
  if (!title || !successUrl || !cancelUrl) {
    return { ok: false, reason: 'Missing required Checkout Session fields.' };
  }

  const params = new URLSearchParams();
  params.set('mode', 'payment');
  params.set('success_url', String(successUrl));
  params.set('cancel_url', String(cancelUrl));
  params.set('line_items[0][price_data][currency]', 'usd');
  params.set('line_items[0][price_data][unit_amount]', String(cents));
  params.set('line_items[0][price_data][product_data][name]', String(title).slice(0, 120));
  if (description) {
    params.set('line_items[0][price_data][product_data][description]', String(description).slice(0, 300));
  }
  params.set('line_items[0][quantity]', '1');

  for (const [key, val] of Object.entries(metadata || {})) {
    if (val === undefined || val === null) continue;
    params.set(`metadata[${key}]`, String(val).slice(0, 450));
  }

  try {
    const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: params.toString(),
      signal: AbortSignal.timeout(10_000)
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.id || !data?.url) {
      return {
        ok: false,
        reason: data?.error?.message || `Stripe Checkout error (HTTP ${res.status})`
      };
    }

    return { ok: true, id: data.id, url: data.url };
  } catch (err) {
    return { ok: false, reason: err?.message || 'Failed to reach Stripe API.' };
  }
}

export function verifyStripeWebhookSignature(
  rawBodyBuffer,
  sigHeader,
  secret,
  toleranceSec = 300
) {
  if (!secret) {
    return { ok: false, reason: 'Missing Stripe webhook secret.' };
  }
  if (!sigHeader || typeof sigHeader !== 'string') {
    return { ok: false, reason: 'Missing Stripe-Signature header.' };
  }
  if (rawBodyBuffer == null) {
    return { ok: false, reason: 'Missing raw webhook body.' };
  }

  const rawBuf = Buffer.isBuffer(rawBodyBuffer)
    ? rawBodyBuffer
    : Buffer.from(String(rawBodyBuffer), 'utf8');

  let timestamp = null;
  const v1Sigs = [];
  for (const part of sigHeader.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') {
      const parsed = Number(v);
      if (Number.isFinite(parsed) && Math.floor(parsed) === parsed) {
        timestamp = parsed;
      }
    } else if (k === 'v1' && v) {
      v1Sigs.push(v);
    }
  }

  if (timestamp == null || v1Sigs.length === 0) {
    return { ok: false, reason: 'Malformed Stripe-Signature header.' };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestamp) > toleranceSec) {
    return { ok: false, reason: 'Stripe webhook timestamp outside tolerance window.' };
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.`)
    .update(rawBuf)
    .digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  for (const sig of v1Sigs) {
    if (!/^[0-9a-f]+$/i.test(sig) || sig.length !== expectedHex.length) continue;
    const sigBuf = Buffer.from(sig, 'hex');
    if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(expectedBuf, sigBuf)) {
      return { ok: true };
    }
  }

  return { ok: false, reason: 'Stripe webhook signature mismatch.' };
}
