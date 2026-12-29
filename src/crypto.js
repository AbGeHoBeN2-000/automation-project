'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ALGO = 'aes-256-gcm';
const AAD = Buffer.from('automation-project:secrets:v1');

// Load the 32-byte master key from MASTER_KEY (64 hex chars or base64), or from a key file.
// If neither exists, a new key file is made with owner-only permissions.
function loadMasterKey({ envKey, keyFile, dataDir }) {
  if (envKey) {
    let buf;
    if (/^[0-9a-fA-F]{64}$/.test(envKey)) buf = Buffer.from(envKey, 'hex');
    else buf = Buffer.from(envKey, 'base64');
    if (buf.length !== 32) throw new Error('MASTER_KEY must be 32 bytes: 64 hex characters or base64 text that decodes to 32 bytes');
    return { key: buf, source: 'env' };
  }
  try {
    const buf = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'base64');
    if (buf.length === 32) return { key: buf, source: 'file' };
  } catch { /* first start: make one below */ }
  fs.mkdirSync(dataDir || path.dirname(keyFile), { recursive: true });
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, key.toString('base64') + '\n', { mode: 0o600 });
  return { key, source: 'generated' };
}

function encrypt(key, plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  cipher.setAAD(AAD);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
}

function decrypt(key, text) {
  const parts = String(text || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Secret value has an unknown format');
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const ct = Buffer.from(parts[3], 'base64');
  const decipher = crypto.createDecipheriv(ALGO, key, iv);
  decipher.setAAD(AAD);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

function sha256hex(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function newToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

// Constant-time compare for unequal-length strings too.
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  if (!salt.length || !expected.length) return false;
  const got = crypto.scryptSync(String(password), salt, expected.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(expected, got);
}

// Put *** over every secret value in a text. The longest values go first so a short
// secret cannot break a longer one into pieces that still show characters.
function maskText(text, secretValues) {
  if (typeof text !== 'string' || !text) return text;
  const values = [...new Set((secretValues || []).filter((v) => typeof v === 'string' && v.length >= 3))].sort((a, b) => b.length - a.length);
  let out = text;
  for (const v of values) out = out.split(v).join('***');
  return out;
}

module.exports = { loadMasterKey, encrypt, decrypt, sha256hex, newToken, safeEqual, hashPassword, verifyPassword, maskText };
