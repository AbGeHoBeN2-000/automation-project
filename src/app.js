'use strict';

const express = require('express');
const { workflowFromRow, jobFromRow, parseJson } = require('./db');
const { cleanWorkflow, SECRET_NAME_RE } = require('./validate');
const { createAuth } = require('./auth');
const { verifyWebhookRequest } = require('./webhook-auth');
const { exportWorkflow, toYaml, parseDocument, checkExportDoc } = require('./portability');
const { createRateLimiter, socketIp } = require('./rate-limit');

const pkg = require('../package.json');

function publicBase(req, config) {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  const host = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  const own = `${req.protocol}://${host}`;
  const fromBrowser = req.get('origin') || req.get('referer');
  if (fromBrowser) {
    try {
      const u = new URL(fromBrowser);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && u.host !== host) return u.origin;
    } catch { /* not a URL, keep the Host header */ }
  }
  return own;
}

function createApp({ db, config, services, logger = console }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  const { runs, secrets, scheduler } = services;
  const auth = createAuth({ db, config });
  const nowIso = () => new Date().toISOString();
  const rateWindowMs = config.rateLimitWindowSeconds * 1000;
  const apiLimiter = createRateLimiter({ max: config.apiRateLimit, windowMs: rateWindowMs });
  const hookLimiter = createRateLimiter({ max: config.hookRateLimit, windowMs: rateWindowMs });

  // Security headers for the page and the API.
  app.use((req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });

  // Same-origin only for the API. Public webhooks stay callable from other origins.
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/') || req.path.startsWith('/api/hooks/')) return next();
    const origin = req.get('origin');
    if (!origin) return next();
    let host = '';
    try { host = new URL(origin).host; } catch { /* not a URL */ }
    const own = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    if (!host || host !== own) return res.status(403).json({ error: 'Cross-origin request blocked' });
    next();
  });

  // Rate limits per client IP: one bucket for the API and one for webhook calls.
  app.use((req, res, next) => {
    if (req.path === '/api/health') return next();
    let verdict = null;
    if (req.path.startsWith('/api/hooks/')) verdict = hookLimiter.take(socketIp(req));
    else if (req.path.startsWith('/api/')) verdict = apiLimiter.take(socketIp(req));
    if (!verdict) return next();
    if (verdict.ok) return next();
    res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
    return res.status(429).json({ error: 'Too many requests. Try again later.' });
  });

  app.use((req, res, next) => { auth.identify(req); next(); });

  // JSON and text bodies everywhere except webhooks, which need the raw bytes for HMAC.
  const jsonParser = express.json({ limit: '1mb' });
  const textParser = express.text({ type: ['text/*', 'application/x-www-form-urlencoded', 'application/yaml', 'application/x-yaml'], limit: '1mb' });
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/hooks/')) return next();
    jsonParser(req, res, (err) => {
      if (err) return next(err);
      textParser(req, res, next);
    });
  });
  app.use(express.static(config.publicDir));

  const wfById = (id) => workflowFromRow(db.get('SELECT * FROM workflows WHERE id = ?', id));
  const withLinks = (req, wf) => ({ ...wf, hookUrl: wf.triggerType === 'webhook' ? `${publicBase(req, config)}/api/hooks/${wf.id}` : null });

  function ownedWorkflow(req, res, { write = false } = {}) {
    const wf = wfById(req.params.id);
    if (!wf || (req.user.role !== 'admin' && wf.ownerId !== req.user.id)) {
      res.status(404).json({ error: 'Workflow not found' });
      return null;
    }
    if (write && req.user.role === 'viewer') {
      res.status(403).json({ error: 'This action is not allowed for your role' });
      return null;
    }
    return wf;
  }

  function insertWorkflow(wf) {
    db.run(
      `INSERT INTO workflows (id, owner_id, name, trigger_type, cron, enabled, steps, webhook_auth, notify, version, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      wf.id, wf.ownerId, wf.name, wf.triggerType, wf.cron, wf.enabled ? 1 : 0, JSON.stringify(wf.steps),
      JSON.stringify(wf.webhookAuth), JSON.stringify(wf.notify), wf.version, wf.createdAt, wf.updatedAt
    );
  }

  function updateWorkflow(wf) {
    db.run(
      `UPDATE workflows SET name = ?, trigger_type = ?, cron = ?, enabled = ?, steps = ?, webhook_auth = ?, notify = ?, version = ?, updated_at = ? WHERE id = ?`,
      wf.name, wf.triggerType, wf.cron, wf.enabled ? 1 : 0, JSON.stringify(wf.steps), JSON.stringify(wf.webhookAuth),
      JSON.stringify(wf.notify), wf.version, wf.updatedAt, wf.id
    );
  }

  function saveVersion(wf) {
    db.run('INSERT INTO workflow_versions (workflow_id, version, data, created_at) VALUES (?,?,?,?)', wf.id, wf.version, JSON.stringify(exportWorkflow(wf)), wf.updatedAt);
    db.run(
      'DELETE FROM workflow_versions WHERE workflow_id = ? AND id NOT IN (SELECT id FROM workflow_versions WHERE workflow_id = ? ORDER BY version DESC LIMIT 50)',
      wf.id, wf.id
    );
  }

  /* ---------- health and auth ---------- */

  app.get('/api/health', (req, res) => {
    res.json({ ok: true, name: pkg.name, version: pkg.version, authRequired: config.authRequired });
  });

  auth.routes(app);

  /* ---------- secrets ---------- */

  function saveSecret(req, res, name, value) {
    if (!SECRET_NAME_RE.test(name)) {
      return res.status(400).json({ error: 'Secret name must be capital letters, digits and _ (e.g. API_KEY), max 64 characters' });
    }
    if (typeof value !== 'string' || value === '') return res.status(400).json({ error: 'Secret value is required' });
    if (value.length > 10000) return res.status(400).json({ error: 'Secret value is too long (max 10000 characters)' });
    const existed = secrets.exists(req.user.id, name);
    const meta = secrets.set(req.user.id, name, value);
    res.status(existed ? 200 : 201).json(meta);
  }

  app.get('/api/secrets', auth.requireAuth, (req, res) => res.json(secrets.list(req.user.id)));
  app.put('/api/secrets/:name', auth.requireAuth, auth.requireRole('admin', 'editor'), (req, res) => {
    const value = req.body && typeof req.body === 'object' ? req.body.value : undefined;
    saveSecret(req, res, String(req.params.name || ''), value);
  });
  app.post('/api/secrets', auth.requireAuth, auth.requireRole('admin', 'editor'), (req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    saveSecret(req, res, String(b.name || ''), b.value);
  });
  app.delete('/api/secrets/:name', auth.requireAuth, auth.requireRole('admin', 'editor'), (req, res) => {
    if (!secrets.remove(req.user.id, String(req.params.name || ''))) return res.status(404).json({ error: 'Secret not found' });
    res.json({ ok: true });
  });

  /* ---------- workflows ---------- */

  app.get('/api/workflows', auth.requireAuth, (req, res) => {
    const rows = req.user.role === 'admin'
      ? db.all('SELECT * FROM workflows ORDER BY created_at ASC')
      : db.all('SELECT * FROM workflows WHERE owner_id = ? ORDER BY created_at ASC', req.user.id);
    res.json(rows.map((row) => {
      const wf = workflowFromRow(row);
      return { ...withLinks(req, wf), lastRun: runs.latestRun(wf.id) };
    }));
  });

  app.post('/api/workflows', auth.requireAuth, auth.requireRole('admin', 'editor'), (req, res) => {
    try {
      const wf = cleanWorkflow(req.body || {}, null, { ownerId: req.user.id });
      insertWorkflow(wf);
      saveVersion(wf);
      scheduler.reload();
      res.status(201).json(withLinks(req, wf));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/workflows/import', auth.requireAuth, auth.requireRole('admin', 'editor'), (req, res) => {
    try {
      let doc = req.body;
      if (typeof doc === 'string') doc = parseDocument(doc);
      else if (Buffer.isBuffer(doc)) doc = parseDocument(doc.toString('utf8'));
      doc = checkExportDoc(doc);
      const source = { name: doc.name, triggerType: doc.triggerType, cron: doc.cron, enabled: doc.enabled, steps: doc.steps, webhookAuth: doc.webhookAuth, notify: doc.notify };
      const wf = cleanWorkflow(source, null, { ownerId: req.user.id });
      insertWorkflow(wf);
      saveVersion(wf);
      scheduler.reload();
      res.status(201).json(withLinks(req, wf));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/workflows/:id', auth.requireAuth, (req, res) => {
    const wf = ownedWorkflow(req, res);
    if (wf) res.json(withLinks(req, wf));
  });

  app.get('/api/workflows/:id/export', auth.requireAuth, (req, res) => {
    const wf = ownedWorkflow(req, res);
    if (!wf) return;
    const doc = exportWorkflow(wf);
    const base = wf.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'workflow';
    const format = String(req.query.format || 'json').toLowerCase();
    if (format === 'yaml' || format === 'yml') {
      res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${base}.yaml"`);
      return res.send(toYaml(doc));
    }
    res.setHeader('Content-Disposition', `attachment; filename="${base}.json"`);
    res.json(doc);
  });

  app.put('/api/workflows/:id', auth.requireAuth, (req, res) => {
    const wf = ownedWorkflow(req, res, { write: true });
    if (!wf) return;
    try {
      const updated = cleanWorkflow({ ...wf, ...(req.body || {}) }, wf, { ownerId: wf.ownerId });
      updateWorkflow(updated);
      saveVersion(updated);
      scheduler.reload();
      res.json(withLinks(req, updated));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/workflows/:id', auth.requireAuth, (req, res) => {
    const wf = ownedWorkflow(req, res, { write: true });
    if (!wf) return;
    db.tx(() => {
      db.run('DELETE FROM workflows WHERE id = ?', wf.id);
      db.run('DELETE FROM workflow_versions WHERE workflow_id = ?', wf.id);
    });
    scheduler.reload();
    res.json({ ok: true });
  });

  app.post('/api/workflows/:id/run', auth.requireAuth, (req, res) => {
    const wf = ownedWorkflow(req, res, { write: true });
    if (!wf) return;
    let payload = req.body;
    const emptyBody = payload === undefined || payload === null || payload === ''
      || (typeof payload === 'object' && !Array.isArray(payload) && Object.keys(payload).length === 0);
    if (emptyBody) payload = undefined;
    let out;
    try {
      out = runs.enqueueRun({ workflow: wf, payload, source: 'manual', ownerId: wf.ownerId, idempotencyKey: req.get('idempotency-key') || null });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    if (req.query.wait === '0') return res.status(202).json({ ...out.run, duplicate: out.duplicate || undefined });
    runs.waitForRun(out.run.id, config.runWaitMs)
      .then((done) => res.json(out.duplicate ? { ...done, duplicate: true } : done))
      .catch((err) => res.status(500).json({ error: err.message }));
  });

  app.post('/api/workflows/:id/dry-run', auth.requireAuth, (req, res, next) => {
    const wf = ownedWorkflow(req, res, { write: true });
    if (!wf) return;
    const payload = req.body && typeof req.body === 'object' && Object.prototype.hasOwnProperty.call(req.body, 'payload') ? req.body.payload : undefined;
    runs.dryRun({ workflow: wf, payload }).then((out) => res.json(out)).catch(next);
  });

  app.post('/api/workflows/:id/test-step', auth.requireAuth, (req, res) => {
    const wf = ownedWorkflow(req, res, { write: true });
    if (!wf) return;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    runs.testStep({ workflow: wf, index: b.index, payload: b.payload, prev: b.prev })
      .then((out) => res.json({ ...out, record: out.steps[0] || null }))
      .catch((err) => res.status(400).json({ error: err.message }));
  });

  app.post('/api/workflows/:id/test-notify', auth.requireAuth, async (req, res, next) => {
    const wf = ownedWorkflow(req, res, { write: true });
    if (!wf) return;
    if (!wf.notify.channels.length) return res.status(400).json({ error: 'This workflow has no alert channels. Add one in the editor first.' });
    try {
      const fakeRun = { id: 'test', workflowId: wf.id, source: 'test', status: 'failed', error: 'This is a test alert', startedAt: nowIso(), finishedAt: nowIso(), payload: null };
      const results = await runs.sendAlerts({ workflow: wf, run: fakeRun, force: true });
      res.json({ ok: results.every((r) => r.ok || r.skipped), results });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/workflows/:id/versions', auth.requireAuth, (req, res) => {
    const wf = ownedWorkflow(req, res);
    if (!wf) return;
    res.json(db.all('SELECT version, created_at FROM workflow_versions WHERE workflow_id = ? ORDER BY version DESC', wf.id)
      .map((r) => ({ version: r.version, createdAt: r.created_at })));
  });

  app.get('/api/workflows/:id/versions/:version', auth.requireAuth, (req, res) => {
    const wf = ownedWorkflow(req, res);
    if (!wf) return;
    const row = db.get('SELECT * FROM workflow_versions WHERE workflow_id = ? AND version = ?', wf.id, Number(req.params.version));
    if (!row) return res.status(404).json({ error: 'Version not found' });
    res.json({ version: row.version, createdAt: row.created_at, workflow: parseJson(row.data, null) });
  });

  app.post('/api/workflows/:id/versions/:version/restore', auth.requireAuth, (req, res) => {
    const wf = ownedWorkflow(req, res, { write: true });
    if (!wf) return;
    const row = db.get('SELECT * FROM workflow_versions WHERE workflow_id = ? AND version = ?', wf.id, Number(req.params.version));
    if (!row) return res.status(404).json({ error: 'Version not found' });
    try {
      const doc = parseJson(row.data, {});
      const updated = cleanWorkflow({ ...doc, enabled: wf.enabled }, wf, { ownerId: wf.ownerId });
      updateWorkflow(updated);
      saveVersion(updated);
      scheduler.reload();
      res.json(withLinks(req, updated));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  /* ---------- webhook trigger (raw body, optional auth, idempotency) ---------- */

  app.post('/api/hooks/:id', express.raw({ type: () => true, limit: '1mb' }), async (req, res) => {
    const wf = wfById(req.params.id);
    if (!wf) return res.status(404).json({ error: 'Workflow not found' });
    if (wf.triggerType !== 'webhook') return res.status(409).json({ error: 'This workflow has no webhook trigger' });
    if (!wf.enabled) return res.status(409).json({ error: 'This workflow is disabled' });
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (wf.webhookAuth && wf.webhookAuth.mode && wf.webhookAuth.mode !== 'none') {
      const secretMap = secrets.getMap(wf.ownerId);
      const secret = wf.webhookAuth.secretName ? secretMap[wf.webhookAuth.secretName] : undefined;
      const check = verifyWebhookRequest(wf.webhookAuth, { headers: req.headers, rawBody: raw, secret });
      if (!check.ok) return res.status(check.status || 401).json({ error: check.error });
    }
    const ct = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
    let payload;
    if (raw.length === 0) {
      payload = undefined;
    } else if (ct === 'application/json' || ct.endsWith('+json')) {
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        return res.status(400).json({ error: 'Request body is not valid JSON' });
      }
    } else {
      payload = raw.toString('utf8');
    }
    const isEmpty = payload === undefined || payload === null || payload === ''
      || (typeof payload === 'object' && !Array.isArray(payload) && Object.keys(payload).length === 0);
    if (isEmpty && req.query && Object.keys(req.query).length) payload = req.query;
    else if (isEmpty) payload = undefined;
    let out;
    try {
      out = runs.enqueueRun({ workflow: wf, payload, source: 'webhook', ownerId: wf.ownerId, idempotencyKey: req.get('idempotency-key') || null });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    const done = await runs.waitForRun(out.run.id, config.runWaitMs);
    const extra = out.duplicate ? { duplicate: true } : {};
    if (done.status !== 'success' && done.status !== 'failed') return res.status(202).json({ status: done.status, runId: done.id, ...extra });
    return res.status(done.status === 'success' ? 200 : 502).json({ status: done.status, runId: done.id, ...extra });
  });

  /* ---------- runs ---------- */

  app.get('/api/runs', auth.requireAuth, (req, res) => {
    const owner = req.user.role === 'admin' ? null : req.user.id;
    res.json(runs.getRuns({ workflowId: req.query.workflowId, ownerId: owner, status: req.query.status, limit: req.query.limit }));
  });

  app.get('/api/runs/export', auth.requireAuth, (req, res) => {
    const owner = req.user.role === 'admin' ? null : req.user.id;
    const list = runs.getRuns({ workflowId: req.query.workflowId, ownerId: owner, status: req.query.status, limit: req.query.limit || 1000 });
    if (String(req.query.format || 'ndjson').toLowerCase() === 'json') {
      res.setHeader('Content-Disposition', 'attachment; filename="runs.json"');
      return res.json(list);
    }
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="runs.ndjson"');
    res.send(list.map((r) => JSON.stringify(r)).join('\n') + (list.length ? '\n' : ''));
  });

  app.get('/api/runs/:id', auth.requireAuth, (req, res) => {
    const run = runs.getRun(req.params.id);
    if (!run || (req.user.role !== 'admin' && run.ownerId !== req.user.id)) return res.status(404).json({ error: 'Run not found' });
    res.json(run);
  });

  app.post('/api/runs/:id/replay', auth.requireAuth, auth.requireRole('admin', 'editor'), async (req, res) => {
    const old = runs.getRun(req.params.id);
    if (!old || (req.user.role !== 'admin' && old.ownerId !== req.user.id)) return res.status(404).json({ error: 'Run not found' });
    const wf = wfById(old.workflowId);
    if (!wf) return res.status(409).json({ error: 'The workflow of this run was deleted' });
    let newRun;
    try {
      newRun = runs.replayRun(old, wf, req.body && typeof req.body === 'object' ? req.body.fromStep : undefined);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    const done = await runs.waitForRun(newRun.id, config.runWaitMs);
    res.json({ ...done, replayOf: old.id });
  });

  /* ---------- job queue (admin) ---------- */

  app.get('/api/jobs', auth.requireAuth, auth.requireRole('admin'), (req, res) => {
    const status = String(req.query.status || '');
    const lim = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
    const rows = status
      ? db.all('SELECT * FROM jobs WHERE status = ? ORDER BY created_at DESC LIMIT ?', status, lim)
      : db.all('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?', lim);
    res.json(rows.map(jobFromRow));
  });

  app.post('/api/jobs/:id/retry', auth.requireAuth, auth.requireRole('admin'), (req, res) => {
    const job = db.get('SELECT * FROM jobs WHERE id = ?', req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.status !== 'dead') return res.status(409).json({ error: 'Only dead jobs can be retried' });
    db.run("UPDATE jobs SET status = 'queued', attempts = 0, run_at = ?, locked_at = NULL, updated_at = ? WHERE id = ?", nowIso(), nowIso(), job.id);
    services.queue.kick();
    res.json({ ok: true });
  });

  /* ---------- fallbacks ---------- */

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large' });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body is not valid JSON' });
    if (err && err.status === 400) return res.status(400).json({ error: 'Bad request' });
    logger.error(`API error: ${(err && err.stack) || err}`);
    res.status(500).json({ error: 'Server error' });
  });

  return app;
}

module.exports = { createApp, publicBase };
