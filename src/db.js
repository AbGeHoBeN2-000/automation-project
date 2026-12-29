'use strict';

// SQLite storage (node:sqlite, built into Node 22.13+). WAL mode lets the API and
// the job queue read and write at the same time. An old data/db.json is imported once.

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'editor',
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  key_hash TEXT UNIQUE NOT NULL,
  prefix TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL DEFAULT 'local',
  name TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  cron TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  steps TEXT NOT NULL,
  webhook_auth TEXT NOT NULL DEFAULT '{"mode":"none"}',
  notify TEXT NOT NULL DEFAULT '{"onFailure":false,"cooldownSec":300,"channels":[]}',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_versions_wf ON workflow_versions(workflow_id, version);
CREATE TABLE IF NOT EXISTS secrets (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  value_enc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_id, name)
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  workflow_name TEXT NOT NULL DEFAULT '',
  owner_id TEXT NOT NULL DEFAULT 'local',
  source TEXT NOT NULL DEFAULT 'manual',
  status TEXT NOT NULL DEFAULT 'queued',
  payload TEXT,
  seed TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  replay_of TEXT,
  from_step INTEGER,
  error TEXT,
  started_at TEXT,
  finished_at TEXT,
  duration_ms INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_wf ON runs(workflow_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_owner ON runs(owner_id, created_at);
CREATE TABLE IF NOT EXISTS run_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  top_index INTEGER NOT NULL DEFAULT 0,
  depth INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'success',
  started_at TEXT,
  ms INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 1,
  output TEXT NOT NULL DEFAULT '',
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_run_steps_run ON run_steps(run_id, idx);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  payload TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  run_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  locked_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs(status, run_at);
CREATE TABLE IF NOT EXISTS idempotency (
  scope_key TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS alert_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow_id TEXT NOT NULL,
  channel INTEGER NOT NULL,
  sent_at TEXT NOT NULL,
  ok INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_alert_log ON alert_log(workflow_id, channel, sent_at);
`;

function openDatabase(dbFile) {
  const dir = path.dirname(dbFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const raw = new DatabaseSync(dbFile);
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort (for example on Windows) */ }
  try { fs.chmodSync(dbFile, 0o600); } catch { /* best effort (for example on Windows) */ }
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA synchronous = NORMAL');
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec('PRAGMA busy_timeout = 5000');
  raw.exec(SCHEMA);

  const cache = new Map();
  const stmt = (sql) => {
    let s = cache.get(sql);
    if (!s) {
      s = raw.prepare(sql);
      cache.set(sql, s);
    }
    return s;
  };
  const fix = (params) => params.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));

  return {
    raw,
    exec(sql) {
      raw.exec(sql);
    },
    get(sql, ...params) {
      return stmt(sql).get(...fix(params));
    },
    all(sql, ...params) {
      return stmt(sql).all(...fix(params));
    },
    run(sql, ...params) {
      return stmt(sql).run(...fix(params));
    },
    tx(fn) {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const out = fn();
        raw.exec('COMMIT');
        return out;
      } catch (err) {
        try { raw.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }
    },
    close() {
      cache.clear();
      raw.close();
    },
  };
}

function parseJson(text, fallback) {
  if (text === null || text === undefined) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

const DEFAULT_AUTH = { mode: 'none' };
const DEFAULT_NOTIFY = { onFailure: false, cooldownSec: 300, channels: [] };

function workflowFromRow(row) {
  if (!row) return null;
  const webhookAuth = parseJson(row.webhook_auth, DEFAULT_AUTH);
  if (!webhookAuth || typeof webhookAuth !== 'object') webhookAuth.mode = 'none';
  if (!webhookAuth.mode) webhookAuth.mode = 'none';
  const notify = parseJson(row.notify, DEFAULT_NOTIFY);
  return {
    id: row.id,
    ownerId: row.owner_id,
    name: row.name,
    triggerType: row.trigger_type,
    cron: row.cron,
    enabled: !!row.enabled,
    steps: parseJson(row.steps, []),
    webhookAuth,
    notify: { onFailure: !!notify.onFailure, cooldownSec: notify.cooldownSec ?? 300, channels: Array.isArray(notify.channels) ? notify.channels : [] },
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function userFromRow(row) {
  if (!row) return null;
  return { id: row.id, email: row.email, name: row.name, role: row.role, createdAt: row.created_at };
}

function stepFromRow(row) {
  return {
    idx: row.idx,
    topIndex: row.top_index,
    depth: row.depth,
    name: row.name,
    type: row.type,
    status: row.status,
    startedAt: row.started_at,
    ms: row.ms,
    attempts: row.attempts,
    output: row.output,
    error: row.error,
  };
}

function runFromRow(row, stepRows = []) {
  if (!row) return null;
  return {
    id: row.id,
    workflowId: row.workflow_id,
    workflowName: row.workflow_name,
    ownerId: row.owner_id,
    source: row.source,
    status: row.status,
    payload: parseJson(row.payload, null),
    depth: row.depth,
    replayOf: row.replay_of || null,
    fromStep: row.from_step ?? null,
    error: row.error || null,
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null,
    durationMs: row.duration_ms ?? null,
    createdAt: row.created_at,
    steps: stepRows.map(stepFromRow),
  };
}

function jobFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    runAt: row.run_at,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    lockedAt: row.locked_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// One-time import of the old data/db.json file. The old file is kept as db.json.migrated.
function migrateLegacyJson(db, { legacyJsonFile, logger = console }) {
  if (db.get('SELECT COUNT(*) AS n FROM workflows').n > 0) return null;
  if (!fs.existsSync(legacyJsonFile)) return null;
  let old;
  try {
    old = JSON.parse(fs.readFileSync(legacyJsonFile, 'utf8'));
  } catch (err) {
    logger.warn(`Old db.json is not valid JSON (${err.message}); skipped the import and left the file as is.`);
    return null;
  }
  const workflows = Array.isArray(old.workflows) ? old.workflows : [];
  const runs = Array.isArray(old.runs) ? [...old.runs].reverse() : [];
  if (!workflows.length && !runs.length) return null;
  let runCount = 0;
  let stepCount = 0;
  db.tx(() => {
    for (const wf of workflows) {
      if (!wf || !wf.id) continue;
      db.run(
        `INSERT OR IGNORE INTO workflows (id, owner_id, name, trigger_type, cron, enabled, steps, webhook_auth, notify, version, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        wf.id, 'local', String(wf.name || 'Workflow'), ['webhook', 'schedule', 'manual'].includes(wf.triggerType) ? wf.triggerType : 'manual',
        String(wf.cron || ''), wf.enabled !== false ? 1 : 0, JSON.stringify(Array.isArray(wf.steps) ? wf.steps : []),
        JSON.stringify(DEFAULT_AUTH), JSON.stringify(DEFAULT_NOTIFY), 1,
        wf.createdAt || new Date().toISOString(), wf.updatedAt || wf.createdAt || new Date().toISOString()
      );
      db.run('INSERT INTO workflow_versions (workflow_id, version, data, created_at) VALUES (?,?,?,?)', wf.id, 1,
        JSON.stringify({ name: wf.name, triggerType: wf.triggerType, cron: wf.cron || '', enabled: wf.enabled !== false, steps: wf.steps || [], webhookAuth: DEFAULT_AUTH, notify: DEFAULT_NOTIFY }),
        wf.updatedAt || new Date().toISOString());
    }
    for (const r of runs) {
      if (!r || !r.id) continue;
      const finished = r.finishedAt ? Date.parse(r.finishedAt) : null;
      const started = r.startedAt ? Date.parse(r.startedAt) : null;
      const duration = finished && started ? Math.max(0, finished - started) : null;
      db.run(
        `INSERT OR IGNORE INTO runs (id, workflow_id, workflow_name, owner_id, source, status, payload, depth, error, started_at, finished_at, duration_ms, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        r.id, String(r.workflowId || ''), String(r.workflowName || ''), 'local', String(r.source || 'manual'), String(r.status || 'success'),
        null, 0, r.error || null, r.startedAt || null, r.finishedAt || null, duration, r.startedAt || r.finishedAt || new Date().toISOString()
      );
      runCount++;
      const steps = Array.isArray(r.steps) ? r.steps : [];
      steps.forEach((s, i) => {
        db.run(
          `INSERT INTO run_steps (run_id, idx, top_index, depth, name, type, status, started_at, ms, attempts, output, error)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          r.id, i, i, 0, String(s.name || `Step ${i + 1}`), String(s.type || 'log'), String(s.status || 'success'),
          r.startedAt || null, Number.isFinite(s.ms) ? s.ms : 0, 1, String(s.output ?? ''), null
        );
        stepCount++;
      });
    }
  });
  try {
    fs.renameSync(legacyJsonFile, legacyJsonFile + '.migrated');
  } catch { /* not fatal */ }
  logger.log(`Imported ${workflows.length} workflow(s), ${runCount} run(s) and ${stepCount} step record(s) from the old db.json into SQLite.`);
  return { workflows: workflows.length, runs: runCount, steps: stepCount };
}

module.exports = { openDatabase, migrateLegacyJson, workflowFromRow, userFromRow, runFromRow, jobFromRow, parseJson, DEFAULT_AUTH, DEFAULT_NOTIFY };
