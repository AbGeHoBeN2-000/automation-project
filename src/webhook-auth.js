'use strict';

// Webhook request checks: bearer token, custom header, or HMAC-SHA256 signature
// (GitHub style: X-Hub-Signature-256: sha256=<hex>, signs the raw body).
// With a timestamp header set, the signature covers "<timestamp>.<raw body>" and the
// timestamp must be within toleranceSec of now.

const crypto = require('node:crypto');
const { safeEqual } = require('./crypto');

function verifyWebhookRequest(auth, { headers, rawBody, secret }) {
  if (!auth || !auth.mode || auth.mode === 'none') return { ok: true };
  if (!secret) return { ok: false, status: 409, error: `Webhook secret "${auth.secretName || '?'}" is not set. Add it in Secrets.` };
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');

  if (auth.mode === 'bearer') {
    const m = /^Bearer\s+(.+)$/i.exec(String(headers.authorization || '').trim());
    if (!m) return { ok: false, status: 401, error: 'Missing Authorization: Bearer <token> header' };
    return safeEqual(m[1].trim(), secret) ? { ok: true } : { ok: false, status: 401, error: 'Bearer token is not valid' };
  }

  if (auth.mode === 'header') {
    const name = String(auth.headerName || '').toLowerCase();
    const given = headers[name];
    if (given === undefined || given === '') return { ok: false, status: 401, error: `Missing ${auth.headerName} header` };
    return safeEqual(String(given).trim(), secret) ? { ok: true } : { ok: false, status: 401, error: `${auth.headerName} header value is not valid` };
  }

  if (auth.mode === 'hmac') {
    const sigName = String(auth.headerName || 'X-Hub-Signature-256').toLowerCase();
    const given = String(headers[sigName] || '').trim();
    if (!given) return { ok: false, status: 401, error: `Missing ${auth.headerName || 'X-Hub-Signature-256'} header` };
    let signed = body;
    if (auth.timestampHeader) {
      const ts = String(headers[String(auth.timestampHeader).toLowerCase()] || '').trim();
      if (!/^\d+$/.test(ts)) return { ok: false, status: 401, error: `Missing or invalid ${auth.timestampHeader} header` };
      const tolerance = auth.toleranceSec ?? 300;
      if (tolerance > 0 && Math.abs(Date.now() / 1000 - Number(ts)) > tolerance) {
        return { ok: false, status: 401, error: 'Webhook timestamp is outside the allowed tolerance' };
      }
      signed = Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), body]);
    }
    const hex = crypto.createHmac('sha256', secret).update(signed).digest('hex');
    if (safeEqual(given, `sha256=${hex}`) || safeEqual(given, hex)) return { ok: true };
    return { ok: false, status: 401, error: 'Signature does not match' };
  }

  return { ok: false, status: 500, error: 'Unknown webhook auth mode' };
}

module.exports = { verifyWebhookRequest };
