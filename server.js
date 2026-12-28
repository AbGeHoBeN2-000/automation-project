'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const cron = require('node-cron');

const PORT = process.env.PORT || 3001;
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'db.json');
const MAX_RUNS = 200;

/* ---------- storage (JSON file, easy to swap for a real database later) ---------- */

function loadDb() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    return { workflows: [], runs: [] };
  }
}

function saveDb(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
}

const db = loadDb();
const newId = () => crypto.randomBytes(6).toString('hex');

/* ---------- workflow validation ---------- */

const TRIGGERS = ['webhook', 'schedule', 'manual'];
const STEP_TYPES = ['http', 'log'];

function cleanWorkflow(input, existing) {
  const name = String(input.name || '').trim();
  if (!name) throw new Error('Name is required');

  const triggerType = TRIGGERS.includes(input.triggerType) ? input.triggerType : 'manual';
  const cronExpr = String(input.cron || '').trim();
  if (triggerType === 'schedule') {
    if (!cron.validate(cronExpr)) throw new Error('Cron expression is not valid');
  }

  const steps = Array.isArray(input.steps) ? input.steps : [];
  if (steps.length === 0) throw new Error('Add at least one step');
  if (steps.length > 20) throw new Error('A workflow can have at most 20 steps');

  const cleanSteps = steps.map((s, i) => {
    if (!STEP_TYPES.includes(s.type)) throw new Error(`Step ${i + 1}: unknown type`);
    const stepName = String(s.name || '').trim() || `Step ${i + 1}`;
    if (s.type === 'log') {
      return { type: 'log', name: stepName, message: String(s.message || '') };
    }
    const url = String(s.url || '').trim();
    if (!/^https?:\/\//i.test(url)) throw new Error(`Step ${i + 1}: URL must start with http:// or https://`);
    const method = String(s.method || 'GET').toUpperCase();
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new Error(`Step ${i + 1}: unsupported method`);
    let headers = {};
    if (s.headers && typeof s.headers === 'object' && !Array.isArray(s.headers)) {
      for (const [k, v] of Object.entries(s.headers)) headers[k] = String(v);
    } else if (typeof s.headers === 'string' && s.headers.trim()) {
      try {
        const parsed = JSON.parse(s.headers);
        for (const [k, v] of Object.entries(parsed)) headers[k] = String(v);
      } catch {
        throw new Error(`Step ${i + 1}: headers must be valid JSON`);
      }
    }
    return { type: 'http', name: stepName, method, url, headers, body: String(s.body ?? '') };
  });

  return {
    id: existing ? existing.id : newId(),
    name,
    triggerType,
    cron: triggerType === 'schedule' ? cronExpr : '',
    enabled: input.enabled !== false,
    steps: cleanSteps,
    createdAt: existing ? existing.createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

/* ---------- runner ---------- */

// Replace {{payload}} with the trigger data and {{prev}} with the previous step result.
function render(text, ctx) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/\{\{\s*payload\s*\}\}/g, ctx.payload)
    .replace(/\{\{\s*prev\s*\}\}/g, ctx.prev);
}

async function runWorkflow(workflow, payload, source) {
  const run = {
    id: newId(),
    workflowId: workflow.id,
    workflowName: workflow.name,
    source,
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    steps: [],
  };

  const ctx = {
    payload: payload === undefined ? '' : typeof payload === 'string' ? payload : JSON.stringify(payload),
    prev: '',
  };

  for (const step of workflow.steps) {
    const started = Date.now();
    const record = { name: step.name, type: step.type, status: 'success', output: '' };
    try {
      if (step.type === 'log') {
        record.output = render(step.message, ctx);
      } else {
        const url = render(step.url, ctx);
        const headers = {};
        for (const [k, v] of Object.entries(step.headers || {})) headers[k] = render(v, ctx);
        const hasBody = !['GET', 'DELETE'].includes(step.method) && step.body;
        const res = await fetch(url, {
          method: step.method,
          headers,
          body: hasBody ? render(step.body, ctx) : undefined,
          signal: AbortSignal.timeout(15000),
        });
        const text = await res.text();
        record.output = `${res.status} ${res.statusText} ${text.slice(0, 2000)}`.trim();
        if (!res.ok) {
          record.status = 'failed';
          throw new Error(`HTTP ${res.status}`);
        }
      }
      ctx.prev = record.output;
    } catch (err) {
      record.status = 'failed';
      record.output = record.output ? `${record.output}\n${err.message}` : err.message;
      run.status = 'failed';
    }
    record.ms = Date.now() - started;
    run.steps.push(record);
    if (record.status === 'failed') break;
  }

  if (run.status !== 'failed') run.status = 'success';
  run.finishedAt = new Date().toISOString();

  db.runs.unshift(run);
  if (db.runs.length > MAX_RUNS) db.runs.length = MAX_RUNS;
  saveDb(db);
  return run;
}

/* ---------- scheduler ---------- */

const jobs = new Map();

function reloadSchedules() {
  for (const job of jobs.values()) job.stop();
  jobs.clear();
  for (const wf of db.workflows) {
    if (wf.enabled && wf.triggerType === 'schedule' && cron.validate(wf.cron)) {
      const job = cron.schedule(wf.cron, () => {
        const fresh = db.workflows.find((w) => w.id === wf.id);
        if (fresh && fresh.enabled) runWorkflow(fresh, { scheduledAt: new Date().toISOString() }, 'schedule');
      });
      jobs.set(wf.id, job);
    }
  }
}

/* ---------- HTTP API ---------- */

const app = express();
app.set('trust proxy', 1); // use X-Forwarded-Proto/Host so webhook links are right behind a proxy or tunnel
app.use(express.json({ limit: '1mb' }));
app.use(express.text({ type: ['text/*', 'application/x-www-form-urlencoded'], limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Public base URL as the user's browser sees it. Behind a proxy that rewrites Host,
// the browser's Origin/Referer has the public address; otherwise use the Host header.
function publicBase(req) {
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

app.get('/api/workflows', (req, res) => {
  res.json(db.workflows.map((wf) => ({
    ...wf,
    hookUrl: wf.triggerType === 'webhook' ? `${publicBase(req)}/api/hooks/${wf.id}` : null,
    lastRun: db.runs.find((r) => r.workflowId === wf.id) || null,
  })));
});

app.post('/api/workflows', (req, res) => {
  try {
    const wf = cleanWorkflow(req.body || {});
    db.workflows.push(wf);
    saveDb(db);
    reloadSchedules();
    res.status(201).json(wf);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/workflows/:id', (req, res) => {
  const wf = db.workflows.find((w) => w.id === req.params.id);
  if (!wf) return res.status(404).json({ error: 'Workflow not found' });
  try {
    const updated = cleanWorkflow({ ...wf, ...(req.body || {}) }, wf);
    Object.assign(wf, updated);
    saveDb(db);
    reloadSchedules();
    res.json(wf);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/workflows/:id', (req, res) => {
  const idx = db.workflows.findIndex((w) => w.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Workflow not found' });
  db.workflows.splice(idx, 1);
  saveDb(db);
  reloadSchedules();
  res.json({ ok: true });
});

app.post('/api/workflows/:id/run', async (req, res) => {
  const wf = db.workflows.find((w) => w.id === req.params.id);
  if (!wf) return res.status(404).json({ error: 'Workflow not found' });
  const emptyBody = req.body === undefined || req.body === null || req.body === '' || (typeof req.body === 'object' && Object.keys(req.body).length === 0);
  const run = await runWorkflow(wf, emptyBody ? undefined : req.body, 'manual');
  res.json(run);
});

app.post('/api/hooks/:id', async (req, res) => {
  const wf = db.workflows.find((w) => w.id === req.params.id);
  if (!wf) return res.status(404).json({ error: 'Workflow not found' });
  if (wf.triggerType !== 'webhook') return res.status(409).json({ error: 'This workflow has no webhook trigger' });
  if (!wf.enabled) return res.status(409).json({ error: 'This workflow is disabled' });
  let payload = req.body;
  if (payload === undefined || payload === null || payload === '' || (typeof payload === 'object' && Object.keys(payload).length === 0)) payload = req.query;
  const run = await runWorkflow(wf, payload, 'webhook');
  res.status(run.status === 'success' ? 200 : 502).json({ status: run.status, runId: run.id });
});

app.get('/api/runs', (req, res) => {
  const runs = req.query.workflowId
    ? db.runs.filter((r) => r.workflowId === req.query.workflowId)
    : db.runs;
  res.json(runs.slice(0, 50));
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

/* ---------- start ---------- */

reloadSchedules();
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Automation platform running on http://localhost:${PORT}`);
});
