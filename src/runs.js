'use strict';

// Run lifecycle: queue a run, execute it in the worker, save step records, prune old
// runs, send failure alerts, replay from a step, dry runs and single-step tests.

const crypto = require('node:crypto');
const { runWorkflowRun } = require('./runner');
const { maskText } = require('./crypto');
const { workflowFromRow, runFromRow, parseJson } = require('./db');
const { tryParseJson } = require('./templates');

const MAX_CHAIN_DEPTH = 5;

function createRunService({ db, config, bus, secrets, enqueue, sendAlerts, logger = console }) {
  const nowIso = () => new Date().toISOString();
  const newRunId = () => crypto.randomBytes(8).toString('hex');
  const wfById = (id) => workflowFromRow(db.get('SELECT * FROM workflows WHERE id = ?', id));

  function stepsForRun(runId) {
    return db.all('SELECT * FROM run_steps WHERE run_id = ? ORDER BY idx ASC', runId);
  }

  function getRun(runId) {
    return runFromRow(db.get('SELECT * FROM runs WHERE id = ?', runId), stepsForRun(runId));
  }

  function getRuns({ workflowId, ownerId, status, limit = 50 } = {}) {
    const where = [];
    const params = [];
    if (workflowId) { where.push('workflow_id = ?'); params.push(workflowId); }
    if (ownerId) { where.push('owner_id = ?'); params.push(ownerId); }
    if (status) { where.push('status = ?'); params.push(status); }
    const lim = Math.max(1, Math.min(2000, Number(limit) || 50));
    const rows = db.all(
      `SELECT * FROM runs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      ...params, lim
    );
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const stepRows = db.all(`SELECT * FROM run_steps WHERE run_id IN (${ids.map(() => '?').join(',')}) ORDER BY idx ASC`, ...ids);
    const byRun = new Map();
    for (const s of stepRows) {
      if (!byRun.has(s.run_id)) byRun.set(s.run_id, []);
      byRun.get(s.run_id).push(s);
    }
    return rows.map((r) => runFromRow(r, byRun.get(r.id) || []));
  }

  function latestRun(workflowId) {
    const row = db.get('SELECT * FROM runs WHERE workflow_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', workflowId);
    return row ? runFromRow(row, stepsForRun(row.id)) : null;
  }

  function pruneRuns(workflowId) {
    if (!workflowId) return 0;
    const old = db.all('SELECT id FROM runs WHERE workflow_id = ? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?', workflowId, config.maxRunsPerWorkflow);
    if (!old.length) return 0;
    db.tx(() => {
      for (const r of old) {
        db.run('DELETE FROM run_steps WHERE run_id = ?', r.id);
        db.run('DELETE FROM runs WHERE id = ?', r.id);
      }
    });
    return old.length;
  }

  function enqueueRun({ workflow, payload, source = 'manual', ownerId, idempotencyKey = null, replayOf = null, fromStep = null, seed = null, depth = 0 }) {
    let payloadText = null;
    if (payload !== undefined) {
      payloadText = JSON.stringify(payload);
      if (payloadText === undefined) payloadText = JSON.stringify(String(payload));
      if (payloadText.length > config.maxPayloadBytes) throw new Error(`Payload is too large (max ${config.maxPayloadBytes} bytes)`);
    }
    const idemKey = idempotencyKey ? `${source}:${workflow.id}:${idempotencyKey}` : null;
    if (idemKey) {
      const existing = db.get('SELECT run_id FROM idempotency WHERE scope_key = ?', idemKey);
      if (existing) {
        const run = getRun(existing.run_id);
        if (run) return { run, duplicate: true, jobId: null };
        db.run('DELETE FROM idempotency WHERE scope_key = ?', idemKey);
      }
    }
    const id = newRunId();
    const now = nowIso();
    db.run(
      `INSERT INTO runs (id, workflow_id, workflow_name, owner_id, source, status, payload, seed, depth, replay_of, from_step, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, workflow.id, workflow.name, ownerId || workflow.ownerId || 'local', source, 'queued', payloadText,
      seed ? JSON.stringify(seed) : null, depth || 0, replayOf, fromStep, now
    );
    if (idemKey) db.run('INSERT OR REPLACE INTO idempotency (scope_key, run_id, created_at) VALUES (?,?,?)', idemKey, id, now);
    let jobId;
    try {
      jobId = enqueue({ runId: id });
    } catch (err) {
      db.run("UPDATE runs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?", `Could not queue the run: ${err.message}`, nowIso(), id);
      throw err;
    }
    return { run: getRun(id), duplicate: false, jobId };
  }

  function emitDone(runId) {
    try { bus.emit('run:done', runId); } catch (err) { logger.error(`run:done listener failed: ${err.message}`); }
  }

  async function processRun(runId) {
    const row = db.get('SELECT * FROM runs WHERE id = ?', runId);
    if (!row) throw new Error(`Run ${runId} was not found`);
    if (row.status === 'success' || row.status === 'failed') return;
    const wf = wfById(row.workflow_id);
    const started = Date.now();
    db.run("UPDATE runs SET status = 'running', started_at = ?, workflow_name = ? WHERE id = ?", nowIso(), wf ? wf.name : row.workflow_name, runId);
    let status = 'failed';
    let error = null;
    if (!wf) {
      error = 'The workflow was deleted before this run started';
    } else {
      let secretMap = {};
      try {
        secretMap = secrets.getMap(wf.ownerId);
      } catch (err) {
        error = `Could not read the secrets for this workflow: ${err.message}`;
      }
      if (!error) {
        const secretValues = Object.values(secretMap);
        db.run('DELETE FROM run_steps WHERE run_id = ?', runId);
        const seed = parseJson(row.seed, null) || {};
        try {
          const res = await runWorkflowRun({
            workflow: wf,
            payload: parseJson(row.payload, undefined),
            secrets: secretMap,
            allowPrivate: config.allowPrivateNetworks,
            startAt: row.from_step ?? 0,
            seed,
            limits: { maxResponseBytes: config.maxResponseBytes },
            runInfo: { runId, depth: row.depth || 0 },
            onStep: (rec) => {
              db.run(
                `INSERT INTO run_steps (run_id, idx, top_index, depth, name, type, status, started_at, ms, attempts, output, error)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
                runId, rec.idx, rec.topIndex, rec.depth, maskText(rec.name, secretValues), rec.type, rec.status, rec.startedAt, rec.ms, rec.attempts,
                maskText(rec.output, secretValues), rec.error ? maskText(rec.error, secretValues) : null
              );
            },
            enqueueWorkflow: ({ workflowId, payload, depth }) => {
              if (depth > MAX_CHAIN_DEPTH) throw new Error(`Workflow chain is too deep (max ${MAX_CHAIN_DEPTH})`);
              const target = wfById(workflowId);
              if (!target) throw new Error(`Workflow "${workflowId}" was not found`);
              if (target.ownerId !== wf.ownerId) {
                const owner = db.get('SELECT role FROM users WHERE id = ?', wf.ownerId);
                if (!owner || owner.role !== 'admin') throw new Error(`Workflow "${workflowId}" belongs to another user`);
              }
              if (!target.enabled) throw new Error(`Workflow "${target.name}" is disabled`);
              const out = enqueueRun({ workflow: target, payload, source: 'workflow', ownerId: target.ownerId, depth });
              return { runId: out.run.id };
            },
          });
          status = res.status;
          error = res.error ? maskText(res.error, secretValues) : null;
        } catch (err) {
          status = 'failed';
          error = maskText(`Run failed: ${err.message}`, secretValues);
          logger.error(`Run ${runId} stopped with an internal error: ${err.stack || err}`);
        }
      }
    }
    db.run('UPDATE runs SET status = ?, finished_at = ?, duration_ms = ?, error = ? WHERE id = ?', status, nowIso(), Date.now() - started, error, runId);
    pruneRuns(row.workflow_id);
    emitDone(runId);
    if (status === 'failed' && wf && wf.notify && wf.notify.onFailure && wf.notify.channels && wf.notify.channels.length) {
      const run = getRun(runId);
      Promise.resolve()
        .then(() => sendAlerts({ workflow: wf, run }))
        .catch((err) => logger.error(`Alert failed: ${err.message}`));
    }
  }

  // Resolve with the finished run, or with the current state if the wait times out.
  function waitForRun(runId, timeoutMs) {
    const done = (r) => r && (r.status === 'success' || r.status === 'failed');
    if (done(getRun(runId))) return Promise.resolve(getRun(runId));
    return new Promise((resolve) => {
      let finished = false;
      let timer = null;
      let poll = null;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        if (poll) clearInterval(poll);
        bus.off('run:done', onDone);
        resolve(getRun(runId));
      };
      const onDone = (id) => { if (id === runId) finish(); };
      timer = setTimeout(finish, timeoutMs);
      poll = setInterval(() => { if (done(getRun(runId))) finish(); }, 50);
      bus.on('run:done', onDone);
    });
  }

  function replayRun(oldRun, workflow, fromStepRaw) {
    let from = fromStepRaw;
    if (from === undefined || from === null || from === '') {
      const failed = oldRun.steps.find((s) => s.status === 'failed' && s.depth === 0);
      from = failed ? failed.topIndex : 0;
    }
    from = Number(from);
    const total = workflow.steps.length;
    if (!Number.isInteger(from) || from < 0 || from >= total) throw new Error(`fromStep must be a step number from 0 to ${total - 1}`);
    const seed = { prev: '', prevValue: '', steps: [] };
    for (const s of oldRun.steps) {
      if (s.depth === 0 && s.topIndex < from) {
        seed.prev = s.output;
        seed.prevValue = tryParseJson(s.output);
        seed.steps[s.topIndex] = seed.prevValue;
      }
    }
    const out = enqueueRun({
      workflow,
      payload: oldRun.payload === null || oldRun.payload === undefined ? undefined : oldRun.payload,
      source: 'replay',
      ownerId: workflow.ownerId,
      replayOf: oldRun.id,
      fromStep: from,
      seed: from > 0 ? seed : {},
      depth: oldRun.depth || 0,
    });
    return out.run;
  }

  async function dryRun({ workflow, payload, startAt = 0, seed = {} }) {
    const secretMap = secrets.getMap(workflow.ownerId);
    const secretValues = Object.values(secretMap);
    const records = [];
    const res = await runWorkflowRun({
      workflow,
      payload,
      secrets: secretMap,
      allowPrivate: config.allowPrivateNetworks,
      startAt,
      seed,
      limits: { maxResponseBytes: config.maxResponseBytes },
      onStep: (rec) => {
        records.push({
          ...rec,
          output: maskText(rec.output, secretValues),
          error: rec.error ? maskText(rec.error, secretValues) : null,
        });
      },
    });
    return { status: res.status, error: res.error ? maskText(res.error, secretValues) : null, steps: records };
  }

  async function testStep({ workflow, index, payload, prev }) {
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= workflow.steps.length) throw new Error(`index must be a step number from 0 to ${workflow.steps.length - 1}`);
    const one = { ...workflow, steps: [workflow.steps[i]] };
    const seed = prev === undefined || prev === null || prev === '' ? {} : { prev: String(prev), prevValue: tryParseJson(String(prev)) };
    return dryRun({ workflow: one, payload, startAt: 0, seed });
  }

  return { getRun, getRuns, latestRun, pruneRuns, enqueueRun, processRun, waitForRun, replayRun, dryRun, testStep, sendAlerts };
}

module.exports = { createRunService, MAX_CHAIN_DEPTH };
