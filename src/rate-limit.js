'use strict';

// Simple in-memory rate limiter (requests per key per time window).
// Counters live in memory, so a server restart clears them.

// The TCP peer address, not X-Forwarded-For, so a client cannot pick its own bucket.
function socketIp(req) {
  const raw = (req.socket && req.socket.remoteAddress) || 'unknown';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function createRateLimiter({ max = 600, windowMs = 60000, now = Date.now } = {}) {
  const hits = new Map();
  let lastSweep = 0;

  function prune(key, t) {
    const list = hits.get(key);
    if (!list) return [];
    const fresh = list.filter((at) => t - at < windowMs);
    if (fresh.length) hits.set(key, fresh);
    else hits.delete(key);
    return fresh;
  }

  function sweep(t) {
    if (hits.size < 1000 || t - lastSweep < windowMs) return;
    lastSweep = t;
    for (const key of [...hits.keys()]) prune(key, t);
  }

  // Returns { ok, retryAfterSeconds }. Records the request when it is allowed.
  function take(key) {
    const t = now();
    sweep(t);
    const fresh = prune(key, t);
    if (fresh.length >= max) {
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((fresh[0] + windowMs - t) / 1000)) };
    }
    fresh.push(t);
    hits.set(key, fresh);
    return { ok: true, retryAfterSeconds: 0 };
  }

  return { take };
}

module.exports = { createRateLimiter, socketIp };
