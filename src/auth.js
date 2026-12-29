'use strict';

// Users, sessions, API keys and role checks.
// AUTH_REQUIRED=0 (default): one local admin user, no login.
// AUTH_REQUIRED=1: login with email and password (session cookie), or API key for the CLI.
// Roles: admin (all workflows, users), editor (own workflows), viewer (read only, own workflows).

const crypto = require('node:crypto');
const { hashPassword, verifyPassword, sha256hex, newToken } = require('./crypto');
const { userFromRow } = require('./db');
const { createLoginLimiter } = require('./login-limit');

const LOCAL_USER = { id: 'local', email: 'local@localhost', name: 'Local user', role: 'admin' };
const ROLES = ['admin', 'editor', 'viewer'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const newId = (n = 8) => crypto.randomBytes(n).toString('hex');
const nowIso = () => new Date().toISOString();

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { out[k] = part.slice(i + 1).trim(); }
  }
  return out;
}

function publicUser(u) {
  return u ? { id: u.id, email: u.email, name: u.name, role: u.role } : null;
}

// The TCP peer address, not X-Forwarded-For, so a client cannot pick its own bucket.
function socketIp(req) {
  const raw = (req.socket && req.socket.remoteAddress) || 'unknown';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function createAuth({ db, config }) {
  const userCount = () => db.get('SELECT COUNT(*) AS n FROM users').n;
  const loginWindowMs = config.loginWindowSeconds * 1000;
  const loginEmailLimiter = createLoginLimiter({ maxAttempts: config.loginMaxAttempts, windowMs: loginWindowMs });
  const loginIpLimiter = createLoginLimiter({ maxAttempts: config.loginMaxIpAttempts, windowMs: loginWindowMs });

  function identify(req) {
    delete req.user;
    delete req.via;
    if (!config.authRequired) {
      req.user = { ...LOCAL_USER };
      req.via = 'local';
      return;
    }
    const m = /^Bearer\s+(ap_[A-Za-z0-9_-]+)$/.exec(String(req.headers.authorization || '').trim());
    if (m) {
      const row = db.get(
        'SELECT k.id AS key_id, k.user_id, u.email, u.name, u.role FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.key_hash = ?',
        sha256hex(m[1])
      );
      if (row) {
        req.user = { id: row.user_id, email: row.email, name: row.name, role: row.role };
        req.via = 'key';
        db.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', nowIso(), row.key_id);
        return;
      }
    }
    const token = parseCookies(req.headers.cookie).sid;
    if (token) {
      const row = db.get(
        'SELECT s.user_id, s.expires_at, u.email, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?',
        sha256hex(token)
      );
      if (row && row.expires_at > nowIso()) {
        req.user = { id: row.user_id, email: row.email, name: row.name, role: row.role };
        req.via = 'cookie';
      }
    }
  }

  function requireAuth(req, res, next) {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (req.via === 'cookie' && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const origin = req.get('origin');
      if (origin) {
        let host = '';
        try { host = new URL(origin).host; } catch { /* not a URL */ }
        const own = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
        if (host !== own) return res.status(403).json({ error: 'Cross-origin request blocked' });
      }
    }
    next();
  }

  function requireRole(...roles) {
    return (req, res, next) => {
      if (!req.user) return res.status(401).json({ error: 'Authentication required' });
      if (!roles.includes(req.user.role)) {
        return res.status(403).json({ error: roles.includes('viewer') ? 'This action is not allowed for your role' : 'This action needs the admin or editor role' });
      }
      next();
    };
  }

  function startSession(req, res, user) {
    const token = newToken(32);
    const expires = new Date(Date.now() + config.sessionDays * 86400000);
    db.run('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?,?,?,?)', sha256hex(token), user.id, expires.toISOString(), nowIso());
    db.run('DELETE FROM sessions WHERE expires_at < ?', nowIso());
    const secure = req.secure || String(req.get('x-forwarded-proto') || '').split(',')[0].trim() === 'https';
    res.setHeader('Set-Cookie', `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${config.sessionDays * 86400}${secure ? '; Secure' : ''}`);
  }

  function routes(app) {
    app.get('/api/auth/status', (req, res) => {
      res.json({
        authEnabled: config.authRequired,
        setupRequired: config.authRequired && userCount() === 0,
        user: req.user ? publicUser(req.user) : null,
      });
    });

    app.post('/api/auth/setup', (req, res) => {
      if (!config.authRequired) return res.status(409).json({ error: 'Authentication is off. Start the server with AUTH_REQUIRED=1 to use accounts.' });
      if (userCount() > 0) return res.status(409).json({ error: 'Setup is already done. Sign in instead.' });
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const email = String(body.email || '').trim().toLowerCase();
      const name = String(body.name || '').trim() || 'Admin';
      const password = String(body.password || '');
      if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
      if (password.length < 8) return res.status(400).json({ error: 'Password must have at least 8 characters' });
      if (password.length > 200) return res.status(400).json({ error: 'Password is too long' });
      const now = nowIso();
      const id = newId();
      db.run('INSERT INTO users (id, email, name, role, password_hash, created_at) VALUES (?,?,?,?,?,?)', id, email, name.slice(0, 80), 'admin', hashPassword(password), now);
      startSession(req, res, { id });
      res.status(201).json({ user: { id, email, name: name.slice(0, 80), role: 'admin' } });
    });

    app.post('/api/auth/login', (req, res) => {
      if (!config.authRequired) return res.status(409).json({ error: 'Authentication is off. The server runs as a local admin.' });
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const ip = socketIp(req);
      const emailKey = `${ip}|${email}`;
      const waitSec = Math.max(loginEmailLimiter.retryAfterSeconds(emailKey), loginIpLimiter.retryAfterSeconds(ip));
      if (waitSec > 0) {
        res.setHeader('Retry-After', String(waitSec));
        return res.status(429).json({ error: `Too many login attempts. Try again in ${waitSec} seconds.` });
      }
      const row = db.get('SELECT * FROM users WHERE email = ?', email);
      if (!row || !verifyPassword(password, row.password_hash)) {
        loginEmailLimiter.recordFailure(emailKey);
        loginIpLimiter.recordFailure(ip);
        return res.status(401).json({ error: 'Email or password is not correct' });
      }
      // A correct login clears the count for this email only; the per-IP count stays.
      loginEmailLimiter.reset(emailKey);
      startSession(req, res, row);
      res.json({ user: publicUser(row) });
    });

    app.post('/api/auth/logout', requireAuth, (req, res) => {
      const token = parseCookies(req.headers.cookie).sid;
      if (token) db.run('DELETE FROM sessions WHERE token_hash = ?', sha256hex(token));
      res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
      res.json({ ok: true });
    });

    app.get('/api/auth/me', requireAuth, (req, res) => {
      res.json({ user: publicUser(req.user), authEnabled: config.authRequired });
    });

    app.get('/api/auth/keys', requireAuth, (req, res) => {
      const rows = db.all('SELECT id, name, prefix, created_at, last_used_at FROM api_keys WHERE user_id = ? ORDER BY created_at DESC', req.user.id);
      res.json(rows.map((r) => ({ id: r.id, name: r.name, prefix: r.prefix, createdAt: r.created_at, lastUsedAt: r.last_used_at })));
    });

    app.post('/api/auth/keys', requireAuth, requireRole('admin', 'editor'), (req, res) => {
      if (!config.authRequired) return res.status(409).json({ error: 'API keys are only for servers started with AUTH_REQUIRED=1' });
      const name = String((req.body && req.body.name) || '').trim() || 'API key';
      const key = `ap_${crypto.randomBytes(24).toString('hex')}`;
      const id = newId();
      db.run('INSERT INTO api_keys (id, user_id, name, key_hash, prefix, created_at) VALUES (?,?,?,?,?,?)', id, req.user.id, name.slice(0, 80), sha256hex(key), key.slice(0, 10), nowIso());
      res.status(201).json({ id, name: name.slice(0, 80), prefix: key.slice(0, 10), key, createdAt: nowIso() });
    });

    app.delete('/api/auth/keys/:id', requireAuth, (req, res) => {
      const r = db.run('DELETE FROM api_keys WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
      if (!r.changes) return res.status(404).json({ error: 'API key not found' });
      res.json({ ok: true });
    });

    /* ---------- admin: users ---------- */

    function needAccounts(res) {
      if (config.authRequired) return true;
      res.status(409).json({ error: 'User accounts are only for servers started with AUTH_REQUIRED=1' });
      return false;
    }

    app.get('/api/users', requireAuth, requireRole('admin'), (req, res) => {
      res.json(db.all('SELECT * FROM users ORDER BY created_at ASC').map(userFromRow));
    });

    app.post('/api/users', requireAuth, requireRole('admin'), (req, res) => {
      if (!needAccounts(res)) return;
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const email = String(body.email || '').trim().toLowerCase();
      const name = String(body.name || '').trim().slice(0, 80);
      const password = String(body.password || '');
      const role = ROLES.includes(body.role) ? body.role : 'editor';
      if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
      if (password.length < 8) return res.status(400).json({ error: 'Password must have at least 8 characters' });
      if (db.get('SELECT 1 AS x FROM users WHERE email = ?', email)) return res.status(409).json({ error: 'A user with this email already exists' });
      const id = newId();
      db.run('INSERT INTO users (id, email, name, role, password_hash, created_at) VALUES (?,?,?,?,?,?)', id, email, name, role, hashPassword(password), nowIso());
      res.status(201).json({ id, email, name, role, createdAt: nowIso() });
    });

    app.put('/api/users/:id', requireAuth, requireRole('admin'), (req, res) => {
      if (!needAccounts(res)) return;
      const row = db.get('SELECT * FROM users WHERE id = ?', req.params.id);
      if (!row) return res.status(404).json({ error: 'User not found' });
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const role = body.role !== undefined ? body.role : row.role;
      if (!ROLES.includes(role)) return res.status(400).json({ error: 'Role must be admin, editor or viewer' });
      if (row.role === 'admin' && role !== 'admin') {
        const admins = db.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").n;
        if (admins <= 1) return res.status(409).json({ error: 'At least one admin is needed' });
      }
      const name = body.name !== undefined ? String(body.name).trim().slice(0, 80) : row.name;
      let hash = row.password_hash;
      if (body.password !== undefined) {
        const password = String(body.password);
        if (password.length < 8) return res.status(400).json({ error: 'Password must have at least 8 characters' });
        hash = hashPassword(password);
        db.run('DELETE FROM sessions WHERE user_id = ?', row.id);
      }
      db.run('UPDATE users SET name = ?, role = ?, password_hash = ? WHERE id = ?', name, role, hash, row.id);
      const updated = db.get('SELECT * FROM users WHERE id = ?', row.id);
      res.json(userFromRow(updated));
    });

    app.delete('/api/users/:id', requireAuth, requireRole('admin'), (req, res) => {
      if (!needAccounts(res)) return;
      const row = db.get('SELECT * FROM users WHERE id = ?', req.params.id);
      if (!row) return res.status(404).json({ error: 'User not found' });
      if (row.id === req.user.id) return res.status(409).json({ error: 'You cannot delete your own account' });
      db.tx(() => {
        db.run('DELETE FROM sessions WHERE user_id = ?', row.id);
        db.run('DELETE FROM api_keys WHERE user_id = ?', row.id);
        db.run('DELETE FROM users WHERE id = ?', row.id);
      });
      res.json({ ok: true });
    });
  }

  return { identify, requireAuth, requireRole, routes, publicUser, userCount };
}

module.exports = { createAuth, LOCAL_USER, ROLES, publicUser };
