'use strict';

// Login rate limit: block an IP + email pair after too many wrong passwords in a time window.
// Counters live in memory, so a server restart clears them.

function createLoginLimiter({ maxAttempts = 5, windowMs = 900000, now = Date.now } = {}) {
  const failures = new Map();
  let lastSweep = 0;

  function prune(key, t) {
    const list = failures.get(key);
    if (!list) return [];
    const fresh = list.filter((at) => t - at < windowMs);
    if (fresh.length) failures.set(key, fresh);
    else failures.delete(key);
    return fresh;
  }

  function sweep(t) {
    if (failures.size < 1000 || t - lastSweep < windowMs) return;
    lastSweep = t;
    for (const key of [...failures.keys()]) prune(key, t);
  }

  // Seconds to wait before this IP + email pair can try again. 0 means allowed now.
  function retryAfterSeconds(key) {
    const t = now();
    const fresh = prune(key, t);
    if (fresh.length < maxAttempts) return 0;
    return Math.max(1, Math.ceil((fresh[0] + windowMs - t) / 1000));
  }

  function recordFailure(key) {
    const t = now();
    sweep(t);
    const list = prune(key, t);
    list.push(t);
    failures.set(key, list);
  }

  function reset(key) {
    failures.delete(key);
  }

  return { retryAfterSeconds, recordFailure, reset };
}

module.exports = { createLoginLimiter };
