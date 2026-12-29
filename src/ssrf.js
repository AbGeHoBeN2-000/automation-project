'use strict';

// SSRF guard: HTTP steps, alert channels and other outgoing calls check the target address.
// Private, loopback, link-local (cloud metadata) and multicast addresses are blocked unless
// ALLOW_PRIVATE_NETWORKS=1. Redirects are followed by hand so every hop is checked again.

const net = require('node:net');
const dns = require('node:dns').promises;

function ssrfError(message) {
  const err = new Error(message);
  err.code = 'SSRF_BLOCKED';
  err.retryable = false;
  return err;
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inV4Range(n, base, bits) {
  const b = ipv4ToInt(base);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (n & mask) === (b & mask);
}

const V4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];

function isPrivateIp(ip) {
  if (typeof ip !== 'string') return true;
  const addr = ip.replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIPv4(addr)) {
    const n = ipv4ToInt(addr);
    if (n === null) return true;
    return V4_BLOCKED.some(([base, bits]) => inV4Range(n, base, bits));
  }
  if (net.isIPv6(addr)) {
    const lower = addr.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateIp(mapped[1]);
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
    if (hexMapped) {
      const hi = parseInt(hexMapped[1], 16);
      const lo = parseInt(hexMapped[2], 16);
      return isPrivateIp(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
    }
    const first = parseInt(lower.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
    if ((first & 0xffc0) === 0xfe80) return true; // link local fe80::/10
    if ((first & 0xff00) === 0xff00) return true; // multicast ff00::/8
    return false;
  }
  return true; // not an IP at all: treat as blocked
}

async function assertUrlAllowed(urlString, { allowPrivate = false, lookup = dns.lookup } = {}) {
  let u;
  try {
    u = new URL(String(urlString));
  } catch {
    throw Object.assign(new Error(`Invalid URL: ${urlString}`), { code: 'INVALID_URL', retryable: false });
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Object.assign(new Error('URL must start with http:// or https://'), { code: 'INVALID_URL', retryable: false });
  }
  if (u.username || u.password) {
    throw ssrfError('URL must not contain a username or password; put credentials in a secret header instead');
  }
  if (allowPrivate) return u;

  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw ssrfError(`Blocked address ${host}: private and local network addresses are not allowed`);
    return u;
  }
  let addrs;
  try {
    addrs = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw Object.assign(new Error(`Could not resolve host ${host}`), { code: 'DNS_FAILED', retryable: false });
  }
  if (!addrs || !addrs.length) throw Object.assign(new Error(`Could not resolve host ${host}`), { code: 'DNS_FAILED', retryable: false });
  for (const a of addrs) {
    if (isPrivateIp(a.address)) {
      throw ssrfError(`Blocked address ${a.address} for host ${host}: private and local network addresses are not allowed (set ALLOW_PRIVATE_NETWORKS=1 to allow them)`);
    }
  }
  return u;
}

function stripBodyHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (!['content-type', 'content-length'].includes(k.toLowerCase())) out[k] = v;
  }
  return out;
}

async function fetchSafe(urlString, init = {}, { allowPrivate = false, maxRedirects = 3 } = {}) {
  let current = String(urlString);
  let options = { ...init };
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const u = await assertUrlAllowed(current, { allowPrivate });
    const res = await fetch(u, { ...options, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(res.status)) return res;
    const location = res.headers.get('location');
    if (!location) return res;
    if (hop === maxRedirects) {
      try { await res.body?.cancel(); } catch { /* ignore */ }
      throw Object.assign(new Error('Too many redirects'), { code: 'TOO_MANY_REDIRECTS', retryable: false });
    }
    try { await res.body?.cancel(); } catch { /* ignore */ }
    current = new URL(location, u).toString();
    const method = String(options.method || 'GET').toUpperCase();
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method !== 'GET' && method !== 'HEAD')) {
      options = { ...options, method: 'GET', body: undefined, headers: stripBodyHeaders(options.headers) };
    }
  }
  throw Object.assign(new Error('Too many redirects'), { code: 'TOO_MANY_REDIRECTS', retryable: false });
}

module.exports = { isPrivateIp, assertUrlAllowed, fetchSafe };
